# Changelog

The framework is built in small, independently reviewable milestones. Each one
leaves the tree runnable with only the k6 binary.

## 2.3 — config-defined scenario and result

- `scripts/workspace-lifecycle.js`: runs a named scenario from a suite, building
  its k6 options from the scenario's `k6` block, and writes `summary.json`.
- `lib/metrics.js`: custom k6 metrics for per-phase durations and run outcomes.
- `lib/config/options.js`: effective scenario → k6 `options` (single-workload
  form; multi-workload not yet supported).
- `lib/k6/summary.js`: shapes the metrics into the result envelope and the
  per-run CSV rows.
- `lib/tfe.js`: now counts API requests and 429s.
- Example gains a `lifecycle` scenario.

## 2.2 — one run lifecycle, end to end

- `lib/tfe.js`: workspace, configuration-version, run, apply, cancel and delete
  (with force-delete fallback) methods.
- `lib/util.js`: run-state predicates and phase-duration derivation from a run's
  `status-timestamps`. The timestamp keys were confirmed against a live HCP run.
- `lib/tfe/lifecycle.js`: the shared create → upload → run → confirm → delete
  sequence, returning a plain record.
- `workload/hello/`: a provider-free `terraform_data` no-op config.

## 2.1 — TFE client and read-only ping

- `lib/tfe.js`: the request core (retry/backoff, 429 + Retry-After handling, no
  cross-origin redirect with the bearer) and read-only methods.
- `tfe-ping.js`: a read-only connectivity and auth check. Works with user, team
  and organization tokens (a team/org token resolves to a service user); the org
  check is best-effort, since a team token may not read org-level data.
- `config/examples/hcp-smoke.json`: HCP Terraform example.

## 1 — suite config foundation

- Suite format v1 parsing, validation, and defaults-merge (`lib/config/*`),
  pure and k6-only.
- `validate-suite.js`: validate a suite and print its run plan, offline.
- `tests/config_test.js`: self-test for merge and validate.
- `config/suite.schema.json`, a worked example, and `docs/CONFIG.md`.
