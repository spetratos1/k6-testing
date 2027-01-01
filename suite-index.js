// suite-index.js  (k6, run by run.sh)
// Roll each scenario's summary.json up into one suite.json. k6 can't list a
// directory, so run.sh passes the names it ran (SCENARIOS) and skipped
// (SKIPPED). A missing or unreadable summary is recorded, not fatal.
//
// Env: RESULT_ROOT (absolute), SUITE_ID, SCENARIOS (space-separated),
//      SKIPPED (space-separated, optional).

const RESULT_ROOT = __ENV.RESULT_ROOT;
const SUITE_ID = __ENV.SUITE_ID;
const ran = (__ENV.SCENARIOS || '').trim().split(/\s+/).filter(Boolean);
const skipped = (__ENV.SKIPPED || '').trim().split(/\s+/).filter(Boolean);

function load(name) {
  try { return JSON.parse(open(`${RESULT_ROOT}/${name}/summary.json`)); } catch (_) { return null; }
}

function row(name) {
  const s = load(name);
  if (!s) return { name, status: 'no-result' };
  const r = { name, kind: s.kind || 'scenario' };
  if (s.result) { r.knee = s.result.knee_concurrency; r.safe = s.result.safe_operating_concurrency; r.status = (s.status === 'completed' || s.status === 'stopped_early') ? 'ok' : (s.status || 'failed'); }
  else if (s.runs) { r.runs = s.runs; r.status = (s.runs.failed === 0 && s.runs.completed > 0) ? 'ok' : 'failed'; }
  else if (s.api) { r.api = { requests: s.api.requests, status_429: s.api.status_429 }; r.status = s.api.check_failed_rate ? 'failed' : 'ok'; }
  else r.status = 'ok';
  return r;
}

const rows = ran.map(row).concat(skipped.map((name) => ({ name, status: 'skipped' })));
const ok = rows.every((r) => r.status === 'ok' || r.status === 'skipped');

export const options = { vus: 1, iterations: 1 };
export default function () {}

export function handleSummary() {
  const index = {
    suite_id: SUITE_ID,
    generated_at: new Date().toISOString(),
    ok,
    scenarios: rows,
  };
  const out = {};
  out[`${RESULT_ROOT}/suite.json`] = JSON.stringify(index, null, 2);
  const bad = rows.filter((r) => r.status !== 'ok' && r.status !== 'skipped').map((r) => r.name);
  out.stdout = `suite ${SUITE_ID}: ${rows.length} scenario(s), ok=${ok}${bad.length ? ` (failed: ${bad.join(', ')})` : ''}\n`;
  return out;
}
