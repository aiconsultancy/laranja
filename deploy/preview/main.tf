terraform {
  required_version = ">= 1.9"
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare", version = "5.30.0" }
  }
}
variable "account_id" {
  type = string
  validation {
    condition     = can(regex("^[a-f0-9]{32}$", var.account_id))
    error_message = "Supply the target Cloudflare account ID."
  }
}
variable "host" {
  type = string
  validation {
    condition     = length(var.host) <= 253 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.host))
    error_message = "Use a dedicated DNS hostname without paths, wildcards or scheme."
  }
}
variable "team" {
  type = string
  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.team))
    error_message = "Enter your Zero Trust team slug."
  }
}
variable "reviewer_email" {
  type = string
  validation {
    condition     = can(regex("^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]{2,}$", var.reviewer_email))
    error_message = "Use a single reviewer email."
  }
}
variable "reviewer_subject" {
  type    = string
  default = null
  validation {
    condition     = var.reviewer_subject == null || can(regex("^[a-zA-Z0-9_-]{1,128}$", var.reviewer_subject))
    error_message = "Use the verified Access subject, never an email, session or token."
  }
}
variable "release_operator_subject" {
  description = "Explicitly authorise the verified reviewer to promote and roll back when promotion is enabled."
  type        = string
  default     = null
  validation {
    condition     = var.release_operator_subject == null || var.release_operator_subject == var.reviewer_subject
    error_message = "The operator must match the verified reviewer subject."
  }
}
variable "private_candidate" {
  description = "For a new isolated installation only. Protect the entire hostname and exclude production credentials."
  type        = bool
  default     = false
  nullable    = false
  validation {
    condition     = !var.private_candidate || (!var.enable_verified_promotion && !var.retain_release_tokens && var.release_operator_subject == null)
    error_message = "A private candidate cannot have production credentials or a release operator."
  }
}
variable "enable_verified_promotion" {
  description = "Enable separate verifier and production administrator identities for this site."
  type        = bool
  default     = false
  nullable    = false
}
variable "external_verifier" {
  description = "Public identifiers supplied by the independent verifier. Never supply its secret."
  type        = object({ id = string, client_id = string })
  default     = null
  validation {
    condition = var.external_verifier == null ? true : (
      (var.enable_verified_promotion || var.retain_release_tokens) &&
      can(regex("^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$", var.external_verifier.id)) &&
      can(regex("^[A-Za-z0-9_-]+[.]access$", var.external_verifier.client_id))
    )
    error_message = "Use the verifier token UUID and Access client ID only during promotion or detachment."
  }
}
variable "enable_runner_updates" {
  type     = bool
  default  = false
  nullable = false
  validation {
    condition     = !var.enable_runner_updates || var.enable_verified_promotion
    error_message = "Runner requests require a release operator."
  }
}
variable "enable_coordinator_observer" {
  description = "Create a dedicated service identity for independent observation. Assign it separately in coordinator rules."
  type        = bool
  default     = false
  nullable    = false
  validation {
    condition     = !var.enable_coordinator_observer || var.enable_verified_promotion
    error_message = "The coordinator observer requires verified promotion."
  }
}
variable "retain_observer_token" {
  description = "Keep the detached observer token during shutdown until Access removal is verified."
  type        = bool
  default     = false
  nullable    = false
  validation {
    condition     = !var.retain_observer_token || (!var.enable_coordinator_observer && !var.private_candidate)
    error_message = "Retain the observer token only after disabling observation on a production installation."
  }
}
variable "retain_controller_token" {
  description = "Keep the detached update controller during promotion shutdown until Access removal is verified."
  type        = bool
  default     = false
  nullable    = false
  validation {
    condition     = !var.retain_controller_token || var.retain_release_tokens
    error_message = "Retain the controller only during release token detachment."
  }
}
variable "retain_release_tokens" {
  description = "Temporarily keep detached tokens during promotion shutdown. Set only on an enabled installation when disabling promotion."
  type        = bool
  default     = false
  nullable    = false
  validation {
    condition     = !(var.retain_release_tokens && var.enable_verified_promotion)
    error_message = "Disable promotion before retaining detached tokens."
  }
}
locals {
  preview_roles = {
    reader = { preview = "Viewer", production = null }
    runner = { preview = "Developer", production = null }
  }
  release_roles = {
    verifier = { preview = "Viewer", production = "Viewer" }
    operator = { preview = "Viewer", production = "Admin" }
  }
  roles = merge(local.preview_roles, var.enable_verified_promotion ? local.release_roles : {})
  clients_enabled = merge(
    local.roles,
    var.enable_runner_updates ? { controller = { preview = null, production = null } } : {},
    var.enable_coordinator_observer ? { observer = { preview = null, production = null } } : {}
  )
  name = "laranja-${substr(sha256(var.host), 0, 16)}"
}
resource "cloudflare_r2_bucket" "site" {
  account_id    = var.account_id
  name          = local.name
  force_destroy = false
  lifecycle { prevent_destroy = true }
}
data "cloudflare_zero_trust_access_service_token" "verifier" {
  count            = var.enable_verified_promotion && var.external_verifier != null ? 1 : 0
  account_id       = var.account_id
  service_token_id = var.external_verifier.id
  lifecycle {
    postcondition {
      condition = (
        self.id == var.external_verifier.id && self.client_id == var.external_verifier.client_id &&
        self.enabled && try(timecmp(self.expires_at, plantimestamp()) > 0, false)
      )
      error_message = "The external verifier must match the nominated account token and be active."
    }
  }
}
resource "cloudflare_zero_trust_access_service_token" "client" {
  for_each = { for role, grants in merge(
    var.retain_release_tokens ? merge(local.preview_roles, local.release_roles) : local.clients_enabled,
    var.retain_controller_token ? { controller = { preview = null, production = null } } : {},
    var.retain_observer_token ? { observer = { preview = null, production = null } } : {}
  ) : role => grants if role != "verifier" || var.external_verifier == null }
  account_id = var.account_id
  name       = "${local.name}-${each.key}"
  duration   = "2160h"
}
resource "cloudflare_zero_trust_access_application" "site" {
  account_id   = var.account_id
  type         = "self_hosted"
  name         = local.name
  domain       = var.private_candidate ? var.host : "${var.host}/p/*"
  destinations = [for uri in(var.private_candidate ? [var.host] : ["${var.host}/p/*", "${var.host}/_release"]) : { type = "public", uri = uri }]
  lifecycle {
    precondition {
      condition = (
        length(distinct([for client in local.identities : client.client_id])) == length(local.identities) &&
        length(distinct([for client in local.identities : client.id])) == length(local.identities)
      )
      error_message = "Every service role requires a distinct Access token and client ID."
    }
  }
  policies = [
    { name = "Preview services", precedence = 1, decision = "non_identity", include = [for token in local.clients : { service_token = { token_id = token.id } }] },
    { name = "Reviewer", precedence = 2, decision = "allow", include = [{ email = { email = var.reviewer_email } }] }
  ]
}
locals {
  reviewer_team = var.enable_verified_promotion && var.release_operator_subject != null ? "operator" : "reader"
  identities    = merge(cloudflare_zero_trust_access_service_token.client, { for token in data.cloudflare_zero_trust_access_service_token.verifier : "verifier" => token })
  clients       = { for role in keys(local.clients_enabled) : role => local.identities[role] }
  credentials = { for role, token in cloudflare_zero_trust_access_service_token.client : role => {
    LARANJA_CLIENT_ID     = token.client_id
    LARANJA_CLIENT_SECRET = token.client_secret
    LARANJA_ORIGIN        = "https://${var.host}"
  } }
}
output "policy" {
  sensitive = true
  value = merge({
    issuer   = "https://${var.team}.cloudflareaccess.com"
    audience = cloudflare_zero_trust_access_application.site.aud
    members  = concat([for role, token in local.clients : { principal = "service:${token.client_id}", team = role } if contains(keys(local.roles), role)], var.reviewer_subject == null ? [] : [{ principal = "user:${var.reviewer_subject}", team = local.reviewer_team }])
    grants   = [for team, grant in local.roles : merge({ team = team }, grant)]
  }, var.enable_runner_updates ? { runner = "service:${local.clients["controller"].client_id}" } : {}, var.enable_verified_promotion ? { verifiers = ["service:${local.clients["verifier"].client_id}"] } : {})
}
output "credentials" {
  sensitive = true
  value     = { for role in keys(local.preview_roles) : role => local.credentials[role] }
}
output "verifier_credentials" {
  sensitive = true
  value     = var.enable_verified_promotion && var.external_verifier == null ? local.credentials["verifier"] : null
}
output "controller_credentials" {
  sensitive = true
  value     = var.enable_runner_updates ? local.credentials["controller"] : null
}
output "observer_credentials" {
  sensitive = true
  value     = var.enable_coordinator_observer ? local.credentials["observer"] : null
}
output "operator_credentials" {
  sensitive = true
  value     = var.enable_verified_promotion ? local.credentials["operator"] : null
}
output "wrangler" {
  value = {
    name                = local.name
    account_id          = var.account_id
    main                = "gateway.mjs"
    compatibility_date  = "2026-01-01"
    compatibility_flags = ["nodejs_compat"]
    version_metadata    = { binding = "CF_VERSION_METADATA" }
    workers_dev         = false
    preview_urls        = false
    routes              = [{ pattern = var.host, custom_domain = true }]
    r2_buckets          = [{ binding = "STORE", bucket_name = cloudflare_r2_bucket.site.name }]
  }
}

resource "cloudflare_r2_bucket_lifecycle" "tickets" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.site.name
  rules = [for prefix in ["automatic/", "previews/"] : {
    id                        = "expire-${trimsuffix(prefix, "/")}"
    enabled                   = true
    conditions                = { prefix = prefix }
    delete_objects_transition = { condition = { type = "Age", max_age = 172800 } }
  }]
}
output "token_expiry" {
  value = { for role, token in local.identities : role => token.expires_at }
}
