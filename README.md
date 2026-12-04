# k6 TFE testing framework

Config-driven load and capacity testing for Terraform Enterprise with k6. One
JSON **suite file** describes a set of scenarios — API checks, workspace-lifecycle
tests, capacity ladders — that run in order from a jump host outside the cluster,
over the TFE HTTPS API only. Adding a kind of test is a new script, not a change
to the runner.

**The only runtime dependency is the `k6` binary.** Validation and the self-tests
run under k6 too — no Node, no other toolchain.

## Status: built iteratively

| Iteration | Scope | State |
|---|---|---|
| 1 | Suite config foundation — parse, validate, defaults-merge; offline, no TFE | done |
| **2.1** | **TFE client + read-only connectivity ping** | **this drop** |
| 2.2 | One run lifecycle end to end (create → … → delete) | planned |
| 2.3 | Record a scenario from config (metrics, summary.json, runs.csv) | planned |
| 3.1 | Single-scenario orchestrator (run.sh, resolve, archive fetch, cleanup) | planned |
| 3.2 | Many scenarios + tags/enabled selection + suite.json rollup | planned |
| 3.3 | Multi-workload read-checks (organization-api) | planned |
| 4 | Capacity ladder (step mode, knee early-stop + merge, return-to-baseline) | planned |
| 5 | Observability wiring (Grafana annotations + infra pull) | planned |

## What's here (cumulative through 2.1)

```
validate-suite.js        k6: validate a suite + print its run plan   (iter 1)
tests/config_test.js     k6: self-test for merge + validate          (iter 1)
tfe-ping.js              k6: read-only TFE connectivity/auth check    (iter 2.1)
lib/config/
  load.js                parse, suite-id, scenario selection (enabled + tags)
  validate.js            whole-suite validation (format v1)
  merge.js               defaults -> effective scenario (the merge rules)
  executors.js           the k6 executor table (shared by merge + validate)
lib/tfe.js               TFE JSON:API client — request core + read-only methods (iter 2.1)
config/
  suite.schema.json      JSON Schema (editor hints)
  examples/nightly-checks.json
docs/CONFIG.md           the suite format, field by field
```

`lib/config/*` imports no k6 APIs, so it runs identically offline and inside the
orchestrator later. `lib/tfe.js` needs the k6 runtime and a reachable TFE.

### Use it

```bash
# config layer — offline, no TFE:
k6 run validate-suite.js -e SUITE_FILE=config/examples/nightly-checks.json -e TAGS=nightly
k6 run tests/config_test.js        # self-tests; non-zero exit on any failure

# connectivity check — needs a reachable TFE and a real suite file:
export TFE_TOKEN=xxxxx             # the var NAMED by tfe.token_env in your suite
export SSL_CERT_FILE=/path/ca.pem  # private CA (preferred over tls_no_verify)
k6 run tfe-ping.js -e SUITE_FILE=my-suite.json
```

`tfe-ping.js` validates the suite, then makes at most two authenticated **GET**s
(the account, and the default org if named). It creates nothing. A failure aborts
with the HTTP status and what to check. The token is read from the environment
variable named by `tfe.token_env`; it never appears in the suite or the logs.

## Iteration 2.1 — read-only on purpose

No workspaces, runs, configuration versions, or any write. The mutating lifecycle
is iteration 2.2. The client's request core (retry/backoff, 429 handling, no
cross-origin redirect with the bearer) is the basis the later Runs-API reads —
run status and `status-timestamps` for run/phase durations — will build on.
