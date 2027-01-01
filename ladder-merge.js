// ladder-merge.js  (k6, run by run.sh)
// Score a ladder's per-step summaries with lib/knee.js. Reads each
// step-<label>.json from RESULT_DIR (k6 can't list a directory, so run.sh passes
// the step labels). Two modes:
//   MODE=merge (default)  write summary.json: stages, knee result, ceiling
//                         interpretation, and return-to-baseline drift.
//   MODE=eval             write decision.env (KNEE_CONFIRMED) so run.sh can stop
//                         the ladder once the knee is confirmed one step past.
//
// Env: SUITE_FILE, SCENARIO_NAME, SUITE_ID, RESULT_DIR, STEP_LABELS, MODE.

import { parseSuite } from './lib/config/load.js';
import { mergeScenario } from './lib/config/merge.js';
import { scoreStages, detectKnee, p95Run } from './lib/knee.js';

const RESULT_DIR = __ENV.RESULT_DIR;
const NAME = __ENV.SCENARIO_NAME;
const MODE = __ENV.MODE || 'merge';
const labels = (__ENV.STEP_LABELS || '').trim().split(/\s+/).filter(Boolean);

const suite = parseSuite(open(__ENV.SUITE_FILE));
const scn = (suite.scenarios || []).find((s) => s.name === NAME);
const eff = scn ? mergeScenario(suite.defaults, scn) : null;
const ladder = (eff && eff.ladder) || {};
const observed = ladder.observed || {};
const ceiling = (Number(observed.tfe_capacity_concurrency) || 0) * (Number(observed.terraform_enterprise_replicas) || 0) || null;

function loadStep(label) {
  try { return JSON.parse(open(`${RESULT_DIR}/step-${label}.json`)); } catch (_) { return null; }
}
function loadObserve(label) {
  try { return JSON.parse(open(`${RESULT_DIR}/observe-${label}.json`)); } catch (_) { return null; }
}

const steps = labels.map(loadStep).filter(Boolean);
const baselineReturn = ladder.returnToBaseline != null ? loadStep('baseline-return') : null;

// Achieved concurrency per step (from the observer), keyed by the step's target
// concurrency so it can be attached to the matching scored stage.
const observeByConc = {};
for (const label of labels) {
  const step = loadStep(label);
  const ob = loadObserve(label);
  if (step && ob && ob.stats) observeByConc[step.stage_concurrency] = ob;
}

export const options = { vus: 1, iterations: 1 };
export default function () {}

export function handleSummary() {
  const scored = scoreStages(steps, { signals: ladder.signals });
  const { knee, signal, confirmed_by, safe } = detectKnee(scored);

  // Attach achieved concurrency to each stage, and note the observer mode used.
  let observerMode = null;
  for (const stage of scored) {
    const ob = observeByConc[stage.concurrency];
    if (!ob) continue;
    observerMode = observerMode || ob.mode;
    stage.observed_concurrency = {
      mode: ob.mode, samples: ob.stats.n, mean: ob.stats.mean, max: ob.stats.max, p95: ob.stats.p95,
      achieved_ratio: ob.achieved_ratio,
    };
  }
  // If the top step never got near its target, the limits found (or not found)
  // may reflect a load generator that couldn't fill the slots, not the server.
  let achievedNote = null;
  const top = scored.length ? scored[scored.length - 1] : null;
  const topOb = top ? observeByConc[top.concurrency] : null;
  if (top && topOb && topOb.stats.max != null && top.concurrency && topOb.stats.max < top.concurrency * 0.7) {
    achievedNote = `top step targeted ${top.concurrency} but at most ${topOb.stats.max} runs executed at once — results may be generator-limited rather than server-limited; raise dwell or check the jump host`;
  }

  // Eval: tell run.sh whether to stop. The knee is "confirmed" once a step above
  // it also saturates, so we stop one step past the knee rather than at it.
  if (MODE === 'eval') {
    const confirmed = (knee != null && confirmed_by != null) ? 1 : 0;
    const out = {};
    out[`${RESULT_DIR}/decision.env`] = [
      `KNEE_CONFIRMED=${confirmed}`,
      `KNEE_CONCURRENCY=${knee != null ? knee : ''}`,
      `KNEE_SIGNAL='${signal || ''}'`,
      '',
    ].join('\n');
    out.stdout = `eval [${labels.join(' ')}]: knee=${knee} confirmed=${confirmed}\n`;
    return out;
  }

  // Drift: the return step vs the original step at the same concurrency.
  let drift = null;
  if (baselineReturn) {
    const initial = scored.find((s) => s.concurrency === baselineReturn.stage_concurrency);
    const a = initial ? initial.p95_run_sec : null;
    const b = p95Run(baselineReturn);
    drift = {
      concurrency: baselineReturn.stage_concurrency,
      initial_p95_sec: a, return_p95_sec: b,
      pct_change: (a && b) ? Math.round(((b - a) / a) * 1000) / 10 : null,
    };
  }

  let interpretation = 'no knee within the tested range';
  if (knee != null && ceiling) {
    interpretation = knee >= ceiling
      ? `knee at/above the configured ceiling (${ceiling}): configuration-limited — raise TFE_CAPACITY_CONCURRENCY or replicas and re-test`
      : `knee below the configured ceiling (${ceiling}): infrastructure-limited — correlate the stage window with your metrics`;
  } else if (knee != null) {
    interpretation = `knee at ${knee} (no configured ceiling to compare against)`;
  }

  const summary = {
    scenario: NAME,
    schema_version: '1',
    kind: 'ladder',
    status: (Array.isArray(ladder.concurrency) && labels.length < ladder.concurrency.length) ? 'stopped_early'
      : (steps.length === labels.length ? 'completed' : 'partial'),
    generated_at: new Date().toISOString(),
    tfe: { address: suite.tfe && suite.tfe.address, organization: eff && eff.organization },
    ladder: { concurrency: ladder.concurrency, returnToBaseline: ladder.returnToBaseline, dwell: ladder.dwell },
    observed: { tfe_capacity_concurrency: observed.tfe_capacity_concurrency, terraform_enterprise_replicas: observed.terraform_enterprise_replicas, config_ceiling: ceiling },
    observer: { mode: observerMode },
    stages: scored,
    return_to_baseline: drift,
    result: {
      baseline_concurrency: scored.length ? scored[0].concurrency : null,
      knee_concurrency: knee,
      limiting_signal: signal,
      confirmed_by,
      safe_operating_concurrency: safe,
      achieved_concurrency_at_knee: (knee != null && observeByConc[knee]) ? observeByConc[knee].stats.max : null,
      achieved_note: achievedNote,
      confidence: 'low',
      interpretation,
      note: 'Single ladder run — treat the knee as a hypothesis; repeat a few times, ideally at different hours.',
    },
  };

  const out = {};
  out[`${RESULT_DIR}/summary.json`] = JSON.stringify(summary, null, 2);
  out.stdout = `ladder ${NAME}: ${steps.length}/${labels.length} steps, knee=${knee}, safe=${safe} -> ${RESULT_DIR}/summary.json\n`;
  return out;
}
