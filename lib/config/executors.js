// lib/config/executors.js
// The k6 executor table, shared by merge.js (to prune inherited fields that no
// longer apply once an entry changes the executor) and validate.js (to reject
// fields a scenario sets that don't apply). One source of truth so the two can
// never disagree.

// Fields valid on any executor (plus the executor-specific `allow` lists below).
export const COMMON = ['executor', 'exec', 'startTime', 'env', 'tags', 'gracefulStop'];

export const EXECUTORS = {
  'per-vu-iterations': { allow: ['vus', 'iterations', 'maxDuration'], require: [] },
  'shared-iterations': { allow: ['vus', 'iterations', 'maxDuration'], require: [] },
  'constant-vus': { allow: ['vus', 'duration'], require: ['duration'] },
  'ramping-vus': { allow: ['startVUs', 'stages', 'gracefulRampDown'], require: ['stages'] },
  'constant-arrival-rate': { allow: ['rate', 'timeUnit', 'duration', 'preAllocatedVUs', 'maxVUs'], require: ['rate', 'duration', 'preAllocatedVUs'] },
  'ramping-arrival-rate': { allow: ['startRate', 'timeUnit', 'stages', 'preAllocatedVUs', 'maxVUs'], require: ['stages', 'preAllocatedVUs'] },
};

export const DEFAULT_SINGLE_EXECUTOR = 'ramping-vus'; // single-form default, per the format

// Every executor-specific scheduling field (i.e. not a COMMON field). Used to
// decide which inherited fields to drop when an entry switches executor.
export const EXEC_ONLY_FIELDS = ['vus', 'iterations', 'duration', 'maxDuration',
  'startVUs', 'stages', 'gracefulRampDown', 'rate', 'startRate', 'timeUnit',
  'preAllocatedVUs', 'maxVUs'];

export function applicableFields(executor) {
  const spec = EXECUTORS[executor];
  return new Set([...COMMON, ...(spec ? spec.allow : [])]);
}
