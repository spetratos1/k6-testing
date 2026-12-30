// run-lifecycle.js  (k6)
// Iteration 2.2 — drive exactly ONE TFE/HCP run lifecycle and report its outcome
// and per-phase durations. This is the mutating counterpart to tfe-ping.js: it
// creates a throwaway workspace, uploads a Terraform config, runs it (confirming
// the apply), reads the durations from the run's status-timestamps, and deletes
// the workspace.
//
//   export TFE_TOKEN=...                      # needs create/queue-plan/apply/delete rights
//   tar -czf /tmp/hello.tar.gz -C workload/hello .
//   k6 run run-lifecycle.js -e SUITE_FILE=config/examples/hcp-smoke.json -e TARBALL_PATH=/tmp/hello.tar.gz
//
// Env: SUITE_FILE, TARBALL_PATH (required), optional ORG, POLL (default 3s),
// DEADLINE (default 10m), KEEP (=1 leaves the workspace for inspection in the UI
// instead of deleting it). One VU, one iteration. No metrics or result files yet
// (that is iteration 2.3).

import exec from 'k6/execution';
import { parseSuite } from './lib/config/load.js';
import { validateSuite } from './lib/config/validate.js';
import { TFEClient } from './lib/tfe.js';
import { parseDurationSeconds } from './lib/util.js';
import { runLifecycle } from './lib/tfe/lifecycle.js';

const SUITE_FILE = __ENV.SUITE_FILE || 'config/examples/hcp-smoke.json';
const suite = parseSuite(open(SUITE_FILE));
const { errors } = validateSuite(suite);
const tarball = __ENV.TARBALL_PATH ? open(__ENV.TARBALL_PATH, 'b') : null;

export const options = {
  vus: 1,
  iterations: 1,
  insecureSkipTLSVerify: !!(suite.tfe && suite.tfe.tls_no_verify),
};

export default function () {
  if (errors.length) { for (const e of errors) console.log(`error: ${e}`); exec.test.abort(`suite ${SUITE_FILE} is invalid`); return; }
  if (!tarball) { exec.test.abort('set -e TARBALL_PATH=<path to a .tar.gz of your Terraform config>  (e.g. tar -czf /tmp/hello.tar.gz -C workload/hello .)'); return; }

  const org = __ENV.ORG || (suite.defaults && suite.defaults.organization);
  if (!org) { exec.test.abort('no organization — set defaults.organization in the suite or pass -e ORG=...'); return; }

  const client = new TFEClient({
    address: suite.tfe.address,
    tokenEnv: suite.tfe.token_env || 'TFE_TOKEN',
    adminTokenEnv: suite.tfe.run_token_env,
  });

  const keep = __ENV.KEEP === '1';
  const wsName = `k6tfe-${(suite.test && suite.test.id_prefix) || 'latest'}-${Date.now().toString(36)}-${Math.floor(Math.random() * 46656).toString(36)}`;
  console.log(`lifecycle: org=${org} workspace=${wsName}${keep ? '  (KEEP: workspace will be left in place)' : ''}`);

  const rec = runLifecycle({
    client, org, wsName,
    executionMode: 'remote', autoApply: false,
    tarball, runVars: [], cleanup: !keep,
    message: 'k6 iteration 2.2 lifecycle',
    pollIntervalSec: parseDurationSeconds(__ENV.POLL || '3s'),
    deadlineSec: parseDurationSeconds(__ENV.DEADLINE || '10m'),
  });

  console.log(`outcome: ${rec.outcome}  ok=${rec.ok}  run=${rec.run_id}  has_changes=${rec.has_changes}  deleted=${rec.deleted}`);
  if (keep) console.log(`KEEP: workspace "${rec.workspace}" (id ${rec.workspace_id}) left in ${org} — view its run in the UI, then delete it when done.`);
  if (rec.error) console.log(`error: ${rec.error}`);
  if (rec.durations) console.log(`durations (seconds): ${JSON.stringify(rec.durations)}`);
  // The raw status-timestamps from HCP — so we can confirm the real key names
  // (HashiCorp doesn't document them all) and tighten derivePhaseDurations.
  if (rec.timestamps) console.log(`status-timestamps (raw): ${JSON.stringify(rec.timestamps)}`);

  if (!rec.ok) exec.test.abort(`lifecycle did not succeed: ${rec.outcome}`);
}
