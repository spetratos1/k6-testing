// Config unit tests for merge and validation; run with:
// k6 run tests/config_test.js

import exec from 'k6/execution';
import {mergeScenario, mergeConfiguration, mergeK6} from '../lib/config/merge.js';
import {validateSuite} from '../lib/config/validate.js';

let passed = 0;
let failed = 0;

function check(name, cond) {
    if (cond) {
        passed += 1;
    } else {
        failed += 1;
        console.log(`FAIL: ${name}`);
    }
}

function eqJSON(name, got, want) {
    check(`${name}`, JSON.stringify(got) === JSON.stringify(want));
}

// Merge behavior
function mergeTests() {
    eqJSON('scalars: entry overrides, else inherits',
        (() => {
            const e = mergeScenario({organization: 'def', project: 'P', script: 'a.js'}, {
                name: 's',
                organization: 'ent'
            });
            return [e.organization, e.project, e.script];
        })(),
        ['ent', 'P', 'a.js']);

    eqJSON('run_variables merge; terraform_version independent of source',
        (() => {
            const c = mergeConfiguration({
                url: 'https://h/a',
                sha256: 'a'.repeat(64),
                terraform_version: '1.9.0',
                run_variables: {mock_count: 50}
            }, {run_variables: {provider_count: 4}});
            return [c.run_variables, c.terraform_version, c.url];
        })(),
        [{mock_count: 50, provider_count: 4}, '1.9.0', 'https://h/a']);

    const newSrc = mergeConfiguration({
        url: 'https://h/a',
        sha256: 'a'.repeat(64),
        terraform_version: '1.9.0'
    }, {url: 'https://h/b'});
    check('new url drops inherited sha256', newSrc.sha256 === undefined && newSrc.url === 'https://h/b');
    check('new url keeps independent terraform_version', newSrc.terraform_version === '1.9.0');

    const optSha = mergeConfiguration({file: 'a.tgz'}, {url: 'https://h/b', sha256: 'b'.repeat(64)});
    check('sha256 optional, travels with the entry source', optSha.url === 'https://h/b' && optSha.file === undefined && optSha.sha256 === 'b'.repeat(64));

    eqJSON('k6 inherits unconditionally for a non-ladder scenario',
        mergeScenario({k6: {executor: 'per-vu-iterations', vus: 1, iterations: 1}}, {name: 'smoke'}).k6,
        {executor: 'per-vu-iterations', vus: 1, iterations: 1});

    eqJSON('single-form k6 merges field-by-field',
        mergeK6({executor: 'per-vu-iterations', vus: 1, iterations: 1}, {vus: 4}),
        {executor: 'per-vu-iterations', vus: 4, iterations: 1});

    eqJSON('multi-workload k6 replaces default as a unit',
        mergeK6({executor: 'per-vu-iterations', vus: 1}, {
            scenarios: {
                api: {
                    executor: 'constant-vus',
                    duration: '2m'
                }
            }
        }),
        {scenarios: {api: {executor: 'constant-vus', duration: '2m'}}});

    check('ladder inherits conditionally: none on a non-ladder scenario',
        mergeScenario({
            ladder: {dwell: '15m'},
            k6: {executor: 'per-vu-iterations'}
        }, {name: 'smoke'}).ladder === undefined);

    eqJSON('ladder scenario merges shared defaults + own concurrency, omits k6',
        (() => {
            const e = mergeScenario({
                ladder: {dwell: '15m', abortFailureRate: 0.2},
                k6: {executor: 'per-vu-iterations'}
            }, {name: 'cap', ladder: {concurrency: [1, 2, 4, 8], returnToBaseline: 2}});
            return [e.ladder, e.k6];
        })(),
        [{dwell: '15m', abortFailureRate: 0.2, concurrency: [1, 2, 4, 8], returnToBaseline: 2}, undefined]);

    eqJSON('switching executor drops inherited inapplicable fields (soak pattern)',
        mergeK6({executor: 'per-vu-iterations', vus: 1, iterations: 1, maxDuration: '20m'}, {
            executor: 'constant-vus',
            vus: 8,
            duration: '45m',
            gracefulStop: '10m'
        }),
        {executor: 'constant-vus', vus: 8, duration: '45m', gracefulStop: '10m'});

    check('entry-set wrong field is kept for the validator to flag',
        'stages' in mergeK6({executor: 'per-vu-iterations', vus: 1}, {
            executor: 'constant-vus',
            duration: '1m',
            stages: [{duration: '1m', target: 5}]
        }));
}

