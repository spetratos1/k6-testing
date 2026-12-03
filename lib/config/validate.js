// Format v1 suite validation. Structural checks run on the raw file first;
// effective checks merge defaults so inherited executor requirements count.

import {mergeScenario} from './merge.js';
import {EXECUTORS, COMMON, DEFAULT_SINGLE_EXECUTOR} from './executors.js';

const DUR = /^[0-9]+(ns|us|ms|s|m|h)?$/; // k6 duration ("15m", "90s", "500ms", "30")

const KEYS = {
    suite: ['version', 'test', 'tfe', 'defaults', 'scenarios'],
    test: ['name', 'id_prefix'],
    tfe: ['address', 'token_env', 'run_token_env', 'tls_no_verify'],
    defaults: ['organization', 'project', 'configuration', 'workspace', 'k6', 'ladder', 'script'],
    configuration: ['url', 'file', 'sha256', 'terraform_version', 'run_variables'],
    workspace: ['cleanup'],
    ladder: ['concurrency', 'returnToBaseline', 'dwell', 'gracefulStop', 'abortFailureRate', 'signals', 'observed'],
    scenario: ['name', 'script', 'enabled', 'tags', 'organization', 'project',
        'configuration', 'workspace', 'k6', 'ladder', 'env', 'params'],
    workload: ['executor', 'exec', 'startTime', 'env', 'tags', 'vus', 'iterations',
        'duration', 'maxDuration', 'startVUs', 'stages', 'gracefulStop', 'gracefulRampDown',
        'rate', 'startRate', 'timeUnit', 'preAllocatedVUs', 'maxVUs'],
};

