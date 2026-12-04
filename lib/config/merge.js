// lib/config/merge.js
// Fold `defaults` into one scenario and return its effective configuration.
// Pure (no k6 imports) so both k6 (resolve.js) and Node (the validator CLI and
// the unit tests) run the exact same merge. The rules are the suite format's
// Section 4.3 / 4.4; the tests in test/merge.test.mjs pin each one.
//
//   organization, project, script   scalars  — entry replaces default when set
//   configuration, workspace        objects  — field-by-field; configuration's
//                                               url|file(+sha256) source is one unit
//   k6                              object   — inherited UNCONDITIONALLY; single
//                                               forms merge field-by-field, any
//                                               multi-workload side replaces whole
//   ladder                          object   — inherited CONDITIONALLY: only when
//                                               the scenario itself declares ladder;
//                                               concurrency/returnToBaseline are the
//                                               entry's, never from defaults
//   name, enabled, tags, env, params         — scenario-only; never inherited

import { applicableFields, EXEC_ONLY_FIELDS } from './executors.js';

function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function has(o, k) { return o && Object.prototype.hasOwnProperty.call(o, k); }

// Shallow field-by-field merge; entry wins. A field on only one side is kept.
function mergeFields(base, over) {
  return Object.assign({}, base || {}, over || {});
}

// configuration: run_variables and terraform_version merge independently of the
// archive source. The source is the pair (url|file, sha256): if the entry names
// a url or file, the entry's source replaces the default's entirely — so a
// default sha256 is NOT inherited onto a different archive.
export function mergeConfiguration(base, over) {
  if (!base && !over) return undefined;
  const b = base || {};
  const o = over || {};
  const out = {};

  const entryNamesSource = has(o, 'url') || has(o, 'file');
  const src = entryNamesSource ? o : b;
  if (has(src, 'url')) out.url = src.url;
  if (has(src, 'file')) out.file = src.file;
  if (has(src, 'sha256')) out.sha256 = src.sha256; // optional; tied to the source

  // Independent of the source.
  if (has(o, 'terraform_version')) out.terraform_version = o.terraform_version;
  else if (has(b, 'terraform_version')) out.terraform_version = b.terraform_version;

  if (has(b, 'run_variables') || has(o, 'run_variables')) {
    out.run_variables = mergeFields(b.run_variables, o.run_variables);
  }
  return out;
}

// k6: a block is "multi-workload" when it carries a `scenarios` map. If either
// side is multi-workload the entry's k6 replaces the default's as a unit (it must
// then stand on its own). Two single-workload sides merge field-by-field.
export function mergeK6(base, over) {
  if (!over) return base ? Object.assign({}, base) : undefined; // inherit default fully
  if (!base) return Object.assign({}, over);
  const multi = has(base, 'scenarios') || has(over, 'scenarios');
  if (multi) return Object.assign({}, over); // replace as a unit

  const merged = mergeFields(base, over);    // both single form
  // If the entry changed the executor, drop INHERITED (default-only) scheduling
  // fields that don't apply to the new executor — e.g. a default per-vu-iterations
  // `iterations` must not leak onto an entry that switched to constant-vus.
  // Fields the ENTRY set are kept so the validator can still flag real mistakes.
  const executor = over.executor || base.executor;
  if (executor) {
    const ok = applicableFields(executor);
    for (const k of Object.keys(base)) {
      if (!has(over, k) && EXEC_ONLY_FIELDS.includes(k) && !ok.has(k)) delete merged[k];
    }
  }
  return merged;
}

// ladder: only reached when the scenario declares its own ladder. defaults.ladder
// contributes shared settings (dwell/gracefulStop/abortFailureRate/signals/
// observed); the entry contributes concurrency/returnToBaseline and any override.
export function mergeLadder(base, over) {
  return mergeFields(base, over);
}

// Produce the effective scenario. `defaults` may be undefined.
export function mergeScenario(defaults, scenario) {
  const d = defaults || {};
  const s = scenario || {};
  const eff = {};

  // Identity / selection — scenario-only.
  if (has(s, 'name')) eff.name = s.name;
  if (has(s, 'enabled')) eff.enabled = s.enabled;
  if (has(s, 'tags')) eff.tags = s.tags.slice();

  // Scalars.
  eff.organization = has(s, 'organization') ? s.organization : d.organization;
  eff.project = has(s, 'project') ? s.project : d.project;
  eff.script = has(s, 'script') ? s.script : d.script;

  // Objects.
  const configuration = mergeConfiguration(d.configuration, s.configuration);
  if (configuration !== undefined) eff.configuration = configuration;

  if (has(d, 'workspace') || has(s, 'workspace')) {
    eff.workspace = mergeFields(d.workspace, s.workspace);
  }

  // Execution: a scenario is ladder-driven iff it declares its own ladder.
  // Ladder-driven scenarios do not materialize a k6 executor block (the ladder
  // runner drives concurrency with constant-vus); defaults.k6 is simply not used.
  const ladderDriven = has(s, 'ladder');
  if (ladderDriven) {
    eff.ladder = mergeLadder(d.ladder, s.ladder);
  } else {
    const k6 = mergeK6(d.k6, s.k6);
    if (k6 !== undefined) eff.k6 = k6;
  }

  // Script inputs — scenario-only.
  if (has(s, 'env')) eff.env = mergeFields(null, s.env);
  if (has(s, 'params')) eff.params = s.params;

  // Drop undefined scalars so the effective object stays clean.
  for (const k of ['organization', 'project', 'script']) {
    if (eff[k] === undefined) delete eff[k];
  }
  return eff;
}

// Clean removable undefineds; exported for reuse/testing.
export function isPlainObject(v) { return isObj(v); }
