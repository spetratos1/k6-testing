// lib/observe.js
// Pure helpers for the achieved-concurrency observer (no k6 imports, so the same
// code runs under k6 and under a plain Node self-test). The observer samples how
// many runs are actually executing during a ladder step; these helpers define
// what "executing" means and summarize a series of samples.

// Run phases that actively consume a TFE/HCP execution slot. A queued or pending
// run is waiting for a slot, not holding one, so those states are excluded — the
// count is the concurrency the server is really sustaining, not the backlog.
export const EXECUTING_STATES = ['planning', 'applying', 'cost_estimating', 'policy_checking'];

// Summary statistics over an array of integer concurrency samples. p95 is
// nearest-rank (no interpolation); mean is rounded to two decimals. An empty
// series returns nulls rather than zeros so "never sampled" is distinguishable
// from "sampled zero".
export function observedStats(samples) {
  const xs = (samples || [])
    .filter((n) => typeof n === 'number' && !Number.isNaN(n))
    .slice()
    .sort((a, b) => a - b);
  const n = xs.length;
  if (!n) return { n: 0, mean: null, max: null, p95: null };
  let sum = 0;
  for (const x of xs) sum += x;
  const rank = Math.ceil(0.95 * n) - 1;
  const idx = rank < 0 ? 0 : Math.min(rank, n - 1);
  return {
    n,
    mean: Math.round((sum / n) * 100) / 100,
    max: xs[n - 1],
    p95: xs[idx],
  };
}

// How close a step got to the concurrency it asked for: peak observed / target,
// rounded to two decimals. null when either input is missing. A value well below
// 1 means the load generator never filled the slots, so that step's numbers
// describe the generator, not the server.
export function achievedRatio(target, observedMax) {
  if (!target || target <= 0 || observedMax == null) return null;
  return Math.round((observedMax / target) * 100) / 100;
}

// Count executing runs on one page of a workspaces list fetched with
// include=current-run. `prefix` re-applies a true prefix match (TFE's
// search[name] is a contains-match). Returns { executing, workspaces, unresolved }
// where `unresolved` holds current-run ids the `included` block didn't carry, so
// the caller can read just those runs directly. Pure: takes parsed JSON, no I/O.
export function countExecutingOnPage(json, prefix, wantStates) {
  const want = {};
  for (const s of wantStates || []) want[s] = true;
  let executing = 0;
  let workspaces = 0;
  const unresolved = [];
  const data = json && Array.isArray(json.data) ? json.data : [];
  const statusById = {};
  if (json && Array.isArray(json.included)) {
    for (const inc of json.included) {
      if (inc.type === 'runs' && inc.attributes) statusById[inc.id] = inc.attributes.status;
    }
  }
  for (const w of data) {
    const name = (w.attributes && w.attributes.name) || '';
    if (prefix && name.indexOf(prefix) !== 0) continue;
    workspaces += 1;
    const cr = w.relationships && w.relationships['current-run'] && w.relationships['current-run'].data;
    if (!cr) continue;
    if (statusById[cr.id] != null) { if (want[statusById[cr.id]]) executing += 1; }
    else unresolved.push(cr.id);
  }
  return { executing, workspaces, unresolved };
}

// total-count from a JSON:API meta.pagination block, or null.
export function paginationTotal(json) {
  const pag = json && json.meta && json.meta.pagination;
  if (!pag) return null;
  const t = pag['total-count'] != null ? pag['total-count'] : pag.total_count;
  return t != null ? Number(t) : null;
}
