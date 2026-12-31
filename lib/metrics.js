// lib/metrics.js
// Custom k6 metrics for the run lifecycle. Durations are recorded in SECONDS as
// plain Trends (not k6 "time" trends, which assume milliseconds) — the metric
// names carry the unit. k6 aggregates the distribution; lib/k6/summary.js reads
// the per-stat values in handleSummary.

import { Counter, Trend, Rate } from 'k6/metrics';

// Per-phase durations (seconds), from the run's status-timestamps.
export const planQueue  = new Trend('tfe_test_plan_queue_duration_seconds');
export const planDur    = new Trend('tfe_test_plan_duration_seconds');
export const applyQueue = new Trend('tfe_test_apply_queue_duration_seconds');
export const applyDur   = new Trend('tfe_test_apply_duration_seconds');
export const runDur      = new Trend('tfe_test_run_duration_seconds');

// Run outcomes.
export const runsCreated   = new Counter('tfe_test_runs_created_total');
export const runsCompleted = new Counter('tfe_test_runs_completed_total');
export const runsFailed    = new Counter('tfe_test_runs_failed_total');
export const runFailedRate = new Rate('tfe_test_run_failed');     // 1 = errored/timeout/etc.

// API traffic (incremented inside the client).
export const apiRequests = new Counter('tfe_test_api_requests_total');
export const api429      = new Counter('tfe_test_api_429');

// Read-only API-check scenarios (organization-api.js): per-call latency and a
// check-failure rate. Both carry the workload's `resource` tag.
export const apiLatency     = new Trend('tfe_test_api_latency_seconds');
export const apiCheckFailed = new Rate('tfe_test_api_check_failed');
