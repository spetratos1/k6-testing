// cleanup.js  (k6, run by run.sh)
// Workspace hygiene with TFE itself as the inventory — no checkpoint file.
//
//   MODE=guard    read-only: list this framework's workspaces (k6tfe-*) and
//                 abort if any belong to a DIFFERENT run, so a new run never
//                 collides with a crashed one's leftovers. ALLOW_FOREIGN=1 skips.
//   MODE=cleanup  delete this scenario's workspaces (k6tfe-<suite-id>-<scenario>-*),
//                 safe-delete with a force-delete fallback. Safe to re-run.
//
// Env: SUITE_FILE, SUITE_ID, SCENARIO, MODE, RESULT_DIR, [ALLOW_FOREIGN=1].

import exec from 'k6/execution';
import { parseSuite } from './lib/config/load.js';
import { mergeScenario } from './lib/config/merge.js';
import { TFEClient } from './lib/tfe.js';
import { WS_BASE_PREFIX, suitePrefix, workspacePrefix } from './lib/util.js';

const SUITE_FILE = __ENV.SUITE_FILE;
const SUITE_ID = __ENV.SUITE_ID;
const SCENARIO = __ENV.SCENARIO;
const MODE = __ENV.MODE || 'cleanup';
const RESULT_DIR = __ENV.RESULT_DIR;

const suite = parseSuite(open(SUITE_FILE));
const scn = (suite.scenarios || []).find((s) => s.name === SCENARIO);
const eff = scn ? mergeScenario(suite.defaults, scn) : null;
const ORG = eff && eff.organization;

const client = new TFEClient({
  address: suite.tfe && suite.tfe.address,
  tokenEnv: (suite.tfe && suite.tfe.token_env) || 'TFE_TOKEN',
  adminTokenEnv: suite.tfe && suite.tfe.run_token_env,
});

export const options = { vus: 1, iterations: 1, insecureSkipTLSVerify: !!(suite.tfe && suite.tfe.tls_no_verify) };

const report = { mode: MODE, scenario: SCENARIO, found: 0, deleted: 0, force_deleted: 0, foreign: [], ok: true };

export default function () {
  if (!ORG) { exec.test.abort(`cleanup: scenario "${SCENARIO}" has no organization`); return; }

  if (MODE === 'guard') {
    const ours = suitePrefix(SUITE_ID);
    const all = client.listWorkspaces(ORG, WS_BASE_PREFIX);
    report.found = all.length;
    report.foreign = all.map((w) => w.name).filter((n) => String(n).indexOf(ours) !== 0);
    report.ok = report.foreign.length === 0 || __ENV.ALLOW_FOREIGN === '1';
    if (!report.ok) exec.test.abort(`guard: ${report.foreign.length} workspace(s) from another run present (e.g. ${report.foreign.slice(0, 3).join(', ')}); set ALLOW_FOREIGN=1 to override`);
    return;
  }

  // teardown
  const mine = client.listWorkspaces(ORG, workspacePrefix(SUITE_ID, SCENARIO));
  report.found = mine.length;
  for (const w of mine) {
    const d = client.deleteWorkspace(w.id);
    if (d.status >= 200 && d.status < 300) { report.deleted += 1; continue; }
    const f = client.forceDeleteWorkspace(w.id);
    if (f.status >= 200 && f.status < 300) report.force_deleted += 1;
    else report.ok = false;
  }
}

export function handleSummary() {
  const out = {};
  if (RESULT_DIR) out[`${RESULT_DIR}/${MODE}.json`] = JSON.stringify(report, null, 2);
  out.stdout = MODE === 'guard'
    ? `guard: ${report.found} k6tfe-* workspace(s), ${report.foreign.length} from another run, ok=${report.ok}\n`
    : `cleanup: deleted ${report.deleted}, force-deleted ${report.force_deleted} of ${report.found}\n`;
  return out;
}
