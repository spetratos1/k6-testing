// scripts/workspace-lifecycle.js
// The workspace-lifecycle workload: each iteration runs ONE full TFE run
// lifecycle (workspace -> configuration -> run -> poll -> delete). The same
// script serves two roles, decided by env:
//   - executor-driven scenario: options come from the scenario's `k6` block.
//   - one ladder step (LADDER_STEP set): constant-vus pins concurrency to the
//     step, and a 1-VU observer samples cluster-wide depth. The ladder reruns
//     this script once per concurrency value (format: "the same script at
//     increasing concurrency").
//
// Env (run.sh): EFFECTIVE, SCENARIO_NAME, RESULT_DIR, TARBALL_PATH,
//   [LADDER_STEP], [STEP_LABEL].

import { sleep } from 'k6';
import exec from 'k6/execution';
import { TFEClient } from '../lib/tfe.js';
import * as M from '../lib/metrics.js';
import { parseDurationSeconds, QUEUED_STATES, EXECUTING_STATES } from '../lib/util.js';
import { wsName, runParams } from '../lib/constants.js';
import { runLifecycle } from '../lib/tfe/lifecycle.js';
import { buildOptions } from '../lib/config/options.js';
import { summarizeLifecycle, runCsvRow } from '../lib/k6/summary.js';

const EFF = JSON.parse(open(__ENV.EFFECTIVE || './effective.json'));
const SCN = EFF.scenario;
const SUITE_ID = EFF.suite_id;
const NAME = __ENV.SCENARIO_NAME || SCN.name;
const RESULT_DIR = __ENV.RESULT_DIR || `results/${SUITE_ID}/${NAME}`;
const TARBALL = __ENV.TARBALL_PATH ? open(__ENV.TARBALL_PATH, 'b') : null;

const LADDER_STEP = __ENV.LADDER_STEP != null && __ENV.LADDER_STEP !== '' ? Number(__ENV.LADDER_STEP) : null;
const LADDER = LADDER_STEP != null;
const LABEL = __ENV.STEP_LABEL || (LADDER ? String(LADDER_STEP) : NAME);
const HAS_OBSERVER = LADDER && !!EFF.tfe.run_token_env; // needs an admin token to read cluster depth

const P = runParams(SCN.params);
const ORG = SCN.organization;
const CLEANUP = !(SCN.workspace && SCN.workspace.cleanup === false);
const RUN_VARS = Object.entries((SCN.configuration && SCN.configuration.run_variables) || {})
  .map(([key, value]) => ({ key, value: String(value) }));
const EXPECTED_RUN_S = parseDurationSeconds(P.expectedRun);
const RUN_INTERVAL_S = parseDurationSeconds(P.runInterval);
const OBS_INTERVAL_S = parseDurationSeconds((SCN.params && SCN.params.observer_interval) || '5s');

const client = new TFEClient({
  address: EFF.tfe.address,
  tokenEnv: EFF.tfe.token_env,
  adminTokenEnv: EFF.tfe.run_token_env,
});
const seqByVu = {};

export const options = buildOptions(EFF.scenario, {
  scenarioName: NAME,
  tlsNoVerify: EFF.tfe.tls_no_verify === true,
  ladderStep: LADDER_STEP,
  ladderLabel: LABEL,
  observe: HAS_OBSERVER,
});

// One run lifecycle per iteration (the `default` export, driven by any executor
// or by the ladder's constant-vus step).
export default function () {
  if (!TARBALL) throw new Error(`scenario "${NAME}" has no configuration archive (set configuration.url or .file)`);
  const vu = exec.vu.idInTest;
  seqByVu[vu] = (seqByVu[vu] || 0) + 1;
  const seq = seqByVu[vu];
  const name = wsName(SUITE_ID, LADDER ? `${NAME}-${LABEL}` : NAME, vu, seq);
  const tags = LADDER ? { step: LABEL } : {};

  M.runsCreated.add(1, tags);
  const rec = runLifecycle({
    client, org: ORG, wsName: name,
    executionMode: P.executionMode, autoApply: P.autoApply,
    tarball: TARBALL, runVars: RUN_VARS, cleanup: CLEANUP,
    message: `k6 ${SUITE_ID}/${NAME}${LADDER ? ` step=${LABEL}` : ''}`,
    runIntervalSec: RUN_INTERVAL_S, deadlineFactor: P.deadlineFactor, expectedRunSec: EXPECTED_RUN_S,
  });

  const d = rec.durations || {};
  if (d.plan_queue != null) M.planQueue.add(d.plan_queue, tags);
  if (d.plan != null) M.planDur.add(d.plan, tags);
  if (d.apply_queue != null) M.applyQueue.add(d.apply_queue, tags);
  if (d.apply != null) M.applyDur.add(d.apply, tags);
  if (d.run != null) M.runDur.add(d.run, tags);
  M.runFailedRate.add(!rec.ok, tags);
  if (rec.ok) M.runsCompleted.add(1, tags);
  else { M.runsFailed.add(1, Object.assign({ reason: rec.outcome }, tags)); if (rec.error) console.log(`TFEERR,${rec.run_id || name},${String(rec.error).replace(/[\r\n]+/g, ' ').slice(0, 300)}`); }

  // "TFERUN," marker lets run.sh extract per-run rows from the k6 log into runs.csv.
  console.log('TFERUN,' + runCsvRow(rec, { label: LABEL, vu, seq }));
}

// Ladder observer: cluster-wide queue/executing depth (needs run_token_env).
export function observe() {
  const q = client.adminCountRunsByStatus(QUEUED_STATES);
  const x = client.adminCountRunsByStatus(EXECUTING_STATES);
  if (q >= 0) M.queueDepth.add(q, { step: LABEL });
  if (x >= 0) M.execDepth.add(x, { step: LABEL });
  sleep(OBS_INTERVAL_S);
}

export function handleSummary(data) {
  const out = {};
  if (LADDER) {
    const s = summarizeLifecycle(data, { label: LABEL, kind: 'ladder_step', concurrency: LADDER_STEP, windowSec: parseDurationSeconds((SCN.ladder && SCN.ladder.dwell) || '15m') });
    out[`${RESULT_DIR}/step-${LABEL}.json`] = JSON.stringify(s, null, 2);
    out.stdout = `step ${LABEL} (c=${LADDER_STEP}): created=${s.runs.created} completed=${s.runs.completed} failed=${s.runs.failed}\n`;
  } else {
    const windowSec = data.state && data.state.testRunDurationMs ? data.state.testRunDurationMs / 1000 : null;
    const s = summarizeLifecycle(data, { label: NAME, kind: 'scenario', windowSec });
    out[`${RESULT_DIR}/summary.json`] = JSON.stringify(Object.assign({ scenario: NAME }, s), null, 2);
    out.stdout = `scenario ${NAME}: created=${s.runs.created} completed=${s.runs.completed} failed=${s.runs.failed}\n`;
  }
  return out;
}
