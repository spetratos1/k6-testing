// cleanup.js
// Workspace hygiene for the suite, keyed off TFE itself (no checkpoint file).
//   MODE=guard    READ-ONLY. Lists this harness's workspaces (prefix "k6tfe-")
//                 and fails if any belong to a DIFFERENT suite run, so a new run
//                 never collides with leftovers from an old, crashed one.
//   MODE=cleanup  Teardown for ONE scenario: find its workspaces, cancel any
//                 non-final runs, delete. Safe to re-run.
//
// Env: EFFECTIVE, SUITE_ID, SCENARIO_NAME, MODE, RESULT_DIR, [ALLOW_FOREIGN=1].

import exec from 'k6/execution';
import { TFEClient } from './lib/tfe.js';
import { QUEUED_STATES, EXECUTING_STATES, NEEDS_ACTION_STATES } from './lib/util.js';
import { WS_BASE, wsScenarioPrefix, wsSuitePrefix } from './lib/constants.js';

const EFF = JSON.parse(open(__ENV.EFFECTIVE || './effective.json'));
const SCN = EFF.scenario;
const SUITE_ID = __ENV.SUITE_ID || EFF.suite_id;
const NAME = __ENV.SCENARIO_NAME || SCN.name;
const MODE = __ENV.MODE || 'cleanup';
const RESULT_DIR = __ENV.RESULT_DIR || `results/${SUITE_ID}/${NAME}`;
const ORG = SCN.organization;

const SUITE_PREFIX = wsSuitePrefix(SUITE_ID);
const SCN_PREFIX = wsScenarioPrefix(SUITE_ID, NAME);
const NONFINAL = [...QUEUED_STATES, ...EXECUTING_STATES, ...NEEDS_ACTION_STATES, 'confirmed'];

const client = new TFEClient({ address: EFF.tfe.address, tokenEnv: EFF.tfe.token_env });

export const options = { vus: 1, iterations: 1 };
let report = { mode: MODE, scenario: NAME, prefix: SCN_PREFIX, found: 0, deleted: 0, canceled: 0, orphans: 0, foreign: [], ok: true };

function guard() {
  const wss = client.listWorkspacesByPrefix(ORG, WS_BASE);
  report.found = wss.length;
  report.foreign = wss.map((w) => w.attributes.name).filter((nm) => !String(nm).startsWith(SUITE_PREFIX));
  report.ok = report.foreign.length === 0 || __ENV.ALLOW_FOREIGN === '1';
  console.log(JSON.stringify(Object.assign({ ev: 'guard' }, report)));
  if (!report.ok) exec.test.abort(`foreign leftovers from another run: ${report.foreign.slice(0, 5).join(', ')} (ALLOW_FOREIGN=1 to override)`);
}

function teardown() {
  const wss = client.listWorkspacesByPrefix(ORG, SCN_PREFIX);
  report.found = wss.length;
  for (const w of wss) {
    try {
      for (const r of client.listWorkspaceRunsByStatus(w.id, NONFINAL)) if (client.cancelRun(r.id)) report.canceled += 1;
      if (client.deleteWorkspace(w.id)) report.deleted += 1; else report.orphans += 1;
    } catch (e) {
      report.orphans += 1;
      console.log(JSON.stringify({ ev: 'cleanup_error', ws: w.id, err: String(e) }));
    }
  }
  report.ok = report.orphans === 0;
  console.log(JSON.stringify(Object.assign({ ev: 'cleanup' }, report)));
}

export default function () { if (MODE === 'guard') guard(); else teardown(); }

export function handleSummary() {
  const out = {};
  out[`${RESULT_DIR}/${MODE === 'guard' ? 'guard' : 'cleanup'}.json`] = JSON.stringify(report, null, 2);
  out.stdout = MODE === 'guard'
    ? `guard: found=${report.found} foreign=${report.foreign.length} ok=${report.ok}\n`
    : `cleanup ${NAME}: found=${report.found} deleted=${report.deleted} canceled=${report.canceled} orphans=${report.orphans}\n`;
  return out;
}
