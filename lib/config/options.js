// lib/config/options.js
// Translate an effective scenario into a k6 `options` object. Pure (no k6
// imports): the k6 entrypoints import this and do `export const options = ...`
// in their init context. Keeping it here means validation and runtime read the
// same shapes, and bash never builds k6 options.

import { DEFAULT_SINGLE_EXECUTOR } from './executors.js';

const TREND_STATS = ['count', 'avg', 'min', 'med', 'p(90)', 'p(95)', 'max'];

// k6 execution fields we forward verbatim onto a scenario/workload.
const EXEC_FIELDS = ['executor', 'exec', 'startTime', 'env', 'tags', 'vus', 'iterations',
  'duration', 'maxDuration', 'startVUs', 'stages', 'gracefulStop', 'gracefulRampDown',
  'rate', 'startRate', 'timeUnit', 'preAllocatedVUs', 'maxVUs'];

function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj && Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
  return out;
}

function base(tlsNoVerify) {
  return {
    insecureSkipTLSVerify: tlsNoVerify === true,
    summaryTrendStats: TREND_STATS,
    scenarios: {},
  };
}

// Executor-driven scenario (single or multi workload) -> k6 options.
// `exec` defaults to the script's `default` export unless the block names one.
export function buildScenarioOptions(eff, { scenarioName, tlsNoVerify } = {}) {
  const opts = base(tlsNoVerify);
  const k6 = eff && eff.k6;

  if (k6 && k6.scenarios) {
    for (const [name, wl] of Object.entries(k6.scenarios)) {
      const s = pick(wl, EXEC_FIELDS);
      if (!s.exec) s.exec = 'default';
      opts.scenarios[name] = s;
    }
  } else {
    const s = pick(k6 || {}, EXEC_FIELDS);
    if (!s.executor) s.executor = DEFAULT_SINGLE_EXECUTOR;
    if (!s.exec) s.exec = 'default';
    opts.scenarios[scenarioName || 'scenario'] = s;
  }
  return opts;
}

// One ladder step -> constant-vus driver (concurrency pinned on the script's
// `default` function) plus, optionally, a 1-VU observer that samples cluster-wide
// queue/executing depth. Thresholds hard-stop the step if the failure rate
// crosses abortFailureRate. `label` distinguishes steps ("25", "baseline-return").
export function buildLadderStepOptions(ladder, step, { label, tlsNoVerify, observe = false } = {}) {
  const l = ladder || {};
  const dwell = l.dwell || '15m';
  const gracefulStop = l.gracefulStop || '5m';
  const abortRate = l.abortFailureRate != null ? Number(l.abortFailureRate) : 0.2;
  const tag = String(label != null ? label : step);

  const opts = base(tlsNoVerify);
  opts.thresholds = {
    tfe_test_run_failed: [{ threshold: `rate<=${abortRate}`, abortOnFail: true, delayAbortEval: '1m' }],
  };
  opts.scenarios = {
    driver: { executor: 'constant-vus', vus: Number(step), duration: dwell, gracefulStop, exec: 'default', tags: { step: tag } },
  };
  if (observe) {
    opts.scenarios.observer = { executor: 'constant-vus', vus: 1, duration: dwell, gracefulStop: '30s', exec: 'observe', tags: { step: tag } };
  }
  return opts;
}

// One entry point for a workload script: ladder-step options when a step is
// given (the ladder reruns the same script per step), else the scenario's own
// executor options.
export function buildOptions(eff, { scenarioName, tlsNoVerify, ladderStep, ladderLabel, observe } = {}) {
  if (ladderStep != null && ladderStep !== '') {
    return buildLadderStepOptions(eff.ladder, ladderStep, { label: ladderLabel, tlsNoVerify, observe });
  }
  return buildScenarioOptions(eff, { scenarioName, tlsNoVerify });
}

export { TREND_STATS };
