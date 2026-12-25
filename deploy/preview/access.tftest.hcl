mock_provider "cloudflare" {}
variables {
  account_id     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  host           = "preview.example.org"
  team           = "example"
  reviewer_email = "reviewer@example.org"
}
run "empty_account" {
  command = apply
  assert {
    condition     = output.wrangler.version_metadata.binding == "CF_VERSION_METADATA"
    error_message = "The gateway needs the running Worker version for read-only deployment checks."
  }
  assert {
    condition     = toset([for rule in cloudflare_r2_bucket_lifecycle.tickets.rules : rule.conditions.prefix]) == toset(["automatic/", "previews/"]) && alltrue([for rule in cloudflare_r2_bucket_lifecycle.tickets.rules : rule.delete_objects_transition.condition.max_age == 172800])
    error_message = "Only ticket and reservation prefixes should expire after two days."
  }
  assert {
    condition     = length(output.policy.members) == 2 && alltrue([for g in output.policy.grants : g.production == null]) && output.wrangler.workers_dev == false && !output.wrangler.preview_urls
    error_message = "The fresh install must grant only preview access and have no alternate host."
  }
  assert {
    condition     = toset([for d in cloudflare_zero_trust_access_application.site.destinations : d.uri]) == toset(["preview.example.org/p/*", "preview.example.org/_release"]) && toset([for p in cloudflare_zero_trust_access_application.site.policies : p.decision]) == toset(["allow", "non_identity"])
    error_message = "Both private paths require the site's own Access application."
  }
}
run "first_login" {
  variables { reviewer_subject = "example-subject" }
  assert {
    condition     = length(output.policy.members) == 3 && output.policy.members[2].principal == "user:example-subject" && output.policy.members[2].team == "reader"
    error_message = "Only add the verified reviewer as a viewer."
  }
}
run "reject_wildcard" {
  command = plan
  variables { host = "*.example.org" }
  expect_failures = [var.host]
}

