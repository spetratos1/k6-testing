// lib/k6/summary.js
// Shape a finished lifecycle scenario's k6 metrics into the result envelope that
// handleSummary writes to summary.json, and format the per-run CSV rows that VUs
// log. (VUs can't write files, so the CSV file is assembled from those log lines
// by the orchestrator.) Metric names match lib/metrics.js.

function trend(m, name) {
  const v = m[name] && m[name].values;
  if (!v || !v.count) return null;
  return { n: v.count, p50: v.med, p90: v['p(90)'], p95: v['p(95)'], min: v.min, max: v.max };
}
function count(m, name) {
  return (m[name] && m[name].values && m[name].values.count) || 0;
}

// meta: { label, kind, windowSec, tfe }
export function summarizeLifecycle(data, meta) {
  const m = data.metrics || {};
  const completed = count(m, 'tfe_test_runs_completed_total');
  const failed = count(m, 'tfe_test_runs_failed_total');
  const perMin = meta.windowSec && meta.windowSec > 0
    ? Math.round((completed / (meta.windowSec / 60)) * 100) / 100 : null;

  return {
    scenario: meta.label,
    schema_version: '1',
    kind: meta.kind || 'scenario',
    generated_at: new Date().toISOString(),
    tfe: meta.tfe || null,
    window_seconds: meta.windowSec != null ? Math.round(meta.windowSec) : null,
    runs: {
      created: count(m, 'tfe_test_runs_created_total'),
      completed,
      failed,
    },
    throughput_completions_per_min: perMin,
    durations_seconds: {
      plan_queue: trend(m, 'tfe_test_plan_queue_duration_seconds'),
      plan: trend(m, 'tfe_test_plan_duration_seconds'),
      apply_queue: trend(m, 'tfe_test_apply_queue_duration_seconds'),
      apply: trend(m, 'tfe_test_apply_duration_seconds'),
      run: trend(m, 'tfe_test_run_duration_seconds'),
    },
    api: {
      requests: count(m, 'tfe_test_api_requests_total'),
      status_429: count(m, 'tfe_test_api_429'),
    },
  };
}

// One stable line per finished run (prefixed with the marker TFERUN, by the
// caller). Columns match RUN_CSV_HEADER.
export const RUN_CSV_HEADER =
  'scenario,vu,seq,workspace,run_id,outcome,has_changes,plan_queue_sec,plan_sec,apply_queue_sec,apply_sec,run_sec,timed_out,deleted';

function n(x) { return x == null ? '' : x; }

export function runCsvRow(rec, ctx) {
  const d = rec.durations || {};
  return [
    ctx.scenario, ctx.vu, ctx.seq, rec.workspace, n(rec.run_id), rec.outcome, n(rec.has_changes),
    n(d.plan_queue_sec), n(d.plan_sec), n(d.apply_queue_sec), n(d.apply_sec), n(d.total_sec),
    rec.timed_out, rec.deleted,
  ].join(',');
}
