// tests/observe_test.js  (k6)
// Self-test for lib/observe.js: the executing-state set, sample statistics, and
// the JSON:API response parsing the observer relies on. Run:
//   k6 run tests/observe_test.js
// Prints one line per case and aborts (non-zero exit) if any case fails.

import exec from 'k6/execution';
import {
  EXECUTING_STATES, observedStats, achievedRatio, countExecutingOnPage, paginationTotal,
} from '../lib/observe.js';

let passed = 0;
let failed = 0;
function check(name, cond) { if (cond) { passed += 1; } else { failed += 1; console.log(`FAIL: ${name}`); } }

// A workspaces-list datum with a current-run relationship.
function ws(name, runId) {
  return { id: `ws-${name}`, attributes: { name }, relationships: { 'current-run': { data: runId ? { type: 'runs', id: runId } : null } } };
}
function run(id, status) { return { type: 'runs', id, attributes: { status } }; }

function tests() {
  // --- executing states: active phases only, not the queue ---
  check('executing has planning/applying', EXECUTING_STATES.indexOf('planning') >= 0 && EXECUTING_STATES.indexOf('applying') >= 0);
  check('executing excludes queued/pending', EXECUTING_STATES.indexOf('plan_queued') < 0 && EXECUTING_STATES.indexOf('pending') < 0);

  // --- observedStats ---
  const s = observedStats([0, 1, 2, 3, 4]);
  check('stats n/mean/max', s.n === 5 && s.mean === 2 && s.max === 4);
  check('stats p95 nearest-rank', s.p95 === 4);
  check('stats empty -> nulls', observedStats([]).n === 0 && observedStats([]).max === null);
  check('stats drops non-numbers', observedStats([2, null, 'x', 4]).n === 2);

  // --- achievedRatio ---
  check('ratio 4/8 = 0.5', achievedRatio(8, 4) === 0.5);
  check('ratio missing -> null', achievedRatio(0, 5) === null && achievedRatio(8, null) === null);

  // --- countExecutingOnPage: include=current-run populated ---
  const page = {
    data: [ws('k6tfe-x-cap-a', 'r1'), ws('k6tfe-x-cap-b', 'r2'), ws('k6tfe-x-cap-c', 'r3'), ws('other-ws', 'r4')],
    included: [run('r1', 'planning'), run('r2', 'applied'), run('r3', 'applying'), run('r4', 'planning')],
  };
  const c = countExecutingOnPage(page, 'k6tfe-x-cap-', EXECUTING_STATES);
  check('prefix filters foreign ws', c.workspaces === 3);
  check('counts planning+applying, not applied', c.executing === 2);
  check('nothing unresolved when included present', c.unresolved.length === 0);

  // --- include absent: ids come back unresolved for a direct read ---
  const noInc = { data: [ws('k6tfe-x-cap-a', 'r1'), ws('k6tfe-x-cap-b', null)] };
  const c2 = countExecutingOnPage(noInc, 'k6tfe-x-cap-', EXECUTING_STATES);
  check('unresolved collects current-run id', c2.unresolved.length === 1 && c2.unresolved[0] === 'r1');
  check('workspace without current-run ignored', c2.executing === 0 && c2.workspaces === 2);

  // --- paginationTotal: admin runs count ---
  check('total-count (hyphen)', paginationTotal({ meta: { pagination: { 'total-count': 7 } } }) === 7);
  check('total_count (underscore)', paginationTotal({ meta: { pagination: { total_count: 3 } } }) === 3);
  check('no meta -> null', paginationTotal({}) === null);
}

export const options = { vus: 1, iterations: 1 };

export default function () {
  tests();
  console.log(`observe tests: ${passed} passed, ${failed} failed`);
  if (failed) exec.test.abort(`${failed} test(s) failed`);
}
