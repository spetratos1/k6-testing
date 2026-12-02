// scripts/suite-index.js
// Roll up each scenario's summary.json into one suite.json index. k6 cannot list
// a directory, so run.sh passes the scenario names it actually ran (SCENARIOS,
// space-separated). Missing/!unreadable summaries are recorded, not fatal.
//
// Env: RESULT_ROOT, SUITE_ID, SCENARIOS.

const RESULT_ROOT = __ENV.RESULT_ROOT;
const SUITE_ID = __ENV.SUITE_ID;
const NAMES = String(__ENV.SCENARIOS || '').trim().split(/\s+/).filter(Boolean);

function load(name) {
  try { return JSON.parse(open(`${RESULT_ROOT}/${name}/summary.json`)); } catch (_) { return null; }
}

const scenarios = NAMES.map((name) => {
  const s = load(name);
  if (!s) return { name, present: false };
  const row = { name, present: true, kind: s.kind || 'scenario' };
  if (s.status) row.status = s.status;
  if (s.result) { row.knee = s.result.knee_concurrency; row.safe = s.result.safe_operating_concurrency; row.signal = s.result.limiting_signal; }
  if (s.runs) row.runs = s.runs;
  if (s.api) row.api = { requests: s.api.requests, status_429: s.api.status_429 };
  return row;
});

export const options = { vus: 1, iterations: 1 };
export default function () {}

export function handleSummary() {
  const index = { suite_id: SUITE_ID, generated_at: new Date().toISOString(), scenario_count: scenarios.length, scenarios };
  const out = {};
  out[`${RESULT_ROOT}/suite.json`] = JSON.stringify(index, null, 2);
  out.stdout = `suite index: ${scenarios.filter((s) => s.present).length}/${scenarios.length} scenarios -> ${RESULT_ROOT}/suite.json\n`;
  return out;
}
