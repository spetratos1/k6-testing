// lib/constants.js
// Framework-internal defaults that the suite format deliberately does NOT expose
// (see docs/CONFIG.md "what is not configurable"). Scripts may let a scenario's
// `params` override the operational ones; the workspace naming is fixed so the
// cleanup guard can always recognize this harness's workspaces.

import { renderName } from './util.js';

// Workspace naming. Fixed prefix "k6tfe-" marks every workspace this framework
// creates; <suite_id>-<scenario> scopes one scenario's run so cleanup can target
// exactly its workspaces and the startup guard can spot foreign leftovers.
export const WS_TEMPLATE = 'k6tfe-{suite}-{scenario}-v{vu}-i{seq}';
export const WS_BASE = 'k6tfe-';

export function wsName(suiteId, scenario, vu, seq) {
  return renderName(WS_TEMPLATE, { suite: suiteId, scenario, vu, seq });
}
// Prefix for ONE scenario's workspaces (cleanup target).
export function wsScenarioPrefix(suiteId, scenario) {
  const i = WS_TEMPLATE.indexOf('{vu}');
  return renderName(WS_TEMPLATE.slice(0, i), { suite: suiteId, scenario });
}
// Prefix for ALL workspaces of one suite run (startup guard's "ours").
export function wsSuitePrefix(suiteId) {
  return renderName('k6tfe-{suite}-', { suite: suiteId });
}

// Operational defaults for the run lifecycle; a scenario may override via params.
export const RUN_DEFAULTS = {
  execution_mode: 'remote',
  auto_apply: true,
  run_interval: '5s',        // poll cadence for a run's status
  run_deadline_factor: 3,    // timeout = factor x expected_run_duration
  expected_run_duration: '5m',
};

// Pull operational knobs from a scenario's params, falling back to the defaults.
export function runParams(params) {
  const p = params || {};
  return {
    executionMode: p.execution_mode || RUN_DEFAULTS.execution_mode,
    autoApply: p.auto_apply !== false,
    runInterval: p.run_interval || RUN_DEFAULTS.run_interval,
    deadlineFactor: Number(p.run_deadline_factor || RUN_DEFAULTS.run_deadline_factor),
    expectedRun: p.expected_run_duration || RUN_DEFAULTS.expected_run_duration,
  };
}
