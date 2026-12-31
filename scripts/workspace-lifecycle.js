// scripts/workspace-lifecycle.js  (k6)
// The workspace-lifecycle workload as a config-defined scenario. It reads a named
// scenario from a suite file, merges defaults, builds its k6 options from the
// scenario's `k6` block, runs one full run lifecycle per iteration while
// recording k6 metrics, and writes summary.json from the aggregates.
//
//   export TFE_TOKEN=...        # create/queue-plan/apply/delete rights
//   tar -czf /tmp/hello.tar.gz -C workload/hello .
//   k6 run scripts/workspace-lifecycle.js \
//     -e SUITE_FILE="$PWD/config/examples/hcp-smoke.json" \
//     -e SCENARIO_NAME=lifecycle \
//     -e TARBALL_PATH=/tmp/hello.tar.gz
//
// Env: SUITE_FILE, SCENARIO_NAME (defaults to the first scenario), TARBALL_PATH
// (required), RESULT_DIR, POLL (3s), DEADLINE (10m), KEEP (=1 leaves workspaces).
// Give SUITE_FILE/TARBALL_PATH as absolute paths. Single-workload scenarios only.

import exec from 'k6/execution';
import { parseSuite } from '../lib/config/load.js';
import { validateSuite } from '../lib/config/validate.js';
import { mergeScenario } from '../lib/config/merge.js';
import { TFEClient } from '../lib/tfe.js';
import * as M from '../lib/metrics.js';
import { parseDurationSeconds, workspaceName } from '../lib/util.js';
import { runLifecycle } from '../lib/tfe/lifecycle.js';
import { buildOptions } from '../lib/config/options.js';
import { summarizeLifecycle, runCsvRow } from '../lib/k6/summary.js';

const SUITE_FILE = __ENV.SUITE_FILE || 'config/examples/hcp-smoke.json';
const suite = parseSuite(open(SUITE_FILE));
const validation = validateSuite(suite);

const scenarios = suite.scenarios || [];
const rawScenario = (__ENV.SCENARIO_NAME ? scenarios.find((s) => s.name === __ENV.SCENARIO_NAME) : scenarios[0]) || null;
const EFF = rawScenario ? mergeScenario(suite.defaults, rawScenario) : null;
const NAME = EFF ? EFF.name : (__ENV.SCENARIO_NAME || 'scenario');
// k6 does not create parent directories for handleSummary outputs and can't
// mkdir, so the default is a flat file in the current directory (always exists).
// Pass RESULT_DIR to write into a directory the caller has already created.
const SUMMARY_PATH = __ENV.RESULT_DIR ? `${__ENV.RESULT_DIR}/summary.json` : `${NAME}-summary.json`;
const EFFECTIVE_PATH = __ENV.RESULT_DIR ? `${__ENV.RESULT_DIR}/effective.json` : `${NAME}-effective.json`;
// Ladder mode: when run.sh drives a ladder, it invokes this script once per
// concurrency step with LADDER_STEP set. The step writes its own step-<label>.json.
const LADDER_STEP = (__ENV.LADDER_STEP != null && __ENV.LADDER_STEP !== '') ? Number(__ENV.LADDER_STEP) : null;
const IS_LADDER = LADDER_STEP != null;
const STEP_LABEL = __ENV.STEP_LABEL || (IS_LADDER ? String(LADDER_STEP) : NAME);
const STEP_PATH = __ENV.RESULT_DIR ? `${__ENV.RESULT_DIR}/step-${STEP_LABEL}.json` : `${NAME}-step-${STEP_LABEL}.json`;
// Run id supplied by the orchestrator; for a standalone run it falls back to the
// suite's id_prefix so workspaces are still recognizably this framework's.
const SUITE_ID = __ENV.SUITE_ID || (suite.test && suite.test.id_prefix) || 'latest';

const tarball = __ENV.TARBALL_PATH ? open(__ENV.TARBALL_PATH, 'b') : null;
const KEEP = __ENV.KEEP === '1';
const POLL_S = parseDurationSeconds(__ENV.POLL || '3s');
const DEADLINE_S = parseDurationSeconds(__ENV.DEADLINE || '10m');

const client = new TFEClient({
  address: suite.tfe && suite.tfe.address,
  tokenEnv: (suite.tfe && suite.tfe.token_env) || 'TFE_TOKEN',
  adminTokenEnv: suite.tfe && suite.tfe.run_token_env,
});
const runVars = Object.entries((EFF && EFF.configuration && EFF.configuration.run_variables) || {})
  .map(([key, value]) => ({ key, value: String(value) }));