run "verified_promotion" {
  variables {
    enable_verified_promotion = true
    reviewer_subject          = "example-subject"
  }
  assert {
    condition = (
      keys(output.token_expiry) == keys(cloudflare_zero_trust_access_service_token.client) &&
      output.credentials == run.first_login.credentials &&
      toset(flatten([for policy in cloudflare_zero_trust_access_application.site.policies : [for rule in policy.include : rule.service_token.token_id] if policy.decision == "non_identity"])) == toset([for client in cloudflare_zero_trust_access_service_token.client : client.id])
    )
    error_message = "Keep the original preview tokens and include exactly the active service identities in Access."
  }
  assert {
    condition = (
      toset(keys(cloudflare_zero_trust_access_service_token.client)) == toset(["runner", "reader", "verifier", "operator"]) &&
      length(distinct([for client in cloudflare_zero_trust_access_service_token.client : client.client_id])) == 4 &&
      length(output.policy.members) == 5 &&
      length(output.policy.verifiers) == 1 &&
      output.policy.verifiers[0] == "service:${cloudflare_zero_trust_access_service_token.client["verifier"].client_id}" &&
      alltrue([for role, client in cloudflare_zero_trust_access_service_token.client : contains([for m in output.policy.members : m.principal if m.team == role], "service:${client.client_id}")]) &&
      contains([for m in output.policy.members : m.team if m.principal == "user:example-subject"], "reader")
    )
    error_message = "Use separate Access identities and preserve the enrolled reviewer."
  }
  assert {
    condition = { for g in output.policy.grants : g.team => [g.preview, g.production] } == {
      runner = ["Developer", null], reader = ["Viewer", null], verifier = ["Viewer", "Viewer"], operator = ["Viewer", "Admin"]
    }
    error_message = "Only the operator can promote and only the runner can publish."
  }
  assert {
    condition = (
      toset(keys(output.credentials)) == toset(["runner", "reader"]) &&
      output.verifier_credentials.LARANJA_CLIENT_ID == cloudflare_zero_trust_access_service_token.client["verifier"].client_id &&
      output.operator_credentials.LARANJA_CLIENT_ID == cloudflare_zero_trust_access_service_token.client["operator"].client_id &&
      output.verifier_credentials.LARANJA_CLIENT_SECRET == cloudflare_zero_trust_access_service_token.client["verifier"].client_secret &&
      output.operator_credentials.LARANJA_CLIENT_SECRET == cloudflare_zero_trust_access_service_token.client["operator"].client_secret
    )
    error_message = "Release secrets must stay separate from the preview credential output."
  }
}
run "detach_before_deletion" {
  variables {
    reviewer_subject      = "example-subject"
    retain_release_tokens = true
  }
  assert {
    condition = (
      length(cloudflare_zero_trust_access_service_token.client) == 4 &&
      cloudflare_zero_trust_access_service_token.client["operator"].client_id == run.verified_promotion.operator_credentials.LARANJA_CLIENT_ID &&
      cloudflare_zero_trust_access_service_token.client["verifier"].client_id == run.verified_promotion.verifier_credentials.LARANJA_CLIENT_ID &&
      output.credentials == run.first_login.credentials &&
      output.policy == run.first_login.policy &&
      output.verifier_credentials == null && output.operator_credentials == null &&
      toset(flatten([for policy in cloudflare_zero_trust_access_application.site.policies : [for rule in policy.include : rule.service_token.token_id] if policy.decision == "non_identity"])) == toset([for role in ["reader", "runner"] : cloudflare_zero_trust_access_service_token.client[role].id])
    )
    error_message = "Detach both release identities and hide their credentials before deleting either token."
  }
}
run "return_to_preview_only" {
  variables { reviewer_subject = "example-subject" }
  assert {
    condition = (
      keys(output.token_expiry) == keys(cloudflare_zero_trust_access_service_token.client) &&
      output.credentials == run.first_login.credentials &&
      toset(flatten([for policy in cloudflare_zero_trust_access_application.site.policies : [for rule in policy.include : rule.service_token.token_id] if policy.decision == "non_identity"])) == toset([for client in cloudflare_zero_trust_access_service_token.client : client.id])
    )
    error_message = "Keep the original preview tokens and include exactly the active service identities in Access."
  }
  assert {
    condition = (
      length(cloudflare_zero_trust_access_service_token.client) == 2 &&
      length(output.policy.members) == 3 && !can(output.policy.verifiers) &&
      alltrue([for g in output.policy.grants : g.production == null]) &&
      output.verifier_credentials == null && output.operator_credentials == null
    )
    error_message = "Turning off promotion must remove both release identities and their authority."
  }
}
run "reject_ambiguous_shutdown" {
  command = plan
  variables {
    enable_verified_promotion = true
    retain_release_tokens     = true
  }
  expect_failures = [var.retain_release_tokens]
}
run "operator_enrolment" {
  variables {
    enable_verified_promotion = true
    reviewer_subject          = "verified-human"
    release_operator_subject  = "verified-human"
  }
  assert {
    condition = (
      output.policy.members[4].team == "operator" &&
      output.policy.members[4].principal == "user:verified-human" &&
      length([for m in output.policy.members : m if m.team == "reader"]) == 1
    )
    error_message = "Grant release authority to the specified human only."
  }
}
run "wrong_operator" {
  command = plan
  variables {
    enable_verified_promotion = true
    reviewer_subject          = "new-human"
    release_operator_subject  = "old-human"
  }
  expect_failures = [var.release_operator_subject]
}
run "shutdown_operator" {
  variables {
    reviewer_subject         = "verified-human"
    release_operator_subject = "verified-human"
    retain_release_tokens    = true
  }
  assert {
    condition     = output.policy.members[2].team == "reader"
    error_message = "On shutdown stop granting the human release authority."
  }
}
run "finish_operator_shutdown" {
  assert {
    condition     = length(output.token_expiry) == 2
    error_message = "Remove both detached tokens after operator shutdown."
  }
}
run "reject_colliding_release_identities" {
  variables { enable_verified_promotion = true }
  override_resource {
    target = cloudflare_zero_trust_access_service_token.client["verifier"]
    values = { client_id = "shared.access" }
  }
  override_resource {
    target = cloudflare_zero_trust_access_service_token.client["operator"]
    values = { client_id = "shared.access" }
  }
  expect_failures = [cloudflare_zero_trust_access_application.site]
}

