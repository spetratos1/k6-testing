# Suite configuration format — version 1

A **suite file** is one JSON document describing a set of TFE tests to run in
order. A suite can mix API checks, workspace-lifecycle tests, and capacity
ladders; shared settings live in `defaults` and each scenario overrides what it
needs. To write or change a test you edit JSON — never the scripts.

This document explains the k6 concepts the format rests on, then specifies every
field and the rules that validate it. The authoritative checker is
`lib/config/validate.js`, run standalone with `k6 run validate-suite.js` (and, in
a later iteration, at suite startup); `config/suite.schema.json` gives editor
hints.

---

## 1. The k6 concepts the format rests on

A scenario's `k6` block is a declarative description of **k6 scenarios**, so k6's
execution model comes first.

**Scenarios, executors, VUs, iterations.** k6 runs load as one or more
**scenarios**, each with an **executor** that decides how work is scheduled. A
**VU** (virtual user) is a parallel worker that repeatedly runs an `exec`
function; one pass is an **iteration**. In the lifecycle workload one iteration is
one full TFE run (workspace → config version → run → poll → apply → delete), so
**1 VU = 1 in-flight run**.

**Lifecycle.** A k6 test runs in phases
([test lifecycle](https://grafana.com/docs/k6/latest/using-k6/test-lifecycle/)):
*init* (module top level, where `open()` reads files and no network is allowed —
which is why the workload archive is fetched by `run.sh` beforehand and only
`open()`-ed), optional `setup()`/`teardown()`, the VU iterations, and
**`handleSummary()`**, which writes the result files and runs **even if the test
is aborted** — so a result lands even when a threshold or an early stop fires.

**Open vs closed model**
([docs](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/)):

- **Closed** (`constant-vus`, `ramping-vus`, `per-vu-iterations`,
  `shared-iterations`): a VU starts its next iteration only when the previous one
  finishes, so in-flight work is capped by the VU count.
- **Open** (`constant-arrival-rate`, `ramping-arrival-rate`): iterations start at
  a set rate regardless of completion, and k6 adds VUs to sustain it.

The format allows **any** executor, because a suite does different jobs: an API
read-check may want an arrival rate; a soak wants `constant-vus` for a duration; a
smoke wants a single `per-vu-iterations`. The one place the choice is made for you
is the **capacity ladder**: measuring execution concurrency is a closed-model
question (set VUs = concurrency and exactly N runs are in flight), so a `ladder`
always runs the script under `constant-vus`, one step per concurrency value. An
open model there would launch runs regardless of how fast TFE drains them and
measure arrival pressure instead of capacity.

**Graceful stop.** When a scenario's `duration` ends, k6 waits up to
`gracefulStop` (k6 default 30s) for in-flight iterations to finish. Because a
lifecycle iteration is multi-minute and ends by deleting a workspace, 30s is far
too short — it would orphan workspaces and truncate samples. Set `gracefulStop`
(and a ladder's `ladder.gracefulStop`) to at least one full run.

**Executors at a glance:**

| Executor | Model | Required fields | Typical use |
|---|---|---|---|
| `per-vu-iterations` | closed | — (`vus`,`iterations` default 1) | smoke: a fixed number of runs |
| `shared-iterations` | closed | — | a fixed total shared across VUs |
| `constant-vus` | closed | `duration` | soak / ladder step: hold N for a time |
| `ramping-vus` | closed | `stages` | ramp VUs through stages |
| `constant-arrival-rate` | open | `rate`,`duration`,`preAllocatedVUs` | sustained request rate |
| `ramping-arrival-rate` | open | `stages`,`preAllocatedVUs` | ramped request rate |

Single-form `k6` with no `executor` defaults to `ramping-vus` (which then requires
`stages`). Fields that don't apply to the chosen executor are rejected, not
ignored — `stages` on `constant-vus` is an error.

---

## 2. Top-level fields

| Field | Required | Meaning |
|---|---|---|
| `version` | yes | Format version; `1` is the only supported value. |
| `test` | yes | Suite identity. |
| `tfe` | yes | Shared TFE address and env-var names for credentials. |
| `defaults` | no | Values inherited by scenarios; a scenario overrides what it sets. |
| `scenarios` | yes | Non-empty, ordered list of scenarios; they run in array order. |

Relative paths (`script`, `configuration.file`) are resolved from the directory
containing the suite file; the built-in `scripts/*` also resolve from the
framework root.

### 2.1 `test`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `name` | non-empty string | required | Human-readable suite name. |
| `id_prefix` | string | `latest` | Prefix of the generated run id (`<id_prefix>-YYYYMMDD-HHMMSS-<hex>`). |

### 2.2 `tfe`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `address` | https URL | required | TFE base URL. |
| `token_env` | env-var name | `TFE_TOKEN` | Variable holding the API token (must be able to **force-delete** workspaces). |
| `run_token_env` | env-var name | unset | Optional variable holding a separate token used for run creation/apply. |
| `admin_token_env` | env-var name | unset | Optional variable holding a **site-admin** token (self-managed TFE). Lets the ladder observer count runs cluster-wide via the admin runs API; without it the observer falls back to counting this framework's own runs. Not applicable on HCP, which doesn't expose the admin API. |
| `tls_no_verify` | boolean | `false` | Last-resort TLS bypass; prefer a private CA via `SSL_CERT_FILE`. |

Every `*_env` field names an **environment variable**, never a token itself — secrets stay out of the suite file.

---

## 3. `defaults` and how merging works

`defaults` is optional; every field in it is optional. A scenario inherits each
setting it does not set.

| Field | Type | Meaning |
|---|---|---|
| `organization` | string | Existing TFE organization. |
| `project` | string | Existing TFE project name. |
| `configuration` | object | Terraform archive + run variables. |
| `workspace` | object | Workspace cleanup policy. |
| `k6` | object | k6 executor and execution options. |
| `ladder` | object | Shared ladder settings (`dwell`, `gracefulStop`, `abortFailureRate`, `signals`, `observed`). Concurrency is set per scenario. Merged field-by-field with a scenario's ladder; no effect on scenarios without a ladder. |
| `script` | string | Script used by scenarios that don't set their own. |

Merge rules:

- **Scalars** (`organization`, `project`, `script`) — the scenario's value wins
  when set, otherwise the default is inherited.
- **`configuration`, `workspace`, single-form `k6`** — merged field-by-field; a
  field present on only one side is kept.
- **`configuration` source** — `url` or `file` (plus its `sha256`) is replaced as
  a unit: if a scenario names a `url` or `file`, it does **not** inherit the
  default `sha256` (a digest belongs to its archive). `terraform_version` and
  `run_variables` merge **independently** of the source — `run_variables` field by
  field, `terraform_version` kept unless overridden.
- **`k6`** — inherited **unconditionally** (a scenario with no `k6` block gets the
  default one). Two single-workload sides merge field by field; if either side is
  **multi-workload** (`k6.scenarios`), the scenario's `k6` replaces the default's
  as a unit and must stand on its own. When a scenario changes the `executor`,
  inherited fields that don't apply to the new executor are dropped (so a default
  `per-vu-iterations` `iterations` won't leak onto a `constant-vus` scenario);
  fields the scenario itself sets are kept and validated.
- **`ladder`** — inherited **conditionally**: `defaults.ladder` merges into a
  scenario's ladder only when the scenario declares `ladder`, and never turns a
  non-ladder scenario into one. `concurrency` (and `returnToBaseline`) are set per
  scenario, not in defaults.
- `name`, `enabled`, `tags`, `env`, `params` are scenario-only (never inherited).

### 3.1 `configuration`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `url` | https URL | unset | Archive location. Exactly one of `url`/`file`. |
| `file` | string | unset | Local archive path, relative to the suite file. |
| `sha256` | 64-hex | unset | Optional expected digest; the run fails if it doesn't match. |
| `terraform_version` | string | unset | Terraform version for the workspace. |
| `run_variables` | object | `{}` | Terraform variables per run (string/number/boolean). |

### 3.2 `workspace`

| Field | Type | Default | Meaning |
|---|---|---|---|
| `cleanup` | boolean | `true` | Delete the workspace at the end of each iteration. |

---

## 4. `k6` — the two forms

**Single-workload**: executor fields directly under `k6`.

```json
"k6": { "executor": "constant-vus", "vus": 8, "duration": "45m", "gracefulStop": "10m" }
```

**Multiple workloads**: a `scenarios` map of named workloads, run concurrently by
k6. A multi-workload block holds *only* `scenarios` (no top-level execution
fields), and each workload names its own `executor`.

```json
"k6": { "scenarios": {
  "organizations": { "executor": "constant-vus", "exec": "listOrganizations", "vus": 2, "duration": "2m", "tags": { "resource": "organizations" } },
  "projects":      { "executor": "constant-vus", "exec": "listProjects",      "vus": 3, "duration": "2m", "tags": { "resource": "projects" } }
} }
```

Execution fields (single form directly under `k6`; multi form inside each named
workload). `exec`, `startTime`, `env`, `tags` are named-workload fields.

| Field | Type | Default | Applies to |
|---|---|---|---|
| `executor` | string | `ramping-vus` (single form) | all; required per workload in multi form |
| `exec` | string | `default` | the exported function to run |
| `startTime` | duration | `0s` | delay before this workload starts (named workloads) |
| `env` / `tags` | object of strings | unset | script env / sample tags (named workloads) |
| `vus` | int ≥1 | 1 | `per-vu-iterations`, `shared-iterations`, `constant-vus` |
| `iterations` | int ≥1 | 1 | `per-vu-iterations` (per VU), `shared-iterations` (total) |
| `duration` | duration | required | `constant-vus`, arrival-rate (active time, excl. `gracefulStop`) |
| `maxDuration` | duration | `10m` | `per-vu-iterations`, `shared-iterations` |
| `startVUs` | int ≥0 | 0 | `ramping-vus` |
| `stages` | array of `{duration,target}` | required | `ramping-vus` (VUs), `ramping-arrival-rate` (rate) |
| `gracefulStop` | duration | `30s` | all; time for in-flight iterations at the end |
| `gracefulRampDown` | duration | `30s` | `ramping-vus` |
| `rate` | int ≥1 | required | `constant-arrival-rate` (iterations per `timeUnit`) |
| `startRate` | int ≥0 | 0 | `ramping-arrival-rate` |
| `timeUnit` | duration | `1s` | arrival-rate executors |
| `preAllocatedVUs` | int ≥1 | required | arrival-rate executors |
| `maxVUs` | int ≥1 | `preAllocatedVUs` | arrival-rate executors |

---

## 5. `ladder` — capacity scenarios

A `ladder` reruns the scenario's `script` at each `concurrency` value under
`constant-vus`, holding each for `dwell`, then (optionally) one `returnToBaseline`
step to check for drift. Between steps the framework evaluates the knee and can
stop once it is confirmed one step past (set `EARLY_STOP=0` to always run the full
ladder).

| Field | Type | Where | Meaning |
|---|---|---|---|
| `concurrency` | array of int ≥1 | scenario | The ladder steps, low to high. |
| `returnToBaseline` | int ≥1 | scenario | Rerun at this concurrency after the ladder (drift check). |
| `dwell` | duration | defaults or scenario | How long each step holds. |
| `gracefulStop` | duration | defaults or scenario | Time for in-flight runs at a step's end (≥ one run). |
| `abortFailureRate` | number 0–1 | defaults or scenario | Hard-stop a step if the run-failure rate exceeds this. |
| `signals` | object | defaults or scenario | Knee thresholds (below). |
| `observed` | object | defaults or scenario | Known deployment facts for the config ceiling. |

`signals` (the saturation thresholds the knee analysis uses):

| Field | Default | Meaning |
|---|---|---|
| `throughput_gain_floor_pct` | 10 | Below this throughput gain between steps = plateau (knee = previous step). |
| `p95_run_duration_rise_pct` | 50 | p95 run duration risen this much over baseline = knee. |
| `failure_rate_pct` | 2 | Failure rate above this = knee. |

`observed` (used only to label the knee relative to the configured ceiling):

| Field | Meaning |
|---|---|
| `tfe_capacity_concurrency` | `TFE_CAPACITY_CONCURRENCY` per terraform-enterprise pod. |
| `terraform_enterprise_replicas` | Replica count. Ceiling = the two multiplied. |

A knee below the ceiling points at infrastructure; at/above it points at the TFE
concurrency setting.

**Achieved concurrency (the observer).** While each step runs, a separate 1-VU
probe samples how many runs are actually executing and records it as that step's
`observed_concurrency` (mean / max / p95). This is the check that a step reached
the concurrency it targeted: a step driving for 8 whose peak observed is 4 was
never saturated, so its numbers describe a half-full system. The merged result
flags it (`result.achieved_note`) when the top step falls well short. The probe
counts cluster-wide via the site-admin runs API when `admin_token_env` is set and
reachable (self-managed TFE), otherwise it counts this framework's own runs by
workspace-name prefix — the only option on HCP. Control it with `OBSERVE`,
`OBSERVE_MODE`, and `OBSERVE_INTERVAL` (see `run.sh`). For the observer to see
steady state, `dwell` must be long enough for runs to reach the plan/apply phases
— the 30s in the example is a shape/smoke value, not a real capacity dwell.

> Note: `config/examples/nightly-checks.json` is an illustrative suite, not a
> runnable one — `config/examples/hcp-smoke.json` and `config/examples/ladder.json`
> are the runnable examples.

---

## 6. Scenario fields

Each item in `scenarios` is one independently executed run.

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Unique within the suite; used in logs, the result folder, and `__ENV.SCENARIO_NAME`. |
| `script` | yes, unless `defaults.script` | k6 entry point, relative to the suite file (built-ins resolve from the framework root too). |
| `enabled` | no (default `true`) | `false` skips the scenario but it is still validated. |
| `tags` | no | Labels for selecting a subset to run (`TAGS=…`). Unique strings. |
| `organization` | no | TFE organization override. |
| `project` | no | TFE project override. |
| `configuration` | no | Archive + run-variables override (merged per §3). |
| `workspace` | no | Cleanup policy override. |
| `k6` | no | Executor options. Mutually exclusive with `ladder`. |
| `ladder` | no | Capacity ladder. Mutually exclusive with `k6`. |
| `env` | no | Non-secret environment variables for the script (strings). |
| `params` | no | Script-specific JSON; the chosen script defines its meaning (an open bag — not schema-checked). |

`params` is where a script's own knobs live — e.g. `workspace-lifecycle.js` reads
`run_interval`, `expected_run_duration`, `auto_apply`; `organization-api.js` reads
`page_size`.

---

## 7. Example

`config/examples/nightly-checks.json` exercises the whole format:

- **smoke** — inherits everything from `defaults`, including the script and a
  single `per-vu-iterations` run. No overrides.
- **provider-check** — overrides organization, project, and archive; because it
  sets its own `url`, it supplies its own `sha256` and does not inherit the
  default digest. Keeps the default executor, raises `vus` to 4.
- **organization-api** — overrides the script and replaces `k6` with two
  concurrent named workloads (`listOrganizations`, `listProjects`); resource tags
  separate their samples.
- **capacity-ladder** — runs the default lifecycle script at 1, 2, 4, 8, then
  returns to 2; takes `dwell`, `gracefulStop`, `abortFailureRate`, `signals`, and
  `observed` from `defaults.ladder`.
- **soak** — `enabled:false` (validated, not run); a `constant-vus` hold. Note it
  switches executor, so the default `per-vu-iterations` `iterations`/`maxDuration`
  are dropped rather than inherited.

```bash
k6 run validate-suite.js -e SUITE_FILE=config/examples/nightly-checks.json -e TAGS=nightly
```
