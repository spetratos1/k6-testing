# k6 TFE testing framework

Config-driven load and capacity testing for Terraform Enterprise with k6. One
JSON **suite file** describes a set of scenarios — API checks, workspace-lifecycle
tests, capacity ladders — that run in order from a jump host outside the cluster,
over the TFE HTTPS API only. Adding a new kind of test is a new script in
`scripts/`, not a change to the runner.

- Architecture and how to extend it: **[docs/FRAMEWORK.md](docs/FRAMEWORK.md)**
- The suite format, field by field: **[docs/CONFIG.md](docs/CONFIG.md)**
- What a run outputs and how long it's kept: **[docs/RESULTS.md](docs/RESULTS.md)**
- The Grafana view for a run: **[docs/DASHBOARD.md](docs/DASHBOARD.md)**

## Quick start

```bash
export TFE_TOKEN=xxxxx                      # required; must force-delete workspaces
export TFE_ADMIN_TOKEN=yyyyy                # optional; enables the ladder depth observer
export ARTIFACTORY_TOKEN=zzzzz              # optional; auth for fetching a config archive by URL
export SSL_CERT_FILE=/etc/ssl/tfe-ca.pem    # private CA (preferred over tls_no_verify)

# validate first (Node only — no k6, no TFE):
node tools/validate-suite.mjs config/examples/nightly-checks.json --tags nightly

# run the suite (or a tag subset):
TAGS=nightly ./run.sh config/examples/nightly-checks.json
```

Result: `results/<suite_id>/suite.json` plus one folder per scenario
(`summary.json`, `runs.csv`, `test.log`). See docs/RESULTS.md.

## Prerequisites

- `k6`, `bash`, `curl`, `openssl`, `sha256sum` on the jump host.
- Egress to the TFE API and (if a scenario fetches an archive by URL) to that
  artifact host only — no Prometheus / Grafana / Kubernetes exposure to the jump
  host.
- A TFE token that can **force-delete** workspaces (org owner, or workspace-admin
  if the org allows it). An admin token additionally enables the ladder's
  cluster-wide depth observer (`tfe.run_token_env`).
- For a private CA, export `SSL_CERT_FILE` rather than setting `tfe.tls_no_verify`.

## Develop

```bash
npm test     # pure config layer: merge + validate (Node --test)
```

`lib/config/*` is pure (no k6 imports), so validation and merge are unit-tested in
Node and run unchanged inside k6 at startup. k6 itself is only needed to execute a
suite against TFE.

## Workloads (deterministic, no real infrastructure)

`workload/` holds synthetic Terraform packaged as `.tar.gz` and referenced by a
scenario's `configuration`. Modules use `terraform_data` (built-in, no provider
download) plus `local`/`time` only, so variance comes from TFE, not the workload.

- `workload/noprov-light/` — no providers at all; if it scales but a
  provider-using profile doesn't, the provider mirror is the bottleneck, not TFE.
- `workload/state-heavy/` — `mock_count` × `payload_kb` local files → state and
  object-storage load.

```bash
tar -czf state-heavy-v1.tar.gz -C workload/state-heavy .
# host it (or use configuration.file for a local archive); record its sha256 in the suite
```

## Confirm before a real run

- The `status-timestamps` keys in `lib/util.js` (`planning-at` / `applying-at` are
  the uncertain ones) against a real run payload — mismatches degrade to `null`,
  not wrong numbers; also the `has-changes` attribute name.
- For a capacity ladder, raise `TFE_CAPACITY_CONCURRENCY × replicas` so the ceiling
  is ≥ your top step, and record both in `ladder.observed`; otherwise queueing
  above the ceiling is forced by configuration and tells you nothing about the
  infrastructure.
- Calibrate `params.expected_run_duration` and `ladder.dwell` in a small pilot.

## Notes

- **Rate limit:** TFE allows 30 req/s per user/IP (configurable, min 30); any 429
  is counted (`tfe_test_api_429`) and hard-stops a ladder step.
- **Percentiles:** p50/p90/p95/max per step (no histogram type in k6; durations
  are Trends). Per-step numbers come from each step's own `k6 run`.
- **Cleanup:** a startup guard refuses to run over another run's `k6tfe-*`
  workspaces (`ALLOW_FOREIGN=1` to override); each scenario tears down its own
  workspaces afterward, and TFE itself is the inventory (no checkpoint file).

## Also measure (operator, from existing monitoring — not the framework)

- **Data accumulation:** workspace deletion may not remove runs/logs/state, and
  Postgres doesn't return disk after row deletes. Record Postgres and
  object-storage size before/after a pilot and a day later; prefer a non-production
  target.
- **Provider mirror / artifact host** request rate and errors during runs.
- **Force-delete with a run in flight:** confirm the agent pod / capacity slot is
  released (watch for orphaned agent pods after a pilot timeout).