run "private_candidate" {
  command = apply
  variables { private_candidate = true }
  assert {
    condition = (
      cloudflare_zero_trust_access_application.site.domain == var.host &&
      toset([for d in cloudflare_zero_trust_access_application.site.destinations : d.uri]) == toset([var.host]) &&
      alltrue([for g in output.policy.grants : g.production == null]) &&
      !output.wrangler.workers_dev && !output.wrangler.preview_urls
    )
    error_message = "Access must protect every path on the isolated candidate."
  }
}
run "reject_candidate_production" {
  command = plan
  variables {
    private_candidate         = true
    enable_verified_promotion = true
  }
  expect_failures = [var.private_candidate]
}
run "reject_colliding_observer" {
  variables {
    enable_verified_promotion   = true
    enable_coordinator_observer = true
    enable_runner_updates       = true
  }
  override_resource {
    target = cloudflare_zero_trust_access_service_token.client["controller"]
    values = { client_id = "shared.access" }
  }
  override_resource {
    target = cloudflare_zero_trust_access_service_token.client["observer"]
    values = { client_id = "shared.access" }
  }
  expect_failures = [cloudflare_zero_trust_access_application.site]
}
# Failed applies can leave mock identities in state. Remove them before the next collision.
run "clear_observer_collision" {
  command = apply
}
run "reject_colliding_observer_token" {
  variables {
    enable_verified_promotion   = true
    enable_coordinator_observer = true
  }
  override_resource {
    target = cloudflare_zero_trust_access_service_token.client["verifier"]
    values = { id = "shared-token" }
  }
  override_resource {
    target = cloudflare_zero_trust_access_service_token.client["observer"]
    values = { id = "shared-token" }
  }
  expect_failures = [cloudflare_zero_trust_access_application.site]
}
run "separate_controller" {
  variables {
    enable_runner_updates     = true
    enable_verified_promotion = true
  }
  assert {
    condition     = output.policy.runner == "service:${output.controller_credentials.LARANJA_CLIENT_ID}" && alltrue([for m in output.policy.members : m.principal != output.policy.runner])
    error_message = "The controller must have no workspace or release grant."
  }
}
run "separate_observer" {
  variables {
    enable_runner_updates       = true
    enable_verified_promotion   = true
    enable_coordinator_observer = true
  }
  assert {
    condition = (
      output.policy == run.separate_controller.policy &&
      output.credentials == run.separate_controller.credentials &&
      output.controller_credentials == run.separate_controller.controller_credentials &&
      output.verifier_credentials == run.separate_controller.verifier_credentials &&
      output.operator_credentials == run.separate_controller.operator_credentials &&
      output.observer_credentials.LARANJA_CLIENT_ID == cloudflare_zero_trust_access_service_token.client["observer"].client_id &&
      output.observer_credentials.LARANJA_CLIENT_SECRET == cloudflare_zero_trust_access_service_token.client["observer"].client_secret &&
      output.observer_credentials.LARANJA_ORIGIN == "https://${var.host}" &&
      output.token_expiry.observer == cloudflare_zero_trust_access_service_token.client["observer"].expires_at &&
      toset(flatten([for policy in cloudflare_zero_trust_access_application.site.policies : [for rule in policy.include : rule.service_token.token_id] if policy.decision == "non_identity"])) == toset([for client in cloudflare_zero_trust_access_service_token.client : client.id])
    )
    error_message = "The dedicated observer must authenticate to the same application without changing grants or sharing credentials."
  }
}
run "detach_observer" {
  variables {
    enable_runner_updates     = true
    enable_verified_promotion = true
    retain_observer_token     = true
  }
  assert {
    condition = (
      cloudflare_zero_trust_access_service_token.client["observer"].client_id == run.separate_observer.observer_credentials.LARANJA_CLIENT_ID &&
      output.observer_credentials == null &&
      output.policy == run.separate_controller.policy &&
      toset(flatten([for policy in cloudflare_zero_trust_access_application.site.policies : [for rule in policy.include : rule.service_token.token_id] if policy.decision == "non_identity"])) == toset([for role, client in cloudflare_zero_trust_access_service_token.client : client.id if role != "observer"])
    )
    error_message = "Detach the observer from Access and hide its credentials before deleting the token."
  }
}
run "remove_observer" {
  variables {
    enable_runner_updates     = true
    enable_verified_promotion = true
  }
  assert {
    condition     = output.observer_credentials == null && output.token_expiry == run.separate_controller.token_expiry
    error_message = "Delete only the observer token after detachment."
  }
}
run "reject_observer_without_promotion" {
  command = plan
  variables { enable_coordinator_observer = true }
  expect_failures = [var.enable_coordinator_observer]
}
run "reject_ambiguous_observer_shutdown" {
  command = plan
  variables {
    enable_verified_promotion   = true
    enable_coordinator_observer = true
    retain_observer_token       = true
  }
  expect_failures = [var.retain_observer_token]
}
run "reject_candidate_retained_observer" {
  command = plan
  variables {
    private_candidate     = true
    retain_observer_token = true
  }
  expect_failures = [var.retain_observer_token]
}