// Validation behavior
function suite(over) {
    return Object.assign({
        version: 1,
        test: {name: 't'},
        tfe: {address: 'https://tfe.example.internal'},
        defaults: {
            script: 'scripts/workspace-lifecycle.js',
            k6: {executor: 'per-vu-iterations', vus: 1, iterations: 1}
        },
        scenarios: [{name: 'smoke'}],
    }, over || {});
}

const errs = (d) => validateSuite(d).errors;
const hit = (es, needle) => es.some((e) => e.indexOf(needle) >= 0);

function validateTests() {
    check('minimal suite is valid', errs(suite()).length === 0);
    check('version must be 1', hit(errs(suite({version: 2})), 'version'));
    check('unknown top-level field rejected', hit(errs(suite({nope: 1})), '(root).nope'));
    check('unknown scenario field rejected', hit(errs(suite({scenarios: [{name: 'x', bogus: true}]})), 'bogus'));
    check('params is an open bag', errs(suite({
        scenarios: [{
            name: 'x',
            params: {anything: {deep: [1]}}
        }]
    })).length === 0);
    check('tfe.address must be https', hit(errs(suite({tfe: {address: 'http://x'}})), 'tfe.address'));
    check('duplicate scenario names rejected', hit(errs(suite({scenarios: [{name: 'a'}, {name: 'a'}]})), 'duplicate'));
    check('script required when no defaults.script', hit(errs({
        version: 1,
        test: {name: 't'},
        tfe: {address: 'https://h'},
        scenarios: [{name: 'a'}]
    }), 'script'));
    check('configuration: exactly one of url/file', hit(errs(suite({
        scenarios: [{
            name: 'x',
            configuration: {url: 'https://h/a', file: 'a'}
        }]
    })), 'exactly one'));
    check('k6 and ladder mutually exclusive', hit(errs(suite({
        scenarios: [{
            name: 'x',
            k6: {executor: 'constant-vus', duration: '1m'},
            ladder: {concurrency: [1]}
        }]
    })), 'mutually exclusive'));
    check('stages on constant-vus is an error', hit(errs(suite({
        scenarios: [{
            name: 'x',
            k6: {executor: 'constant-vus', duration: '1m', stages: [{duration: '1m', target: 5}]}
        }]
    })), 'stages'));
    check('constant-vus requires duration (via defaults merge too)', hit(errs(suite({
        defaults: {script: 'a.js'},
        scenarios: [{name: 'x', k6: {executor: 'constant-vus'}}]
    })), 'duration'));
    check('default-supplied duration satisfies entry executor', errs(suite({
        defaults: {
            script: 'a.js',
            k6: {executor: 'constant-vus', duration: '2m'}
        }, scenarios: [{name: 'x', k6: {vus: 4}}]
    })).length === 0);
    check('multi-workload rejects top-level exec fields + requires per-workload executor', (() => {
        const e = errs(suite({scenarios: [{name: 'x', k6: {vus: 2, scenarios: {api: {duration: '2m'}}}}]}));
        return hit(e, 'not allowed on a multi-workload') && hit(e, 'executor');
    })());
    check('arrival-rate requires rate/duration/preAllocatedVUs', (() => {
        const e = errs(suite({scenarios: [{name: 'x', k6: {executor: 'constant-arrival-rate'}}]}));
        return hit(e, 'rate') && hit(e, 'preAllocatedVUs');
    })());
    check('ladder scenario needs concurrency', hit(errs(suite({
        scenarios: [{
            name: 'x',
            ladder: {dwell: '5m'}
        }]
    })), 'concurrency'));
    check('defaults.ladder.concurrency only warns', validateSuite(suite({
        defaults: {
            script: 'a.js',
            ladder: {concurrency: [1, 2]}
        }, scenarios: [{name: 'x', ladder: {concurrency: [1, 2]}}]
    })).warnings.some((m) => m.indexOf('normally set per scenario') >= 0));
}

export const options = {vus: 1, iterations: 1};

export default function () {
    mergeTests();
    validateTests();
    console.log(`config tests: ${passed} passed, ${failed} failed`);
    if (failed) exec.test.abort(`${failed} test(s) failed`);
}
