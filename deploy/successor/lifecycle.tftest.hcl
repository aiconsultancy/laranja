mock_provider "cloudflare" {}
variables {
  account_id       = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  zone_id          = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  zone             = "example.org"
  reviewer_email   = "reader@example.org"
  reviewer_subject = "test-user"
  team             = "example"
  nonce            = "cccccccccccccccccccccccccccccccc"
  module_digest    = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
}
run "isolated" {
  command = apply
  assert {
    condition = (
      cloudflare_zero_trust_access_application.preview.domain == "laranja-s-${var.nonce}.example.org" &&
      cloudflare_workers_custom_domain.preview.hostname == cloudflare_zero_trust_access_application.preview.domain &&
      !cloudflare_workers_script_subdomain.preview.enabled &&
      !cloudflare_workers_script_subdomain.preview.previews_enabled &&
      !cloudflare_workers_custom_domain.preview.previews_enabled &&
      length(cloudflare_workers_script.preview.bindings) == 2 &&
      alltrue([for g in local.policy.grants : g.preview == "Viewer" && g.production == null]) &&
      cloudflare_r2_bucket.preview.name == "laranja-s-${var.nonce}"
    )
    error_message = "A candidate has one protected domain, viewer grants and private scratch storage."
  }
}
run "no_existing_names" {
  command = plan
  variables { nonce = "production" }
  expect_failures = [var.nonce]
}
run "reject_changed_bytes" {
  command = plan
  variables { module_digest = "changed" }
  expect_failures = [cloudflare_workers_script.preview]
}
