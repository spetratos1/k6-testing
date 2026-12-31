// lib/util.js
// Run-state helpers and run/phase-duration derivation from a TFE/HCP run's
// `status-timestamps`. Pure (no k6 imports), so it's exercised by the config
// self-test; the lifecycle calls it once a run reaches a terminal state.

// Terminal run states (polling stops here).
export const TERMINAL_STATES = [
  'applied', 'planned_and_finished', 'planned_and_saved',
  'errored', 'canceled', 'force_canceled', 'discarded',
];
// Terminal states that mean the run did what it should.
export const SUCCESS_STATES = ['applied', 'planned_and_finished', 'planned_and_saved'];

export function isTerminal(status) { return TERMINAL_STATES.indexOf(status) >= 0; }
export function isSuccess(status) { return SUCCESS_STATES.indexOf(status) >= 0; }
export function isFailure(status) { return isTerminal(status) && !isSuccess(status); }

// k6-style duration string -> seconds. Accepts "3s", "10m", "1h", "500ms",
// "250us"/"250µs", "100ns", a bare number (seconds), or a number.
export function parseDurationSeconds(v) {
  if (typeof v === 'number') return v;
  if (v == null) return 0;
  const s = String(v).trim();
  const m = s.match(/^(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)?$/);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  switch (m[2]) {
    case 'ns': return n / 1e9;
    case 'us': case 'µs': return n / 1e6;
    case 'ms': return n / 1e3;
    case 'm': return n * 60;
    case 'h': return n * 3600;
    default: return n; // 's' or bare number
  }
}

function round1(x) { return Math.round(x * 10) / 10; }

// Seconds between two ISO timestamps (end - start), or null if either is absent
// or the order is inverted (clock skew / missing phase).
function span(ts, endKey, startKey, startFallbackMs) {
  const e = ts[endKey] ? Date.parse(ts[endKey]) : NaN;
  let s = ts[startKey] ? Date.parse(ts[startKey]) : NaN;
  if (Number.isNaN(s) && startFallbackMs != null) s = startFallbackMs;
  if (!Number.isFinite(e) || !Number.isFinite(s) || e < s) return null;
  return round1((e - s) / 1000);
}

// Derive phase durations from a run resource's status-timestamps. The key names
// used here are the ones a live HCP run emits (plan-queued-at, planning-at,
// planned-at, confirmed-at, applying-at, applied-at); HashiCorp doesn't document
// the full set, so each phase also accepts fallback keys and returns null when
// its keys are absent rather than guessing.
//
// run: the JSON:API run resource (the `data` object), with .attributes.
export function derivePhaseDurations(run) {
  const a = (run && run.attributes) || {};
  const ts = a['status-timestamps'] || {};
  const createdMs = a['created-at'] ? Date.parse(a['created-at']) : NaN;
  const createdFallback = Number.isFinite(createdMs) ? createdMs : null;

  const planEnd = pick(ts, ['planned-at', 'planned-and-finished-at']);
  const applyEnd = pick(ts, ['applied-at']);
  const terminalEnd = pick(ts, ['applied-at', 'planned-and-finished-at', 'errored-at', 'discarded-at', 'canceled-at', 'force-canceled-at']);

  return {
    plan_queue_sec: span(ts, firstKey(ts, ['planning-at']), firstKey(ts, ['plan-queued-at', 'plan-queueable-at']), createdFallback),
    plan_sec: planEnd ? span(ts, planEnd, 'planning-at') : null,
    apply_queue_sec: span(ts, 'applying-at', firstKey(ts, ['confirmed-at', 'apply-queued-at', 'planned-at'])),
    apply_sec: applyEnd ? span(ts, 'applied-at', 'applying-at') : null,
    total_sec: (terminalEnd && createdFallback != null)
      ? round1((Date.parse(ts[terminalEnd]) - createdFallback) / 1000) : null,
  };
}

function firstKey(ts, keys) { for (const k of keys) if (ts[k]) return k; return keys[0]; }
function pick(ts, keys) { for (const k of keys) if (ts[k]) return k; return null; }

// ---- workspace naming ----
// Every workspace this framework creates is named k6tfe-<suiteId>-<scenario>-...
// so the startup guard (any k6tfe-*) and per-scenario teardown
// (k6tfe-<suiteId>-<scenario>-*) can target exactly the right set. The script
// and cleanup both call these, so the convention lives in one place.
export const WS_BASE_PREFIX = 'k6tfe-';
export function suitePrefix(suiteId) { return `${WS_BASE_PREFIX}${suiteId}-`; }
export function workspacePrefix(suiteId, scenario) { return `${suitePrefix(suiteId)}${scenario}-`; }
export function workspaceName(suiteId, scenario, vu, seq, rand) {
  return `${workspacePrefix(suiteId, scenario)}v${vu}-i${seq}-${rand}`;
}
