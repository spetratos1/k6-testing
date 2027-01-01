# Architecture

The framework turns a declarative **suite file** into TFE/HCP runs and a result.
It runs from a jump host with only the k6 binary; everything is plain ES modules
k6 loads directly.

## Two layers

**The config layer (`lib/config/*`) is pure** — it imports no k6 APIs. It parses a
suite, validates it against format version 1, and merges `defaults` into each
scenario to produce an "effective" scenario. Because it's pure, the identical
code runs inside every k6 entry script and in `tests/config_test.js`, and could
run anywhere else JavaScript does.

**The runtime layer needs k6 and a reachable TFE.** `lib/tfe.js` is the JSON:API
client; `lib/tfe/lifecycle.js` performs one run lifecycle; `lib/metrics.js` and
`lib/k6/summary.js` record and shape results; `lib/util.js` derives durations.
The entry scripts at the top level wire these together.

## Request path

Every API call goes through one method, `TFEClient.request()`:

- retries 429, 5xx and transport errors with exponential backoff + jitter,
  honoring `Retry-After`;
- tags each request with `method + path` where resource IDs are collapsed to
  `:id`, so metrics don't fan out per workspace/run;
- never follows cross-origin redirects with the bearer, and never logs it.

The read/workspace/configuration-version/run methods are thin wrappers over it.
The one exception is the configuration-archive upload, which is a raw `PUT` to a
pre-signed URL sent without the Authorization header.

## Running a scenario

`scripts/workspace-lifecycle.js`:

1. **init** — read the suite (`open()`), validate it, pick the named scenario,
   merge defaults, and `export const options` built from the scenario's `k6`
   block (`lib/config/options.js`). k6 reads `options` once, at init.
2. **per iteration** — `lib/tfe/lifecycle.js` creates a workspace, uploads the
   config archive, waits for it to process, creates a run, polls it to a terminal
   state (confirming the apply when the run pauses for it), derives phase
   durations, and deletes the workspace. The script records each run into k6
   metrics and logs a `TFERUN,` row.
3. **handleSummary** — the only place k6 lets a test write files. It reads k6's
   aggregated metrics and writes `summary.json`. Per-run rows can't be written
   here (it sees aggregates, not rows), so they travel as log lines and are
   assembled into a CSV outside k6.

## Orchestration

`run.sh` ties a run together without parsing JSON itself. It calls `resolve.js`
(k6) to validate the suite and emit, under `results/`, a few flat files: the run
id, a plan (runnable scenarios → type and script), and each scenario's config
source. It then loops the plan in array order; for each scenario it packages or
fetches the config archive, runs `cleanup.js` in guard mode (refuse to start if
another run's `k6tfe-*` workspaces linger), creates the result directory, runs
the scenario, assembles `runs.csv` from the logged `TFERUN,` lines, and runs
`cleanup.js` in teardown mode. A failed scenario is logged and the loop continues;
`run.sh` exits non-zero at the end if any failed. Finally `suite-index.js` reads
each scenario's `summary.json` and writes `suite.json`.

A ladder scenario is driven differently: `run.sh` runs its script once per
`concurrency` step (plus the return-to-baseline) under `constant-vus`, and each
step writes its own `step-<label>.json`. `ladder-merge.js` then scores those with
`lib/knee.js` and writes one `summary.json` — the knee (lowest concurrency where
a saturation signal trips), the safe operating concurrency, where that falls
against the configured ceiling, and the return-to-baseline drift. Between steps
`run.sh` runs the same analysis in eval mode and stops the ladder once the knee
is confirmed one step past, so it need not run the whole concurrency list.

Alongside each step runs a second k6 process, `scripts/observer.js` — a single VU
that samples, over the step's dwell and drain, how many runs are actually
executing (`lib/observe.js` defines which run phases count and the sample
statistics). It counts cluster-wide through the site-admin runs API when an admin
token is configured, otherwise this framework's own runs by workspace-name prefix
(the only path on HCP). `ladder-merge.js` folds the peak/mean/p95 into each stage
as `observed_concurrency`, so a step that never reached its target concurrency is
visible rather than silently skewing the knee. The JSON:API response parsing is
pure and shared with the client, so it is covered by `tests/observe_test.js`.

The division of labor is deliberate: k6 can't create directories (its
`handleSummary` only writes files), so `resolve.js` writes only flat files and
`run.sh` does every `mkdir -p`. That's why the result directory always exists by
the time a scenario's `handleSummary` writes into it.

## Durations

Phase durations come from the run's `status-timestamps`, not from the poll loop —
the loop only decides *when* to read and *when* to confirm the apply. Subtracting
the timestamps (plan-queued → planning → planned → confirmed → applying → applied)
gives TFE's own phase boundaries. Keys that are absent yield `null` rather than a
guess, so a result never reports a fabricated number.

## Design decisions worth knowing

- **Tokens are referenced by env-var name.** The suite stores the *name*; the
  secret stays in the environment. This keeps suites shareable and keeps secrets
  out of logs and results.
- **One executor table (`lib/config/executors.js`).** Both the merge (which
  prunes inherited fields that don't apply once a scenario changes executor) and
  the validator (which rejects fields that don't apply) read it, so they can't
  disagree.
- **k6-only.** No post-processing toolchain is assumed; anything that would need
  one (e.g. assembling the per-run CSV) is a shell one-liner or deferred to the
  orchestrator.

## Extending it

- **A new kind of test** is a new script under `scripts/` that exports a `default`
  function (one unit of work) and a `handleSummary` that writes a result. Reuse
  `lib/tfe/lifecycle.js`, `lib/metrics.js` and `lib/k6/summary.js` so results stay
  consistent. A script can export several functions (as `organization-api.js`
  does); a multi-workload scenario names them per workload via `exec`, and k6
  runs the workloads concurrently.
- **A new workload** is a directory under `workload/` packaged as a `.tar.gz` and
  referenced by a scenario's `configuration`; no code changes.
- **A different schedule** is a different k6 executor in the scenario's `k6`
  block; `lib/config/options.js` forwards any executor the format allows.
