# k6 TFE testing framework

## Scope

This repository is currently an iteration-1 config foundation. The only runtime dependency is the k6 binary; validation and self-tests use k6 and require no Node.js package installation. TFE execution, suite orchestration, ladders, and observability are planned but are not implemented in the current tree.

## Commands

- Validate the example suite:
  `k6 run validate-suite.js -e SUITE_FILE=config/examples/nightly-checks.json`
- Validate/filter a suite by tag:
  `k6 run validate-suite.js -e SUITE_FILE=config/examples/nightly-checks.json -e TAGS=nightly`
- Run the complete config self-test:
  `k6 run tests/config_test.js`
- Run a single config test: there is no test runner or case selector. Add or isolate a `check(...)`/`eqJSON(...)` case in `tests/config_test.js`, then run that file.

The standalone validator parses JSON, validates format version 1, merges defaults, and prints the effective run plan. Validation failures call `exec.test.abort`, so they produce a non-zero k6 exit suitable for CI.

## Architecture

- `validate-suite.js` is the k6 entry point for offline suite validation and run-plan output.
- `lib/config/load.js` provides strict JSON parsing, UTC suite-ID construction, and enabled/tag scenario selection. It performs no file I/O.
- `lib/config/merge.js` computes effective scenarios from defaults. It is the source of the merge semantics used by validation and the planned orchestrator.
- `lib/config/validate.js` is the two-pass, k6-compatible validator. It first checks raw structure and then merges defaults and checks effective k6/ladder requirements.
- `lib/config/executors.js` is the shared table of k6 executors, common fields, requirements, and executor-only fields.
- `config/suite.schema.json` supplies editor hints only. `lib/config/validate.js` is authoritative because it also enforces post-merge and executor applicability rules.
- `docs/CONFIG.md` documents the suite format and merge rules; `config/examples/nightly-checks.json` exercises all supported forms.

`lib/config/*` must remain importable without k6 APIs: k6 entry points and future Node tooling consume the same modules and must pass text or objects in rather than performing runtime-specific file I/O inside the library.

## Code and config conventions

- ES modules are used throughout (`import`/`export`). k6 modules such as `k6/execution` are confined to entry-point/test code, not `lib/config/*`.
- Suite format is version 1. Reject unknown fields and keep `validateSuite()`'s `KEYS` lists, JSON Schema, and implementation in agreement.
- Use `open(...)` only in k6 entry points or scripts. Pure config helpers must accept strings/objects and remain offline and network-free.
- Suite-relative script and archive paths are resolved from the suite-file directory; framework-built-in scripts resolve from the framework root.
- `params` is an intentionally open JSON object for script-specific settings; do not add a suite-wide schema for it.
- Preserve the merge boundary rules:
  - Scalars (`organization`, `project`, `script`) use scenario-over-default.
  - `configuration`, `workspace`, and single-form `k6` merge field-by-field.
  - Configuration archive source (`url` or `file`) replaces as a unit, including `sha256`; `terraform_version` and `run_variables` merge independently.
  - Multi-workload `k6.scenarios` replaces a default k6 block as a unit.
  - Ladder settings merge only for scenarios that declare their own `ladder`; ladder scenarios omit `k6` and run with constant-vus semantics.
  - When an entry changes k6 executor, prune inherited executor-only fields that do not apply, but retain entry-set fields so validation can report real mistakes.
- A scenario with `enabled:false` is still structurally and effectively validated even though selection skips it.
- Scenario names must be unique. Tags are an array of unique strings and drive `TAGS=...` filtering (comma or whitespace separated).
- K6 executor-specific fields must match `EXECUTORS`: unknown executors, missing required fields, and fields invalid for the effective executor are errors.
- Keep `config/suite.schema.json` as editor hints, not a substitute for runtime validation.

## Tests and validation

Tests are k6 self-checks, not Node unit tests. `tests/config_test.js` executes merge and validation cases through `check()`/`eqJSON()`, logs failures, and aborts when the failure count is non-zero.
When changing merge or validation behavior, add a pinned case to `tests/config_test.js` and update `docs/CONFIG.md` and the schema if the suite format or public fields change.
