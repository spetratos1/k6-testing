// lib/config/options.js
// Translate an effective scenario's `k6` block into a k6 `options` object. Pure
// (no k6 imports): the entry script imports this and does
// `export const options = buildScenarioOptions(...)` at init, so the script
// never hand-builds options.
//
// Only the single-workload form is wired up. The multi-workload form
// (`k6.scenarios`) isn't supported yet; it throws a clear error rather than
// silently mis-running.

import { DEFAULT_SINGLE_EXECUTOR } from './executors.js';

const TREND_STATS = ['count', 'avg', 'min', 'med', 'p(90)', 'p(95)', 'max'];

// k6 execution fields forwarded verbatim onto the scenario.
const EXEC_FIELDS = ['executor', 'exec', 'startTime', 'env', 'tags', 'vus', 'iterations',
  'duration', 'maxDuration', 'startVUs', 'stages', 'gracefulStop', 'gracefulRampDown',
  'rate', 'startRate', 'timeUnit', 'preAllocatedVUs', 'maxVUs'];

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
  return out;
}

export function buildScenarioOptions(eff, opts) {
  const o = opts || {};
  const k6 = (eff && eff.k6) || {};
  if (k6.scenarios) {
    throw new Error('multi-workload k6.scenarios is not supported yet');
  }
  const s = pick(k6, EXEC_FIELDS);
  if (!s.executor) s.executor = DEFAULT_SINGLE_EXECUTOR;
  if (!s.exec) s.exec = 'default';
  return {
    insecureSkipTLSVerify: o.tlsNoVerify === true,
    summaryTrendStats: TREND_STATS,
    scenarios: { [o.scenarioName || 'scenario']: s },
  };
}

export { TREND_STATS };
