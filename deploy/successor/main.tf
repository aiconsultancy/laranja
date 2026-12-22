terraform {
  required_version = ">= 1.9"
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "5.30.0" }
  }
}
variable "account_id" { type = string }
variable "zone_id" { type = string }
variable "zone" {
  type = string
  validation {
    condition     = length(var.zone) < 210 && can(regex("^([a-z0-9][a-z0-9-]*[.])+[a-z]{2,}$", var.zone))
    error_message = "Use a dedicated DNS zone name."
  }
}
variable "team" {
  type = string
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{0,62}$", var.team))
    error_message = "Supply the Access team slug."
  }
}
variable "reviewer_email" {
  type = string
  validation {
    condition     = can(regex("^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]{2,}$", var.reviewer_email))
    error_message = "Use one invited address."
  }
}
variable "reviewer_subject" {
  type = string
  validation {
    condition     = can(regex("^[a-zA-Z0-9_-]{1,128}$", var.reviewer_subject))
    error_message = "Use one verified Access subject."
  }
}
variable "nonce" {
  type = string
  validation {
    condition     = can(regex("^[a-f0-9]{32}$", var.nonce))
    error_message = "Use a new random identifier."
  }
}
variable "module_digest" { type = string }
locals {
  name = "laranja-s-${var.nonce}"
  host = "${local.name}.${var.zone}"
}
resource "cloudflare_zero_trust_access_service_token" "probe" {
  account_id = var.account_id
  name       = local.name
  duration   = "24h"
}
resource "cloudflare_zero_trust_access_application" "preview" {
  account_id           = var.account_id
  name                 = local.name
  type                 = "self_hosted"
  domain               = local.host
  destinations         = [{ type = "public", uri = local.host }]
  app_launcher_visible = false
  policies = [
    { name = "Probe", precedence = 1, decision = "non_identity", include = [{ service_token = { token_id = cloudflare_zero_trust_access_service_token.probe.id } }] },
    { name = "Reviewer", precedence = 2, decision = "allow", include = [{ email = { email = var.reviewer_email } }] }
  ]
}
resource "cloudflare_r2_bucket" "preview" {
  account_id    = var.account_id
  name          = local.name
  force_destroy = false
}
locals {
  policy = {
    issuer   = "https://${var.team}.cloudflareaccess.com"
    audience = cloudflare_zero_trust_access_application.preview.aud
    members  = [{ principal = "service:${cloudflare_zero_trust_access_service_token.probe.client_id}", team = "preview" }, { principal = "user:${var.reviewer_subject}", team = "preview" }]
    grants   = [{ team = "preview", preview = "Viewer", production = null }]
  }
}
resource "cloudflare_workers_script" "preview" {
  lifecycle {
    precondition {
      condition     = filesha256("gateway.mjs") == var.module_digest
      error_message = "Candidate bytes must match the verified build."
    }
  }
  account_id          = var.account_id
  script_name         = local.name
  main_module         = "gateway.mjs"
  content_file        = "gateway.mjs"
  content_sha256      = var.module_digest
  content_type        = "application/javascript+module"
  compatibility_date  = "2026-01-01"
  compatibility_flags = ["nodejs_compat"]
  bindings = [
    { name = "STORE", type = "r2_bucket", bucket_name = cloudflare_r2_bucket.preview.name },
    { name = "ACCESS_POLICY", type = "secret_text", text = jsonencode(local.policy) }
  ]
}
resource "cloudflare_workers_script_subdomain" "preview" {
  account_id       = var.account_id
  script_name      = cloudflare_workers_script.preview.script_name
  enabled          = false
  previews_enabled = false
}
resource "cloudflare_workers_custom_domain" "preview" {
  depends_on       = [cloudflare_workers_script_subdomain.preview, cloudflare_zero_trust_access_application.preview, cloudflare_zero_trust_access_service_token.probe]
  account_id       = var.account_id
  hostname         = local.host
  service          = cloudflare_workers_script.preview.script_name
  zone_id          = var.zone_id
  enabled          = true
  previews_enabled = false
}
output "probe" {
  sensitive = true
  value     = { id = cloudflare_zero_trust_access_service_token.probe.client_id, secret = cloudflare_zero_trust_access_service_token.probe.client_secret }
}
output "resources" {
  value = {
    domain      = cloudflare_workers_custom_domain.preview.id
    application = cloudflare_zero_trust_access_application.preview.id
    token       = cloudflare_zero_trust_access_service_token.probe.id
  }
}
