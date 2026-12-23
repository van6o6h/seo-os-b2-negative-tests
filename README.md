# seo-os-b2-negative-tests

Isolated, public test repository for the S3 B2 negative tests (Git live gate, spec S3 7.7).
Synthetic content only: no client data, no secrets.

- `main` is protected by a ruleset: pull request only, the status `SEO OS Approval` from the agency app only, no force push, no deletion, no bypass.
- `publish` is a dummy production publish in the environment `production` (main only).
- synthetic line
