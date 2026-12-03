// One executor table is shared by merge and validation so applicability rules
// stay consistent.

// Fields valid for every executor.
export const COMMON = ['executor', 'exec', 'startTime', 'env', 'tags', 'gracefulStop'];

export const EXECUTORS = {
    'per-vu-iterations': {allow: ['vus', 'iterations', 'maxDuration'], require: []},
    'shared-iterations': {allow: ['vus', 'iterations', 'maxDuration'], require: []},
    'constant-vus': {allow: ['vus', 'duration'], require: ['duration']},
    'ramping-vus': {allow: ['startVUs', 'stages', 'gracefulRampDown'], require: ['stages']},
    'constant-arrival-rate': {
        allow: ['rate', 'timeUnit', 'duration', 'preAllocatedVUs', 'maxVUs'],
        require: ['rate', 'duration', 'preAllocatedVUs']
    },
    'ramping-arrival-rate': {
        allow: ['startRate', 'timeUnit', 'stages', 'preAllocatedVUs', 'maxVUs'],
        require: ['stages', 'preAllocatedVUs']
    },
};

// single-form default, per the format
export const DEFAULT_SINGLE_EXECUTOR = 'ramping-vus';

// Scheduling fields that cannot be inherited across an executor switch.
export const EXEC_ONLY_FIELDS = ['vus', 'iterations', 'duration', 'maxDuration',
    'startVUs', 'stages', 'gracefulRampDown', 'rate', 'startRate', 'timeUnit',
    'preAllocatedVUs', 'maxVUs'];

export function applicableFields(executor) {
    const spec = EXECUTORS[executor];
    return new Set([...COMMON, ...(spec ? spec.allow : [])]);
}
