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
| **1** | **Suite config foundation** — parse, validate, defaults-merge; offline, no TFE | **this drop** |
| 2 | One scenario against TFE (client, lifecycle, metrics, summary, minimal runner) | planned |
| 3 | Full suite orchestration (ordering, tags/enabled, archive fetch, multi-workload, rollup) | planned |
| 4 | Capacity ladder (step mode, knee early-stop + merge, return-to-baseline) | planned |
| 5 | Observability wiring (Grafana annotations + infra pull) | planned |

## Iteration 1 — what's here

The config backbone every later iteration builds on: a pure JS config layer and
two k6 entry points that need neither TFE nor a network.

```
validate-suite.js        k6: validate a suite + print its run plan
tests/config_test.js     k6: self-test for merge + validate
lib/config/
  load.js                parse, suite-id, scenario selection (enabled + tags)
  validate.js            whole-suite validation (format v1)
  merge.js               defaults -> effective scenario (the merge rules)
  executors.js           the k6 executor table (shared by merge + validate)
config/
  suite.schema.json      JSON Schema (editor hints)
  examples/nightly-checks.json
docs/CONFIG.md           the suite format, field by field
```

`lib/config/*` imports no k6 APIs, so it runs identically inside k6 now and inside
the suite orchestrator later.

### Use it

```bash
# validate a suite and see what would run (optionally filter by tag):
k6 run validate-suite.js -e SUITE_FILE=config/examples/nightly-checks.json
k6 run validate-suite.js -e SUITE_FILE=config/examples/nightly-checks.json -e TAGS=nightly

# run the config-layer self-tests (aborts non-zero on any failure):
k6 run tests/config_test.js
```

A valid suite prints its ordered run plan; an invalid one lists every problem and
exits non-zero, so it can gate CI. The format and all its rules are in
**[docs/CONFIG.md](docs/CONFIG.md)**.

## Not in this iteration

No TFE calls, no run execution, no orchestrator, no ladder, no results, no
Grafana — those arrive in iterations 2–5. This drop is only the validated,
mergeable configuration foundation.