const TF_VERSION = EFF && EFF.configuration && EFF.configuration.terraform_version;
const seqByVu = {};

export const options = EFF
  ? buildOptions(EFF, {
    scenarioName: NAME,
    tlsNoVerify: !!(suite.tfe && suite.tfe.tls_no_verify),
    ladderStep: LADDER_STEP,
    ladderLabel: STEP_LABEL,
  })
  : { vus: 1, iterations: 1 };

export default function () {
  if (validation.errors.length) { for (const e of validation.errors) console.log(`error: ${e}`); exec.test.abort(`suite ${SUITE_FILE} is invalid`); return; }
  if (!EFF) { exec.test.abort(`scenario "${__ENV.SCENARIO_NAME}" not found in ${SUITE_FILE}`); return; }
  if (!tarball) { exec.test.abort('set -e TARBALL_PATH=<absolute path to a .tar.gz> (tar -czf /tmp/hello.tar.gz -C workload/hello .)'); return; }
  const org = EFF.organization;
  if (!org) { exec.test.abort(`scenario "${NAME}" has no organization (set defaults.organization)`); return; }

  const vu = exec.vu.idInTest;
  seqByVu[vu] = (seqByVu[vu] || 0) + 1;
  const seq = seqByVu[vu];
  const rand = Math.floor(Math.random() * 46656).toString(36);
  // In ladder mode each step is a separate k6 run, so include the step label in
  // the name to keep it unique across steps (the scenario prefix is unchanged, so
  // teardown still matches every step's workspaces).
  const wsName = workspaceName(SUITE_ID, NAME, vu, seq, IS_LADDER ? `${STEP_LABEL}-${rand}` : rand);

  M.runsCreated.add(1);
  const rec = runLifecycle({
    client, org, wsName,
    executionMode: 'remote', autoApply: false, terraformVersion: TF_VERSION,
    tarball, runVars, cleanup: !KEEP,
    message: `k6 ${NAME}`,
    pollIntervalSec: POLL_S, deadlineSec: DEADLINE_S,
  });

  const d = rec.durations || {};
  if (d.plan_queue_sec != null) M.planQueue.add(d.plan_queue_sec);
  if (d.plan_sec != null) M.planDur.add(d.plan_sec);
  if (d.apply_queue_sec != null) M.applyQueue.add(d.apply_queue_sec);
  if (d.apply_sec != null) M.applyDur.add(d.apply_sec);
  if (d.total_sec != null) M.runDur.add(d.total_sec);
  M.runFailedRate.add(!rec.ok);
  if (rec.ok) M.runsCompleted.add(1);
  else {
    M.runsFailed.add(1, { reason: rec.outcome });
    if (rec.error) console.log(`TFEERR,${rec.run_id || wsName},${String(rec.error).replace(/[\r\n]+/g, ' ').slice(0, 300)}`);
  }
  // Marker line; the per-run CSV is assembled from these by the orchestrator.
  console.log('TFERUN,' + runCsvRow(rec, { scenario: NAME, vu, seq }));
}

export function handleSummary(data) {
  const tfe = { address: suite.tfe && suite.tfe.address, organization: EFF && EFF.organization };
  const out = {};

  if (IS_LADDER) {
    const dwellSec = EFF && EFF.ladder ? parseDurationSeconds(EFF.ladder.dwell || '2m') : null;
    const s = summarizeLifecycle(data, { label: NAME, kind: 'ladder_step', windowSec: dwellSec, tfe });
    s.step = STEP_LABEL;
    s.stage_concurrency = LADDER_STEP;
    out[STEP_PATH] = JSON.stringify(s, null, 2);
    out.stdout = `step ${STEP_LABEL} (c=${LADDER_STEP}): created=${s.runs.created} completed=${s.runs.completed} failed=${s.runs.failed} -> ${STEP_PATH}\n`;
    return out;
  }

  const windowSec = data.state && data.state.testRunDurationMs ? data.state.testRunDurationMs / 1000 : null;
  const summary = summarizeLifecycle(data, { label: NAME, kind: 'scenario', windowSec, tfe });
  out[SUMMARY_PATH] = JSON.stringify(summary, null, 2);
  if (EFF) out[EFFECTIVE_PATH] = JSON.stringify(EFF, null, 2);
  out.stdout = `scenario ${NAME}: created=${summary.runs.created} completed=${summary.runs.completed} failed=${summary.runs.failed} -> ${SUMMARY_PATH}\n`;
  return out;
}
