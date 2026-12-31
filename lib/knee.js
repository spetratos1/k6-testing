// lib/knee.js
// Capacity-ladder analysis. Pure (no k6 imports): given the per-step summaries
// and the ladder's `signals`, score each step and find the knee — the lowest
// concurrency where saturation shows — and the safe operating concurrency below
// it. The three signals come straight from the config:
//   throughput_gain_floor_pct  throughput gain over the previous step is below
//                              this => a plateau (more slots stop buying runs)
//   p95_run_duration_rise_pct  p95 run duration risen this much over baseline
//   failure_rate_pct           run-failure rate above this
// A step trips the knee if any of the three fire. Missing inputs don't fire.

function num(v, d) { return typeof v === 'number' && !Number.isNaN(v) ? v : d; }
function r1(x) { return Math.round(x * 10) / 10; }
function r2(x) { return Math.round(x * 100) / 100; }
function r3(x) { return Math.round(x * 1000) / 1000; }

// p95 run duration (seconds) of a step summary, or null.
export function p95Run(step) {
  const d = step && step.durations_seconds && step.durations_seconds.run;
  return d && d.p95 != null ? d.p95 : null;
}

// Score the steps (sorted by concurrency). The lowest-concurrency step is the
// baseline; signals are evaluated on every step above it.
export function scoreStages(steps, opts) {
  const o = opts || {};
  const sig = o.signals || {};
  const risePct = num(sig.p95_run_duration_rise_pct, 50);
  const failPct = num(sig.failure_rate_pct, 2);
  const floorPct = num(sig.throughput_gain_floor_pct, 10);

  const sorted = (steps || []).filter(Boolean).slice()
    .sort((a, b) => (a.stage_concurrency || 0) - (b.stage_concurrency || 0));
  const baseline = sorted[0] || null;
  const baseP95 = baseline ? p95Run(baseline) : null;
  const baseTput = baseline ? baseline.throughput_completions_per_min : null;
  const baseConc = baseline ? baseline.stage_concurrency : null;

  return sorted.map((s, i) => {
    const conc = s.stage_concurrency;
    const completed = s.runs ? s.runs.completed : 0;
    const failed = s.runs ? s.runs.failed : 0;
    const total = completed + failed;
    const failureRate = total > 0 ? failed / total : 0;
    const tput = s.throughput_completions_per_min != null ? s.throughput_completions_per_min : null;
    const p95 = p95Run(s);
    const idealTput = (baseTput != null && baseConc) ? baseTput * (conc / baseConc) : null;
    const efficiency = (idealTput && tput != null) ? r2(tput / idealTput) : null;
    const prevTput = i > 0 ? sorted[i - 1].throughput_completions_per_min : null;
    const gainPct = (i > 0 && prevTput) ? r1(((tput - prevTput) / prevTput) * 100) : null;

    const signals = [];
    if (i > 0) {
      if (baseP95 != null && p95 != null && p95 > baseP95 * (1 + risePct / 100)) signals.push('p95_run');
      if (failureRate * 100 > failPct) signals.push('failure_rate');
      if (gainPct != null && gainPct < floorPct) signals.push('throughput_plateau');
    }
    return {
      concurrency: conc,
      role: i === 0 ? 'baseline' : 'ladder',
      completed, failed, failure_rate: r3(failureRate),
      throughput_per_min: tput, efficiency, p95_run_sec: p95, tput_gain_pct: gainPct,
      signals,
    };
  });
}

// Find the knee, the signal(s) that tripped it, the next step that confirmed it,
// and the safe operating concurrency (highest clean step below the knee).
export function detectKnee(scored) {
  const kneeStage = scored.find((s) => s.role !== 'baseline' && s.signals.length > 0) || null;
  const knee = kneeStage ? kneeStage.concurrency : null;
  const signal = kneeStage ? kneeStage.signals.join(',') : null;

  let confirmedBy = null;
  if (knee != null) {
    const above = scored.filter((s) => s.concurrency > knee && s.signals.length > 0);
    confirmedBy = above.length ? above[0].concurrency : null;
  }

  let safe;
  if (knee != null) {
    const below = scored.filter((s) => s.concurrency < knee && s.signals.length === 0);
    safe = below.length ? below[below.length - 1].concurrency : (scored[0] ? scored[0].concurrency : null);
  } else {
    safe = scored.length ? scored[scored.length - 1].concurrency : null;
  }
  return { knee, signal, confirmed_by: confirmedBy, safe };
}
