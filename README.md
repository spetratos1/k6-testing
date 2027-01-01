# k6 TFE testing framework

Config-driven load and capacity testing for Terraform Enterprise / HCP Terraform,
built on [k6](https://grafana.com/docs/k6/latest/). One JSON **suite file**
describes a set of scenarios — API checks, workspace-lifecycle tests, capacity
ladders — that run from a jump host outside the cluster, over the TFE HTTPS API
only. Adding a kind of test is a new script, not a change to the runner.

The only runtime dependency is the **`k6` binary**. Validation and the self-tests
run under k6 too; there is no Node or other toolchain requirement.

See `docs/ARCHITECTURE.md` for how it fits together, `docs/CONFIG.md` for the
suite format, and `CHANGELOG.md` for what has landed.

## Layout

```
run.sh                          orchestrate a suite: resolve → run each scenario → roll up
resolve.js                      validate a suite + hand run.sh its plan (k6)
cleanup.js                      workspace startup guard / teardown (k6)
suite-index.js                  roll per-scenario results up into suite.json (k6)
ladder-merge.js                 fold a ladder's per-step files into one summary.json (k6)
validate-suite.js               validate a suite + print the run plan (offline, no TFE)
tfe-ping.js                     read-only TFE/HCP connectivity + auth check
scripts/workspace-lifecycle.js  run a config-defined lifecycle scenario -> summary.json
scripts/organization-api.js     read-only API checks (single or multi-workload) -> summary.json
tests/config_test.js            self-test for the config layer (merge + validate)
tests/knee_test.js              self-test for the ladder knee analysis
lib/
  config/
    load.js      parse + scenario selection (enabled / tags)
    validate.js  whole-suite validation (format v1)
    merge.js     defaults -> effective scenario (the merge rules)
    executors.js k6 executor table, shared by merge + validate
    options.js   effective scenario -> k6 options
  tfe.js         TFE/HCP JSON:API client (request core + methods)
  tfe/lifecycle.js  one run lifecycle: workspace -> config version -> run -> delete
  util.js        run states + phase-duration derivation from status-timestamps
  knee.js        capacity-ladder analysis (knee / safe operating concurrency)
  metrics.js     custom k6 metrics
  k6/summary.js  handleSummary result shaping + per-run CSV rows
config/
  suite.schema.json           JSON Schema (editor hints; validate.js is authoritative)
  examples/hcp-smoke.json     HCP Terraform example (app.terraform.io)
  examples/workloads.json     two scenarios on different workloads
  examples/ladder.json        capacity-ladder example
  examples/nightly-checks.json
workload/hello/               provider-free no-op Terraform config (one resource)
workload/two-files/           heavier provider-free config (resource_count resources)
docs/                         ARCHITECTURE.md, CONFIG.md
```

`lib/config/*` imports no k6 APIs, so the same validation and merge run under k6
and in the self-test. Everything under `lib/tfe*`, `lib/metrics.js` and the entry
scripts needs the k6 runtime and (except the config checks) a reachable TFE.

## Usage

Offline — no TFE:

```bash
k6 run validate-suite.js -e SUITE_FILE=config/examples/nightly-checks.json -e TAGS=nightly
k6 run tests/config_test.js        # config-layer self-tests; non-zero exit on failure
k6 run tests/knee_test.js          # ladder knee-analysis self-tests
```

Connectivity check — needs a reachable TFE/HCP and a suite file. The token is read
from the environment variable **named** by the suite's `tfe.token_env`; it is
never written in the suite or logged:

```bash
export TFE_TOKEN=xxxxx                 # the variable your suite names
export SSL_CERT_FILE=/path/ca.pem      # private CA, preferred over tls_no_verify
k6 run tfe-ping.js -e SUITE_FILE=config/examples/hcp-smoke.json
```

Run a suite and write results — creates and destroys workspaces, so `TFE_TOKEN`
needs create / queue-plan / apply / delete rights (an owners-team or user token).
`run.sh` runs each runnable scenario in order: resolve, package the config
archive (the bundled `workload/hello` when a scenario names none), guard against
another run's leftover workspaces, run it, assemble `runs.csv`, tear its
workspaces down — then roll everything up into `suite.json`.

```bash
export TFE_TOKEN=xxxxx
./run.sh config/examples/hcp-smoke.json
# -> results/<id_prefix>-YYYYMMDD-HHMMSS-<hex>/
#      suite.json              index across scenarios
#      smoke/     { summary.json, runs.csv, effective.json, test.log, guard/cleanup.json }
#      lifecycle/ { ... }
#      api/       { summary.json, ... }   read-only API checks (no workspaces)
```

- Name a scenario to run just that one: `./run.sh config/examples/hcp-smoke.json lifecycle`.
- `TAGS=nightly ./run.sh suite.json` restricts which scenarios are runnable.
- `KEEP=1 ./run.sh ...` leaves the workspaces in place (skips teardown) so you can
  inspect the runs in the UI; delete them yourself afterward.
- `TARBALL_PATH=/path/to.tar.gz ./run.sh ...` overrides the config archive for
  every scenario; `ARTIFACTORY_TOKEN` is the bearer for a `configuration.url` fetch.
- `run.sh` exits non-zero if any scenario failed. A scenario type it can't run yet
  (a ladder) is recorded as `skipped`, not run.

Each scenario can use its own workload: its `configuration` (archive via `url` or
`file`, plus `run_variables` and `terraform_version`) is merged over `defaults`
and resolved per scenario. `config/examples/workloads.json` shows it — a `light`
scenario on `workload/hello` and a `heavy` one on `workload/two-files`, each with
its own variables and Terraform version:

```bash
./run.sh config/examples/workloads.json
```

A **capacity ladder** reruns a scenario's script at rising concurrency steps.
`config/examples/ladder.json` runs steps `[1, 2, 3]` plus a return-to-baseline,
each `constant-vus` for the `dwell`:

```bash
./run.sh config/examples/ladder.json
```

Each step writes a `step-<n>.json`, then those are folded into one `summary.json`
with the knee analysis — the lowest concurrency where a saturation `signal`
trips (throughput plateau, p95 run-duration rise, or failure rate), the safe
operating concurrency below it, where that falls relative to the configured
ceiling, and the return-to-baseline drift.

By default the ladder **stops early** once the knee is confirmed one step past
it, rather than running the whole `concurrency` list; set `EARLY_STOP=0` to run
every step.

Alongside each step, a 1-VU **observer** samples how many runs are actually
executing and records it as that step's `observed_concurrency` — the check that a
step reached the concurrency it targeted. It counts cluster-wide via the
site-admin runs API when `tfe.admin_token_env` is set (self-managed TFE), else
this framework's own runs by workspace prefix (the only option on HCP). Turn it
off with `OBSERVE=0`; force a mode with `OBSERVE_MODE=admin|org`.

The lower-level `scripts/workspace-lifecycle.js` can also be invoked directly
(it's what `run.sh` runs); see its header for the env it expects.

## Roadmap

Landed: the config foundation, the TFE client, the read-only ping, one run
lifecycle, config-defined scenarios (single and multi-workload), the `run.sh`
orchestrator running a whole suite with a `suite.json` rollup, and a capacity
ladder that executes its concurrency steps, analyzes them into a knee result,
stops early once the knee is confirmed, and samples achieved concurrency per step
(see `CHANGELOG.md`). Next: Grafana/observability wiring.

## Security notes

- Suite files hold env-var **names**, never secrets. The client reads the token
  from the environment and never logs the Authorization header.
- The client does not follow cross-origin redirects with the bearer, and the
  configuration-archive upload (a pre-signed URL) is sent without it.
- Prefer a real private CA via `SSL_CERT_FILE` over `tfe.tls_no_verify`.
