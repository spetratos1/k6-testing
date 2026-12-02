# The k6 TFE testing framework

A small, config-driven framework for load- and capacity-testing Terraform
Enterprise with [k6](https://grafana.com/docs/k6/latest/). You describe a **suite**
of scenarios in one JSON file (see `CONFIG.md`); the framework validates it, runs
each scenario, and writes one result folder per run. Adding a new kind of test is
a new script in `scripts/` — no change to the runner.

Everything runs from a jump host outside the cluster and talks to TFE over its
HTTPS API only. Secrets are passed as environment-variable **names** in the suite
file; the values stay in the environment.

## One command

```bash
TFE_TOKEN=… ./run.sh config/examples/nightly-checks.json
# only the scenarios tagged "nightly":
TAGS=nightly TFE_TOKEN=… ./run.sh config/examples/nightly-checks.json
```

`run.sh` is deliberately thin. It does no JSON parsing of its own; a k6 "resolve"
step does that and hands back a plan:

```
run.sh
  k6 run resolve.js        validate the suite, merge defaults, emit the plan +
                           one effective.json per scenario   (aborts if invalid)
  for each runnable scenario, in array order:
      fetch config archive (url|file, sha256-checked)
      k6 run cleanup.js MODE=guard      refuse to start on another run's leftovers
      run it:
        executor scenario -> k6 run <script>
        ladder scenario   -> k6 run <script> once per concurrency step, with an
                             early-stop check between steps, then a merge step
      build runs.csv from the k6 log
      k6 run cleanup.js MODE=cleanup    delete this scenario's workspaces
  k6 run suite-index.js    roll the per-scenario summaries into suite.json
```

Why one k6 process per ladder step: k6 can only write files from `handleSummary()`,
which runs once at the end of a run. One run per step means each step writes its
own summary directly, with no cross-run aggregation inside k6 — the ladder's
stepping, early-stop, and merge live in bash + a small analysis step instead.

## Layout

```
run.sh                     suite orchestrator (bash)
resolve.js                 k6: validate + merge + emit the run plan
cleanup.js                 k6: startup guard / per-scenario teardown (TFE is the inventory)

config/
  suite.schema.json        JSON Schema (editor hints)
  infra-queries.json       operator-owned PromQL for the report step (see DASHBOARD.md)
  examples/nightly-checks.json

lib/
  config/                  PURE (no k6 imports) — unit-tested in Node
    load.js                parse, suite-id, scenario selection (enabled + tags)
    validate.js            whole-suite validation (format v1)
    merge.js               defaults -> effective scenario (the merge rules)
    executors.js           the k6 executor table (shared by merge + validate)
    options.js             effective scenario -> k6 options.scenarios
  tfe.js                   TFE JSON:API client (k6/http)
  tfe/lifecycle.js         one run lifecycle: workspace -> config -> run -> poll -> delete
  k6/summary.js            handleSummary shaping + per-run CSV rows
  metrics.js               custom k6 metrics (Counter/Trend/Rate — no histogram)
  knee.js                  capacity knee / saturation analysis
  constants.js             internal defaults (workspace naming, poll cadence)
  util.js                  durations, run-state groups, phase-duration derivation

scripts/                   k6 entry points — THE extension axis
  workspace-lifecycle.js   run lifecycle workload (executor-driven or one ladder step)
  organization-api.js      read-only API checks (single or multi-workload)
  ladder-eval.js           knee analysis: eval (per-step) and merge (final)
  suite-index.js           suite.json rollup

workload/                  synthetic Terraform configs (the thing TFE actually runs)
tools/validate-suite.mjs   Node CLI: validate a suite + print the run plan
test/                      Node --test suites for merge + validate
```

The split that matters: **`lib/config/*` is pure** and imports no k6 APIs, so the
same validation and merge run at k6 startup *and* in Node (`npm test`, the CLI).
Anything that touches TFE or writes result files is a k6 script.

## The three scenario shapes

A scenario is one of three shapes; `CONFIG.md` defines the fields.

| Shape | Declared by | How it runs |
|---|---|---|
| single workload | `k6` with executor fields | one `k6 run`; the executor schedules iterations |
| multiple workloads | `k6.scenarios: { … }` | one `k6 run`; k6 runs the named workloads concurrently |
| capacity ladder | `ladder` | the script is rerun once per `concurrency` value under `constant-vus`, plus an optional return-to-baseline; steps merge into one capacity summary |

All three run the scenario's `script`. For a ladder, the same script is driven at
each step (constant-vus pins concurrency); the script notices `LADDER_STEP` and
builds step options instead of its own executor block.

## Results

```
results/<suite_id>/                 suite_id = <id_prefix>-YYYYMMDD-HHMMSS-<hex> (UTC)
  suite.json                        index: every scenario's headline + status
  suite.input.json                  a copy of the suite that was run
  <scenario>/
    effective.json                  the scenario after defaults were merged
    summary.json                    the result (shape depends on the scenario kind)
    runs.csv                        one row per run (lifecycle scenarios)
    test.log                        raw k6 log (TFERUN / TFEERR lines, failures)
    guard.json / cleanup.json       workspace hygiene outcomes
```

A lifecycle scenario's `summary.json` carries per-run duration percentiles; a
ladder's carries the knee analysis (see `RESULTS.md`); an API scenario's carries
latency and status counts. `suite.json` rolls up the headline of each.

Prometheus/Grafana retention here is ~12h and retention is manual — see
`RESULTS.md` (results) and `DASHBOARD.md` (the Grafana view). Observability is
deliberately **not** part of the suite file; the report step reads
`infra-queries.json` and a Grafana connection from flags/env.

## Extending it

**Add a test type** — drop a script in `scripts/` and reference it with `script`
(or `exec` for a named workload). A script exports a `default` function (the work
one iteration does) and a `handleSummary(data)` that writes
`results/<suite_id>/<name>/summary.json`. Reuse `lib/tfe/lifecycle.js`,
`lib/metrics.js`, and `lib/k6/summary.js` so results stay consistent. A script
that should be ladder-able reads `__ENV.LADDER_STEP` and passes it to
`buildOptions` (as `workspace-lifecycle.js` does), and exports `observe` for the
depth sampler.

```jsonc
// a scenario pointing at a new script
{ "name": "policy-eval", "script": "scripts/policy-eval.js",
  "k6": { "executor": "constant-vus", "vus": 5, "duration": "3m" } }
```

**Add a workload** — a new synthetic Terraform config under `workload/`, packaged
as a `.tar.gz`, referenced by `configuration.url` or `configuration.file`. The k6
script doesn't change; the workload is data.

**Change scheduling** — pick a different k6 executor in the scenario's `k6` block.
No code change: `lib/config/options.js` forwards any executor the format allows.

**Add an infra signal** — add a query to `config/infra-queries.json` (and a panel
per `DASHBOARD.md`); the report step and the ladder's `first_bottleneck` pick it
up.

## What is deliberately not configurable

Kept out of the format on purpose, with internal defaults in `lib/constants.js`
(operationally overridable through a scenario's `params`):

- **Workspace naming** — fixed `k6tfe-<suite>-<scenario>-v<vu>-i<seq>` so the
  startup guard can always recognize this framework's workspaces and refuse to
  run over another run's leftovers.
- **Poll cadence, run deadline, execution mode, auto-apply** — sensible defaults;
  override per scenario via `params` (e.g. `"params": { "run_interval": "10s" }`).
- **Observability** — not in the suite file (see above).

## Validate and test

```bash
npm test                                   # merge + validate unit tests (Node)
node tools/validate-suite.mjs <suite.json> --tags nightly   # validate + print plan
```

`resolve.js` runs the same validator at startup, so an invalid suite never
reaches TFE.

## Security recap

- Scenario files hold env-var **names** only (`token_env`, `run_token_env`); the
  client never logs the `Authorization` header.
- The `TFE_TOKEN` must be able to **force-delete** workspaces (cleanup).
- Prefer a real private CA (`SSL_CERT_FILE`) over `tfe.tls_no_verify`.
- Do not expose Prometheus, Grafana, the Kubernetes API, or the nodes to the jump
  host; the only outbound calls beyond TFE are the report step's Grafana API
  calls.
