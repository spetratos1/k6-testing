// lib/k6/summary.js
// Shared result-shaping for lifecycle-style runs. Both scripts/ladder-step.js
// (one concurrency step) and scripts/workspace-lifecycle.js (one scenario) end a
// k6 run the same way, so the per-stage/per-scenario summary and the per-run CSV
// rows are built here once. Metric names match lib/metrics.js.

import { parseDurationSeconds } from '../util.js';

function trend(m, name) {
  const v = m[name] && m[name].values;
  if (!v) return null;
  return { n: v.count, p50: v.med, p90: v['p(90)'], p95: v['p(95)'], min: v.min, max: v.max };
}
function count(m, name) {
  return (m[name] && m[name].values && m[name].values.count) || 0;
}

// Build the summary object for one finished k6 run (a stage or a whole scenario).
// meta: { label, concurrency, windowSec | window, kind }
export function summarizeLifecycle(data, meta) {
  const m = data.metrics || {};
  const windowSec = meta.windowSec != null ? meta.windowSec
    : (meta.window ? parseDurationSeconds(meta.window) : null);
  const completed = count(m, 'tfe_test_runs_completed_total');
  const perMin = windowSec && windowSec > 0 ? Number((completed / (windowSec / 60)).toFixed(3)) : null;

  return {
    label: meta.label,
    kind: meta.kind || 'lifecycle',
    stage_concurrency: meta.concurrency != null ? meta.concurrency : null,
    window: meta.window || null,
    generated_at: new Date().toISOString(),
    runs: {
      created: count(m, 'tfe_test_runs_created_total'),
      completed,
      failed: count(m, 'tfe_test_runs_failed_total'),
    },
    throughput_completions_per_min: perMin,
    durations_seconds: {
      plan_queue: trend(m, 'tfe_test_plan_queue_duration_seconds'),
      plan: trend(m, 'tfe_test_plan_duration_seconds'),
      apply_queue: trend(m, 'tfe_test_apply_queue_duration_seconds'),
      apply: trend(m, 'tfe_test_apply_duration_seconds'),
      run: trend(m, 'tfe_test_run_duration_seconds'),
    },
    queue_depth: trend(m, 'tfe_test_queue_depth'),
    executing_depth: trend(m, 'tfe_test_executing_depth'),
    api: { requests: count(m, 'tfe_test_api_requests_total'), status_429: count(m, 'tfe_test_api_429') },
  };
}

// Per-run CSV: one stable line per finished run, emitted by VUs via console.log
// (VUs cannot write files) and extracted by the wrapper into runs.csv.
export const RUN_CSV_HEADER =
  'label,vu,seq,workspace,run_id,outcome,created_at,plan_queue_sec,plan_sec,apply_queue_sec,apply_sec,run_sec,timed_out,deleted,has_changes';

function n(x) { return x == null ? '' : x; }

export function runCsvRow(rec, { label, vu, seq }) {
  const d = rec.durations || {};
  return [
    label, vu, seq, rec.workspace, n(rec.run_id), rec.outcome, n(rec.created_at),
    n(d.plan_queue), n(d.plan), n(d.apply_queue), n(d.apply), n(d.run),
    rec.timed_out, rec.deleted, n(rec.has_changes),
  ].join(',');
}
