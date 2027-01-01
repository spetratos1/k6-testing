# Changelog

The framework is built in small, independently reviewable milestones. Each one
leaves the tree runnable with only the k6 binary.

## 4.4 — capacity ladder: achieved-concurrency observer

- `lib/observe.js` (new, pure): executing-state set, sample statistics
  (`observedStats`), `achievedRatio`, and the JSON:API parsing helpers
  (`countExecutingOnPage`, `paginationTotal`) the observer and client share.
- `lib/tfe.js`: `adminExecutingCount` (site-admin runs API, cluster-wide) and
  `orgExecutingCount` (this framework's runs by workspace prefix, via
  `include=current-run` with a direct-read fallback).
- `scripts/observer.js` (new): a 1-VU probe that samples executing concurrency
  across a step's dwell+drain and writes `observe-<label>.json`. Mode auto/admin/org.
- `run.sh`: runs the observer alongside each ladder step; `OBSERVE`,
  `OBSERVE_MODE`, `OBSERVE_INTERVAL` env.
- `ladder-merge.js`: folds observed concurrency into each stage and the result
  (`achieved_concurrency_at_knee`, `achieved_note` when a step fell short).
- `tfe.admin_token_env` (optional, env-var name) accepted by the validator.
- `tests/observe_test.js` (new, k6).

## 4.3 — capacity ladder: early-stop

- `ladder-merge.js`: a `MODE=eval` that writes `decision.env` (`KNEE_CONFIRMED`)
  from the steps run so far, alongside the existing `MODE=merge`.
- `run.sh`: between steps it evaluates the knee and stops the ladder once it is
  confirmed one step past, instead of running the whole `concurrency` list.
  `EARLY_STOP=0` runs every step; the merged result is labeled `stopped_early`.
- `suite-index.js`: treats a `stopped_early` ladder as ok.

## 4.2 — capacity ladder: knee analysis + merged result

- `lib/knee.js`: scores the steps and finds the knee (lowest concurrency where a
  saturation signal trips), the limiting signal, the confirming step, and the
  safe operating concurrency. Pure.
- `ladder-merge.js`: folds the per-step files into one `summary.json` — stages,
  knee result, ceiling interpretation, and return-to-baseline drift. `run.sh`
  runs it after the steps.
- `suite-index.js`: ladder scenarios now report a knee / safe row.
- `tests/knee_test.js`: self-test for the analysis.

## 4.1 — capacity ladder: steps execute

- `lib/config/options.js`: `buildLadderStepOptions` (one `constant-vus` step with
  an `abortFailureRate` threshold) and a `buildOptions` dispatcher.
- `scripts/workspace-lifecycle.js`: ladder mode — when invoked with a step, it
  holds that concurrency for the dwell and writes `step-<label>.json`.
- `run.sh`: runs a ladder scenario by looping its `concurrency` steps (plus the
  return-to-baseline) instead of skipping it; shared archive/guard/teardown
  helpers now back both executor and ladder scenarios.
- `resolve.js`: emits each ladder scenario's concurrency and return-to-baseline.
- Added `config/examples/ladder.json`. No knee analysis or merged result yet —
  that is the next ladder slice.

## Per-scenario workloads (verification + terraform_version)

- Confirmed each scenario can drive its own workload: `configuration` (archive via
  `url`/`file`, plus `run_variables`) is merged per scenario, resolved to that
  scenario's archive by `run.sh`, and applied to its run.
- Wired `configuration.terraform_version` onto the workspace (`createWorkspace`);
  it was validated and merged but previously ignored.
- Added `workload/two-files` (a heavier provider-free config driven by
  `resource_count`) and `config/examples/workloads.json` demonstrating two
  scenarios on different workloads with different variables and Terraform versions.

## 3.3 — multi-workload scenarios

- `lib/config/options.js`: the multi-workload form (`k6.scenarios`) now builds one
  k6 scenario per named workload (run concurrently); single-workload unchanged.
- `scripts/organization-api.js`: read-only API-check workload exporting
  `listOrganizations` / `listProjects` / `listWorkspaces`, each recording latency
  and a 200 check. No workspaces, nothing to guard or tear down.
- `lib/metrics.js`: API latency Trend and check-failure Rate.
- `scripts/workspace-lifecycle.js`: the multi-workload guard is gone (the form is
  supported now).
- `suite-index.js`: an API scenario with a non-zero check-failure rate is marked
  failed.
- Example gains an `api` scenario (concurrent list-projects + list-workspaces).

## 3.2 — full suite

- `run.sh`: runs every runnable scenario in array order (or a single named one),
  continuing past a failed scenario and exiting non-zero if any failed. A
  scenario type it can't run yet (ladder) is recorded as skipped.
- `suite-index.js`: rolls each scenario's `summary.json` up into
  `results/<run-id>/suite.json`.
- Example restructured into two runnable lifecycle scenarios (`smoke`,
  `lifecycle`); the placeholder `ping` scenario was removed (connectivity stays
  in `tfe-ping.js`).

## 3.1 — single-scenario orchestrator

- `run.sh`: resolve a suite, pick a scenario, package/fetch its config archive
  (defaults to the bundled `workload/hello`, sha256-checked when given), guard
  against another run's leftover workspaces, run it into
  `results/<run-id>/<scenario>/`, assemble `runs.csv` from the log, and tear the
  workspaces down.
- `resolve.js`: validates the suite, computes the run id, and emits the plan and
  per-scenario config source for `run.sh` (flat files; `run.sh` makes the result
  directories, since k6 can't).
- `cleanup.js`: workspace startup guard and per-scenario teardown, with TFE as
  the inventory.
- `lib/tfe.js`: paginated `listWorkspaces(org, prefix)`.
- `lib/util.js`: workspace-naming helpers shared by the script and cleanup.
- `lib/config/load.js`: `makeSuiteId` (reintroduced for the run id).
- `scripts/workspace-lifecycle.js`: names workspaces with the run id and writes
  `effective.json` beside `summary.json`.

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
