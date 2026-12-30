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
validate-suite.js               validate a suite + print the run plan (offline, no TFE)
tfe-ping.js                     read-only TFE/HCP connectivity + auth check
scripts/workspace-lifecycle.js  run a config-defined lifecycle scenario -> summary.json
tests/config_test.js            self-test for the config layer (merge + validate)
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
  metrics.js     custom k6 metrics
  k6/summary.js  handleSummary result shaping + per-run CSV rows
config/
  suite.schema.json           JSON Schema (editor hints; validate.js is authoritative)
  examples/hcp-smoke.json     HCP Terraform example (app.terraform.io)
  examples/nightly-checks.json
workload/hello/               provider-free no-op Terraform config for smoke runs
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
```

Connectivity check — needs a reachable TFE/HCP and a suite file. The token is read
from the environment variable **named** by the suite's `tfe.token_env`; it is
never written in the suite or logged:

```bash
export TFE_TOKEN=xxxxx                 # the variable your suite names
export SSL_CERT_FILE=/path/ca.pem      # private CA, preferred over tls_no_verify
k6 run tfe-ping.js -e SUITE_FILE=config/examples/hcp-smoke.json
```

Run a scenario and write a result — creates and destroys workspaces, so
`TFE_TOKEN` needs create / queue-plan / apply / delete rights (an owners-team or
user token). Pass `SUITE_FILE` and `TARBALL_PATH` as absolute paths:

```bash
tar -czf /tmp/hello.tar.gz -C workload/hello .
k6 run scripts/workspace-lifecycle.js \
  -e SUITE_FILE="$PWD/config/examples/hcp-smoke.json" \
  -e SCENARIO_NAME=lifecycle \
  -e TARBALL_PATH=/tmp/hello.tar.gz
# -> ./lifecycle-summary.json   (the "lifecycle" scenario: per-vu-iterations, vus:2, iterations:3)
```

- `-e KEEP=1` leaves the workspaces in place so you can inspect the runs in the UI
  (delete them yourself afterward).
- `-e RESULT_DIR=<dir>` writes `<dir>/summary.json` instead of the flat file;
  create the directory first (k6 does not create it).
- Per-run rows are logged as `TFERUN,` lines; to collect them into a CSV now:
  ```bash
  k6 run scripts/workspace-lifecycle.js ... 2>run.log
  { echo 'scenario,vu,seq,workspace,run_id,outcome,has_changes,plan_queue_sec,plan_sec,apply_queue_sec,apply_sec,run_sec,timed_out,deleted'; \
    grep -oE 'TFERUN,[^ ]+' run.log | sed 's/^TFERUN,//'; } > lifecycle-runs.csv
  ```

## Roadmap

Landed: the config foundation, the TFE client, the read-only ping, one run
lifecycle, and config-defined scenarios that write `summary.json` (see
`CHANGELOG.md`). Next: a `run.sh` orchestrator (run a whole suite in order, fetch
the config archive, roll results up), then multi-workload scenarios, the capacity
ladder, and Grafana/observability wiring.

## Security notes

- Suite files hold env-var **names**, never secrets. The client reads the token
  from the environment and never logs the Authorization header.
- The client does not follow cross-origin redirects with the bearer, and the
  configuration-archive upload (a pre-signed URL) is sent without it.
- Prefer a real private CA via `SSL_CERT_FILE` over `tfe.tls_no_verify`.
