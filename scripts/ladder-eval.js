// scripts/ladder-eval.js
// The ladder's analysis, in one place so the early-stop decision and the final
// report can never disagree (reuses lib/knee.js). Two modes:
//   MODE=eval  -> after a step: write decision.env (KNEE_REACHED/CONFIRMED/...)
//   MODE=merge -> after the ladder: fold step-*.json into summary.json
//
// Env: EFFECTIVE, RESULT_DIR, STEP_LABELS (space-separated numeric steps done),
//      MODE, [WARMUP_STAGE=1], [EARLY_STOP=1].

import { scoreStages, detectKnee, p95Run } from '../lib/knee.js';

const EFF = JSON.parse(open(__ENV.EFFECTIVE || './effective.json'));
const SCN = EFF.scenario;
const LADDER = SCN.ladder || {};
const NAME = SCN.name;
const RESULT_DIR = __ENV.RESULT_DIR || `results/${EFF.suite_id}/${NAME}`;
const MODE = __ENV.MODE || 'merge';
const WARMUP = __ENV.WARMUP_STAGE === '1';
const EARLY_STOP = __ENV.EARLY_STOP === '1';
const LABELS = String(__ENV.STEP_LABELS || '').trim().split(/\s+/).filter(Boolean);

const CEIL = (Number((LADDER.observed || {}).tfe_capacity_concurrency) || 0)
  * (Number((LADDER.observed || {}).terraform_enterprise_replicas) || 0);
const SIGNALS = LADDER.signals || {};

function loadStep(label) {
  try { return JSON.parse(open(`${RESULT_DIR}/step-${label}.json`)); } catch (_) { return null; }
}

const steps = LABELS.map(loadStep).filter(Boolean);
let baselineReturn = loadStep('baseline-return');

export const options = { vus: 1, iterations: 1 };
export default function () {}

export function handleSummary() {
  const scored = scoreStages(steps, { ceiling: CEIL, warmup: WARMUP });
  const { knee, signal, safe } = detectKnee(scored, SIGNALS);
  const latest = steps.length ? Math.max(...steps.map((s) => s.stage_concurrency)) : null;
  const out = {};

  if (MODE === 'eval') {
    const reached = knee != null ? 1 : 0;
    const confirmed = (knee != null && latest != null && knee < latest) ? 1 : 0;
    out[`${RESULT_DIR}/decision.env`] = [
      `KNEE_REACHED=${reached}`,
      `KNEE_CONFIRMED=${confirmed}`,
      `KNEE_SIGNAL="${signal || ''}"`,
      `KNEE_CONCURRENCY="${knee != null ? knee : ''}"`,
      '',
    ].join('\n');
    out.stdout = `eval ${NAME} [${LABELS.join(' ')}]: knee=${knee} signal=${signal} confirmed=${confirmed}\n`;
    return out;
  }

  // merge
  let drift = null;
  if (baselineReturn) {
    const match = scored.find((s) => s.stage_concurrency === baselineReturn.stage_concurrency);
    const a = match ? p95Run(match) : null;
    const b = p95Run(baselineReturn);
    drift = { concurrency: baselineReturn.stage_concurrency, initial_p95: a, return_p95: b,
      pct_change: (a && b) ? Number(((b - a) / a * 100).toFixed(1)) : null };
  }
  let note = '';
  if (knee && CEIL) {
    note = knee >= CEIL
      ? `Knee at/above config ceiling (${CEIL}): configuration-limited — raise TFE_CAPACITY_CONCURRENCY or replicas and re-test.`
      : `Knee below config ceiling (${CEIL}): infrastructure-limited — correlate the stage window with Grafana to find the resource.`;
  }
  const summary = {
    scenario: NAME,
    schema_version: '1',
    kind: 'ladder',
    status: EARLY_STOP ? 'stopped_knee' : (steps.length === LABELS.length ? 'completed' : 'partial'),
    generated_at: new Date().toISOString(),
    tfe: { address: EFF.tfe.address, organization: SCN.organization },
    ladder: { concurrency: LADDER.concurrency, returnToBaseline: LADDER.returnToBaseline, dwell: LADDER.dwell },
    observed: Object.assign({}, LADDER.observed, { config_ceiling: CEIL }),
    configuration: SCN.configuration,
    stages: scored,
    return_to_baseline: baselineReturn,
    result: { knee_concurrency: knee, limiting_signal: signal, safe_operating_concurrency: safe, baseline_drift: drift, notes: note },
  };
  out[`${RESULT_DIR}/summary.json`] = JSON.stringify(summary, null, 2);
  out.stdout = `merged ${steps.length}/${LABELS.length} steps -> ${RESULT_DIR}/summary.json (knee=${knee}, safe=${safe})\n`;
  return out;
}
