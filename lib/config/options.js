// lib/config/options.js
// Translate an effective scenario's `k6` block into a k6 `options` object. Pure
// (no k6 imports): the entry script imports this and does
// `export const options = buildScenarioOptions(...)` at init, so the script
// never hand-builds options.
//
// Both forms are supported: a single-workload block becomes one k6 scenario, and
// a multi-workload `k6.scenarios` block becomes one k6 scenario per named
// workload (k6 runs them concurrently).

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
  const base = { insecureSkipTLSVerify: o.tlsNoVerify === true, summaryTrendStats: TREND_STATS };

  if (k6.scenarios) {
    // Multi-workload: one k6 scenario per named workload, run concurrently.
    const scenarios = {};
    for (const name of Object.keys(k6.scenarios)) {
      const w = pick(k6.scenarios[name], EXEC_FIELDS);
      if (!w.exec) w.exec = 'default';
      scenarios[name] = w;
    }
    return Object.assign(base, { scenarios });
  }

  // Single-workload.
  const s = pick(k6, EXEC_FIELDS);
  if (!s.executor) s.executor = DEFAULT_SINGLE_EXECUTOR;
  if (!s.exec) s.exec = 'default';
  return Object.assign(base, { scenarios: { [o.scenarioName || 'scenario']: s } });
}

// One ladder step: hold `step` concurrent runs (constant-vus) for the dwell,
// running the script's `default` function. A threshold on the run-failure rate
// hard-stops the step if it crosses `abortFailureRate`.
export function buildLadderStepOptions(ladder, step, opts) {
  const o = opts || {};
  const l = ladder || {};
  const tag = String(o.label != null ? o.label : step);
  const options = {
    insecureSkipTLSVerify: o.tlsNoVerify === true,
    summaryTrendStats: TREND_STATS,
    scenarios: {
      driver: {
        executor: 'constant-vus',
        vus: Number(step),
        duration: l.dwell || '2m',
        gracefulStop: l.gracefulStop || '2m',
        exec: 'default',
        tags: { step: tag },
      },
    },
  };
  if (l.abortFailureRate != null) {
    options.thresholds = {
      tfe_test_run_failed: [{ threshold: `rate<=${Number(l.abortFailureRate)}`, abortOnFail: true, delayAbortEval: '1m' }],
    };
  }
  return options;
}

// Pick the right options for a script invocation: a ladder step when one is
// given, otherwise the scenario's own executor block.
export function buildOptions(eff, opts) {
  const o = opts || {};
  if (o.ladderStep != null && o.ladderStep !== '') {
    return buildLadderStepOptions(eff && eff.ladder, o.ladderStep, { label: o.ladderLabel, tlsNoVerify: o.tlsNoVerify });
  }
  return buildScenarioOptions(eff, { scenarioName: o.scenarioName, tlsNoVerify: o.tlsNoVerify });
}

export { TREND_STATS };
