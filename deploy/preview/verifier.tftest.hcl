mock_provider "cloudflare" {
  mock_data "cloudflare_zero_trust_access_service_token" {
    defaults = {
      id         = "12345678-1234-1234-1234-123456789abc"
      client_id  = "independent.access"
      enabled    = true
      expires_at = "2099-01-01T00:00:00Z"
    }
  }
}
variables {
  account_id                = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  host                      = "preview.example.org"
  team                      = "example"
  reviewer_email            = "reviewer@example.org"
  enable_verified_promotion = true
  external_verifier         = { id = "12345678-1234-1234-1234-123456789abc", client_id = "independent.access" }
}
run "use_external_verifier" {
  assert {
    condition = (
      output.verifier_credentials == null && output.operator_credentials != null &&
      !contains(keys(cloudflare_zero_trust_access_service_token.client), "verifier") &&
      output.token_expiry.verifier == "2099-01-01T00:00:00Z" &&
      one(output.policy.verifiers) == "service:independent.access" &&
      one([for member in output.policy.members : member.principal if member.team == "verifier"]) == one(output.policy.verifiers) &&
      contains(flatten([for p in cloudflare_zero_trust_access_application.site.policies : [for rule in p.include : rule.service_token.token_id] if p.decision == "non_identity"]), var.external_verifier.id)
    )
    error_message = "Use the same nominated identity in Access and the release policy without managing its secret."
  }
}
run "detach_without_reading_verifier" {
  variables {
    enable_verified_promotion = false
    retain_release_tokens     = true
  }
  assert {
    condition = (
      length(data.cloudflare_zero_trust_access_service_token.verifier) == 0 &&
      toset(keys(output.token_expiry)) == toset(["operator", "reader", "runner"]) &&
      !can(output.policy.verifiers) && output.operator_credentials == null &&
      alltrue([for p in cloudflare_zero_trust_access_application.site.policies : alltrue([for rule in p.include : rule.service_token.token_id != var.external_verifier.id]) if p.decision == "non_identity"])
    )
    error_message = "Retain only the managed operator during shutdown, even if the verifier has gone away."
  }
}
run "reject_mismatched_pin" {
  command = plan
  variables { external_verifier = { id = "12345678-1234-1234-1234-123456789abc", client_id = "other.access" } }
  expect_failures = [data.cloudflare_zero_trust_access_service_token.verifier]
}
run "reject_disabled" {
  command = plan
  override_data {
    target = data.cloudflare_zero_trust_access_service_token.verifier
    values = { id = "12345678-1234-1234-1234-123456789abc", client_id = "independent.access", enabled = false, expires_at = "2099-01-01T00:00:00Z" }
  }
  expect_failures = [data.cloudflare_zero_trust_access_service_token.verifier]
}
run "reject_expired" {
  command = plan
  override_data {
    target = data.cloudflare_zero_trust_access_service_token.verifier
    values = { id = "12345678-1234-1234-1234-123456789abc", client_id = "independent.access", enabled = true, expires_at = "2000-01-01T00:00:00Z" }
  }
  expect_failures = [data.cloudflare_zero_trust_access_service_token.verifier]
}
run "delete_operator" {
  variables {
    enable_verified_promotion = false
    external_verifier         = null
  }
  assert {
    condition     = toset(keys(output.token_expiry)) == toset(["reader", "runner"])
    error_message = "Do not recreate a verifier when removing the operator."
  }
}
run "reject_external_operator_collision" {
  override_resource {
    target = cloudflare_zero_trust_access_service_token.client["operator"]
    values = { client_id = "independent.access" }
  }
  expect_failures = [cloudflare_zero_trust_access_application.site]
}
