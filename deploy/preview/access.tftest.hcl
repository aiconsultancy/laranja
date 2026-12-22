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
