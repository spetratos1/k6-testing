// tests/knee_test.js  (k6)
// Self-test for lib/knee.js on synthetic ladders. Run: k6 run tests/knee_test.js
// Prints one line per case and aborts (non-zero exit) if any case fails.

import exec from 'k6/execution';
import { scoreStages, detectKnee } from '../lib/knee.js';

let passed = 0;
let failed = 0;
function check(name, cond) { if (cond) { passed += 1; } else { failed += 1; console.log(`FAIL: ${name}`); } }

// A synthetic step summary.
function step(concurrency, p95, tputPerMin, failedRuns) {
  return {
    stage_concurrency: concurrency,
    runs: { completed: 10, failed: failedRuns || 0 },
    throughput_completions_per_min: tputPerMin,
    durations_seconds: { run: { p95 } },
  };
}
const SIG = { p95_run_duration_rise_pct: 50, failure_rate_pct: 2, throughput_gain_floor_pct: 10 };

function tests() {
  // Throughput plateaus and p95 rises at c=3 (baseline p95 60 -> threshold 90).
  const scored = scoreStages([step(1, 60, 1.0), step(2, 62, 1.9), step(3, 95, 2.0)], { signals: SIG });
  const k = detectKnee(scored);
  check('knee at 3', k.knee === 3);
  check('safe at 2', k.safe === 2);
  check('limiting signal names p95 or plateau', /p95_run|throughput_plateau/.test(k.signal || ''));
  check('baseline clean', scored[0].signals.length === 0);
  check('c=2 clean', scored[1].signals.length === 0);

  // Failure rate trips the knee at c=2 (5 of 15 failed = 33% > 2%).
  const fscored = scoreStages([step(1, 60, 1.0), step(2, 61, 1.9, 5)], { signals: SIG });
  const fk = detectKnee(fscored);
  check('failure knee at 2', fk.knee === 2 && fscored[1].signals.indexOf('failure_rate') >= 0);

  // A clean ladder has no knee; safe is the highest step tested.
  const cscored = scoreStages([step(1, 60, 1.0), step(2, 61, 2.0), step(3, 62, 3.0)], { signals: SIG });
  const ck = detectKnee(cscored);
  check('no knee on a clean ladder', ck.knee === null);
  check('safe is the highest step', ck.safe === 3);
}

export const options = { vus: 1, iterations: 1 };

export default function () {
  tests();
  console.log(`knee tests: ${passed} passed, ${failed} failed`);
  if (failed) exec.test.abort(`${failed} test(s) failed`);
}