export function validateSuite(d) {
    const errors = [];
    const warnings = [];
    const err = (p, m) => errors.push(`${p}: ${m}`);
    const warn = (p, m) => warnings.push(`${p}: ${m}`);

    const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
    const has = (o, k) => o && Object.prototype.hasOwnProperty.call(o, k);
    const posInt = (v) => Number.isInteger(v) && v >= 1;
    const nonNegInt = (v) => Number.isInteger(v) && v >= 0;
    const isDur = (v) => typeof v === 'string' && DUR.test(v);

    const rejectUnknown = (o, allowed, path) => {
        for (const k of Object.keys(o)) {
            if (!allowed.includes(k)) err(`${path}.${k}`, 'unknown field');
        }
    };

    if (!isObj(d)) {
        err('(root)', 'must be a JSON object');
        return {errors, warnings};
    }
    rejectUnknown(d, KEYS.suite, '(root)');

    // version
    if (!has(d, 'version')) err('version', 'required: must be 1');
    else if (d.version !== 1) err('version', 'must be 1 (this validator targets format version 1)');

    // test
    if (!isObj(d.test)) err('test', 'required object');
    else {
        rejectUnknown(d.test, KEYS.test, 'test');
        if (typeof d.test.name !== 'string' || !d.test.name) err('test.name', 'required non-empty string');
        if (has(d.test, 'id_prefix') && typeof d.test.id_prefix !== 'string') err('test.id_prefix', 'must be a string');
    }

    // tfe
    if (!isObj(d.tfe)) err('tfe', 'required object');
    else {
        rejectUnknown(d.tfe, KEYS.tfe, 'tfe');
        if (typeof d.tfe.address !== 'string' || !/^https:\/\//.test(d.tfe.address)) err('tfe.address', 'required; must start with https://');
        for (const k of ['token_env', 'run_token_env']) {
            if (has(d.tfe, k) && (typeof d.tfe[k] !== 'string' || !d.tfe[k])) err(`tfe.${k}`, 'must be a non-empty string (an env-var name, not a secret)');
        }
        if (has(d.tfe, 'tls_no_verify') && typeof d.tfe.tls_no_verify !== 'boolean') err('tfe.tls_no_verify', 'must be a boolean');
    }

    // defaults (optional)
    if (has(d, 'defaults')) {
        if (!isObj(d.defaults)) err('defaults', 'must be an object');
        else {
            rejectUnknown(d.defaults, KEYS.defaults, 'defaults');
            validateConfiguration(d.defaults.configuration, 'defaults.configuration');
            validateWorkspace(d.defaults.workspace, 'defaults.workspace');
            validateLadderShared(d.defaults.ladder, 'defaults.ladder');
            if (has(d.defaults, 'script') && (typeof d.defaults.script !== 'string' || !d.defaults.script)) err('defaults.script', 'must be a non-empty string');
            for (const k of ['organization', 'project']) {
                if (has(d.defaults, k) && typeof d.defaults[k] !== 'string') err(`defaults.${k}`, 'must be a string');
            }
            // Required fields are checked after merge; a scenario may supply them.
            if (has(d.defaults, 'k6')) validateK6Structure(d.defaults.k6, 'defaults.k6');
        }
    }

    // scenarios
    if (!Array.isArray(d.scenarios) || d.scenarios.length === 0) {
        err('scenarios', 'required: a non-empty array');
        return {errors, warnings};
    }

    const names = new Set();
    d.scenarios.forEach((s, i) => {
        const p = `scenarios[${i}]`;
        if (!isObj(s)) {
            err(p, 'must be an object');
            return;
        }
        rejectUnknown(s, KEYS.scenario, p);

        // name
        if (typeof s.name !== 'string' || !s.name) err(`${p}.name`, 'required non-empty string');
        else {
            if (names.has(s.name)) err(`${p}.name`, `duplicate scenario name "${s.name}" (names must be unique)`);
            names.add(s.name);
        }

        // script: required unless defaults.script is set
        const hasScript = has(s, 'script') || (d.defaults && has(d.defaults, 'script'));
        if (!hasScript) err(`${p}.script`, 'required (no defaults.script to inherit)');
        if (has(s, 'script') && (typeof s.script !== 'string' || !s.script)) err(`${p}.script`, 'must be a non-empty string');

        if (has(s, 'enabled') && typeof s.enabled !== 'boolean') err(`${p}.enabled`, 'must be a boolean');

        if (has(s, 'tags')) {
            if (!Array.isArray(s.tags) || !s.tags.every((t) => typeof t === 'string')) err(`${p}.tags`, 'must be an array of strings');
            else if (new Set(s.tags).size !== s.tags.length) err(`${p}.tags`, 'tags must be unique');
        }

        for (const k of ['organization', 'project']) {
            if (has(s, k) && typeof s[k] !== 'string') err(`${p}.${k}`, 'must be a string');
        }
        validateConfiguration(s.configuration, `${p}.configuration`);
        validateWorkspace(s.workspace, `${p}.workspace`);
        if (has(s, 'env')) validateStringMap(s.env, `${p}.env`);

        // k6 and ladder are alternatives; this check applies only to blocks declared here.
        if (has(s, 'k6') && has(s, 'ladder')) err(p, 'k6 and ladder are mutually exclusive; a scenario is either executor-driven or a ladder');
        if (has(s, 'k6')) validateK6Structure(s.k6, `${p}.k6`);
        if (has(s, 'ladder')) validateLadderScenario(s.ladder, `${p}.ladder`);

        // Pass 2: validate executor requirements or ladder completeness after merge.
        if (typeof s.name === 'string') {
            const eff = mergeScenario(d.defaults, s);
            if (has(eff, 'ladder')) {
                validateEffectiveLadder(eff.ladder, `${p}.ladder`);
            } else {
                validateEffectiveK6(eff.k6, `${p}.k6`);
            }
        }
    });

    // Nested helpers use the result arrays above.

    function validateConfiguration(c, path) {
        if (c === undefined) return;
        if (!isObj(c)) {
            err(path, 'must be an object');
            return;
        }
        rejectUnknown(c, KEYS.configuration, path);
        if (has(c, 'url') && has(c, 'file')) err(path, 'set exactly one of url or file, not both');
        if (has(c, 'url') && (typeof c.url !== 'string' || !/^https:\/\//.test(c.url))) err(`${path}.url`, 'must be an https URL');
        if (has(c, 'file') && (typeof c.file !== 'string' || !c.file)) err(`${path}.file`, 'must be a non-empty path');
        if (has(c, 'sha256') && (typeof c.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(c.sha256))) err(`${path}.sha256`, 'must be a 64-char hex digest');
        if (has(c, 'terraform_version') && typeof c.terraform_version !== 'string') err(`${path}.terraform_version`, 'must be a string');
        if (has(c, 'run_variables')) {
            if (!isObj(c.run_variables)) err(`${path}.run_variables`, 'must be an object');
            else for (const [k, v] of Object.entries(c.run_variables)) {
                if (!['string', 'number', 'boolean'].includes(typeof v)) err(`${path}.run_variables.${k}`, 'values must be string, number, or boolean');
            }
        }
    }

    function validateWorkspace(w, path) {
        if (w === undefined) return;
        if (!isObj(w)) {
            err(path, 'must be an object');
            return;
        }
        rejectUnknown(w, KEYS.workspace, path);
        if (has(w, 'cleanup') && typeof w.cleanup !== 'boolean') err(`${path}.cleanup`, 'must be a boolean');
    }

    function validateStringMap(o, path) {
        if (!isObj(o)) {
            err(path, 'must be an object of strings');
            return;
        }
        for (const [k, v] of Object.entries(o)) if (typeof v !== 'string') err(`${path}.${k}`, 'must be a string');
    }

    // Shared ladder settings; concurrency is normally scenario-owned.
    function validateLadderShared(l, path) {
        if (l === undefined) return;
        if (!isObj(l)) {
            err(path, 'must be an object');
            return;
        }
        rejectUnknown(l, KEYS.ladder, path);
        if (has(l, 'concurrency')) warn(`${path}.concurrency`, 'concurrency is normally set per scenario, not in defaults');
        validateLadderCommon(l, path);
    }

    function validateLadderScenario(l, path) {
        if (!isObj(l)) {
            err(path, 'must be an object');
            return;
        }
        rejectUnknown(l, KEYS.ladder, path);
        validateLadderCommon(l, path);
    }

    function validateLadderCommon(l, path) {
        if (has(l, 'concurrency')) {
            if (!Array.isArray(l.concurrency) || l.concurrency.length === 0 || !l.concurrency.every(posInt)) err(`${path}.concurrency`, 'must be a non-empty array of integers >= 1');
        }
        if (has(l, 'returnToBaseline') && !posInt(l.returnToBaseline)) err(`${path}.returnToBaseline`, 'must be an integer >= 1');
        for (const k of ['dwell', 'gracefulStop']) if (has(l, k) && !isDur(l[k])) err(`${path}.${k}`, 'must be a duration like 15m/90s');
        if (has(l, 'abortFailureRate') && !(typeof l.abortFailureRate === 'number' && l.abortFailureRate >= 0 && l.abortFailureRate <= 1)) err(`${path}.abortFailureRate`, 'must be a number between 0 and 1');
        if (has(l, 'signals') && !isObj(l.signals)) err(`${path}.signals`, 'must be an object');
        if (has(l, 'observed') && !isObj(l.observed)) err(`${path}.observed`, 'must be an object');
    }

    // Ladder scenarios need a concurrency array after merge.
    function validateEffectiveLadder(l, path) {
        if (!isObj(l) || !Array.isArray(l.concurrency) || l.concurrency.length === 0) err(path, 'a ladder scenario needs a non-empty concurrency array');
    }

    // Check single vs. named-workload k6 shape.
    function validateK6Structure(k6, path) {
        if (!isObj(k6)) {
            err(path, 'must be an object');
            return;
        }
        if (has(k6, 'scenarios')) {
            // Multi form: only `scenarios` allowed at the top.
            for (const k of Object.keys(k6)) if (k !== 'scenarios') err(`${path}.${k}`, 'not allowed on a multi-workload k6 block; put it inside a named workload');
            if (!isObj(k6.scenarios) || Object.keys(k6.scenarios).length === 0) {
                err(`${path}.scenarios`, 'must be a non-empty object of named workloads');
                return;
            }
            for (const [name, wl] of Object.entries(k6.scenarios)) {
                const wp = `${path}.scenarios.${name}`;
                if (!isObj(wl)) {
                    err(wp, 'must be an object');
                    continue;
                }
                rejectUnknown(wl, KEYS.workload, wp);
                if (!has(wl, 'executor')) err(`${wp}.executor`, 'required for each workload in the multi-workload form');
            }
        } else {
            rejectUnknown(k6, KEYS.workload.filter((k) => k !== 'startTime'), path); // startTime is a named-workload field
        }
    }

    // Apply executor rules to the effective k6 block.
    function validateEffectiveK6(k6, path) {
        if (k6 === undefined) return; // no executor block: the script's own options apply
        if (!isObj(k6)) return;       // structure already reported
        if (has(k6, 'scenarios')) {
            for (const [name, wl] of Object.entries(k6.scenarios)) validateExecutorFields(wl, `${path}.scenarios.${name}`, true);
        } else {
            validateExecutorFields(k6, path, false);
        }
    }

    function validateExecutorFields(block, path, isWorkload) {
        if (!isObj(block)) return;
        const name = block.executor || (isWorkload ? undefined : DEFAULT_SINGLE_EXECUTOR);
        if (isWorkload && !name) return; // already flagged missing executor
        const spec = EXECUTORS[name];
        if (!spec) {
            err(`${path}.executor`, `unknown executor "${name}"`);
            return;
        }

        const allowed = new Set([...COMMON, ...spec.allow]);
        if (isWorkload) allowed.add('startTime');
        for (const k of Object.keys(block)) {
            if (!KEYS.workload.includes(k)) continue;          // unknown handled elsewhere
            if (!allowed.has(k)) err(`${path}.${k}`, `not valid for executor "${name}"`);
        }
        for (const r of spec.require) {
            if (!has(block, r)) err(`${path}.${r}`, `required for executor "${name}"`);
        }

        // Field types.
        for (const k of ['vus', 'iterations', 'preAllocatedVUs', 'maxVUs', 'rate']) {
            if (has(block, k) && !posInt(block[k])) err(`${path}.${k}`, 'must be an integer >= 1');
        }
        for (const k of ['startVUs', 'startRate']) {
            if (has(block, k) && !nonNegInt(block[k])) err(`${path}.${k}`, 'must be an integer >= 0');
        }
        for (const k of ['duration', 'maxDuration', 'gracefulStop', 'gracefulRampDown', 'timeUnit', 'startTime']) {
            if (has(block, k) && !isDur(block[k])) err(`${path}.${k}`, 'must be a duration like 2m/30s');
        }
        if (has(block, 'stages')) {
            if (!Array.isArray(block.stages) || block.stages.length === 0) err(`${path}.stages`, 'must be a non-empty array');
            else block.stages.forEach((st, i) => {
                if (!isObj(st) || !isDur(st.duration) || !Number.isInteger(st.target) || st.target < 0) err(`${path}.stages[${i}]`, 'must be { duration: <dur>, target: <int >= 0> }');
            });
        }
        if (has(block, 'exec') && (typeof block.exec !== 'string' || !block.exec)) err(`${path}.exec`, 'must be a non-empty string');
        if (has(block, 'tags')) validateStringMap(block.tags, `${path}.tags`);
        if (has(block, 'env')) validateStringMap(block.env, `${path}.env`);
    }

    return {errors, warnings};
}
