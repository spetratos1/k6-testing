// test/merge.test.mjs — the merge rules (format §4.3/§4.4). Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeScenario, mergeConfiguration, mergeK6 } from '../lib/config/merge.js';

test('scalars: entry overrides default, otherwise inherits', () => {
  const eff = mergeScenario(
    { organization: 'def-org', project: 'Default', script: 'a.js' },
    { name: 's', organization: 'entry-org' },
  );
  assert.equal(eff.organization, 'entry-org');
  assert.equal(eff.project, 'Default');
  assert.equal(eff.script, 'a.js');
});

test('run_variables merge field-by-field; terraform_version is independent of source', () => {
  const c = mergeConfiguration(
    { url: 'https://h/a.tgz', sha256: 'a'.repeat(64), terraform_version: '1.9.0', run_variables: { mock_count: 50 } },
    { run_variables: { provider_count: 4 } },
  );
  assert.deepEqual(c.run_variables, { mock_count: 50, provider_count: 4 });
  assert.equal(c.terraform_version, '1.9.0'); // inherited, source untouched
  assert.equal(c.url, 'https://h/a.tgz');
});

test('configuration source is replaced as a unit: a new url drops the inherited sha256', () => {
  const c = mergeConfiguration(
    { url: 'https://h/a.tgz', sha256: 'a'.repeat(64), terraform_version: '1.9.0' },
    { url: 'https://h/b.tgz' },
  );
  assert.equal(c.url, 'https://h/b.tgz');
  assert.equal(c.sha256, undefined);          // NOT inherited onto a different archive
  assert.equal(c.terraform_version, '1.9.0'); // still inherited (independent)
});

test('sha256 is optional and may come with the entry source', () => {
  const c = mergeConfiguration(
    { file: 'a.tgz' },
    { url: 'https://h/b.tgz', sha256: 'b'.repeat(64) },
  );
  assert.equal(c.url, 'https://h/b.tgz');
  assert.equal(c.file, undefined); // old source gone
  assert.equal(c.sha256, 'b'.repeat(64));
});

test('k6 inherits unconditionally for a non-ladder scenario (smoke pattern)', () => {
  const eff = mergeScenario(
    { k6: { executor: 'per-vu-iterations', vus: 1, iterations: 1 } },
    { name: 'smoke' },
  );
  assert.deepEqual(eff.k6, { executor: 'per-vu-iterations', vus: 1, iterations: 1 });
});

test('single-form k6 merges field-by-field; entry wins', () => {
  const merged = mergeK6({ executor: 'per-vu-iterations', vus: 1, iterations: 1 }, { vus: 4 });
  assert.deepEqual(merged, { executor: 'per-vu-iterations', vus: 4, iterations: 1 });
});

test('multi-workload k6 replaces the default block as a unit', () => {
  const merged = mergeK6(
    { executor: 'per-vu-iterations', vus: 1 },
    { scenarios: { api: { executor: 'constant-vus', duration: '2m' } } },
  );
  assert.deepEqual(merged, { scenarios: { api: { executor: 'constant-vus', duration: '2m' } } });
  assert.equal(merged.vus, undefined); // default single-form fields not carried over
});

test('ladder inherits conditionally: no ladder on a non-ladder scenario', () => {
  const eff = mergeScenario(
    { ladder: { dwell: '15m', gracefulStop: '5m', abortFailureRate: 0.2 }, k6: { executor: 'per-vu-iterations' } },
    { name: 'smoke' },
  );
  assert.equal(eff.ladder, undefined);                 // not turned into a ladder
  assert.deepEqual(eff.k6, { executor: 'per-vu-iterations' });
});

test('ladder scenario merges shared defaults with its own concurrency, and omits k6', () => {
  const eff = mergeScenario(
    { ladder: { dwell: '15m', gracefulStop: '5m', abortFailureRate: 0.2 }, k6: { executor: 'per-vu-iterations' } },
    { name: 'cap', ladder: { concurrency: [1, 2, 4, 8], returnToBaseline: 2 } },
  );
  assert.deepEqual(eff.ladder, { dwell: '15m', gracefulStop: '5m', abortFailureRate: 0.2, concurrency: [1, 2, 4, 8], returnToBaseline: 2 });
  assert.equal(eff.k6, undefined); // ladder-driven: executor block not materialized
});

test('switching executor drops inherited fields that no longer apply (soak pattern)', () => {
  const merged = mergeK6(
    { executor: 'per-vu-iterations', vus: 1, iterations: 1, maxDuration: '20m' },
    { executor: 'constant-vus', vus: 8, duration: '45m', gracefulStop: '10m' },
  );
  assert.deepEqual(merged, { executor: 'constant-vus', vus: 8, duration: '45m', gracefulStop: '10m' });
  assert.equal(merged.iterations, undefined); // inherited, not valid for constant-vus
  assert.equal(merged.maxDuration, undefined);
});

test('a field the ENTRY sets wrongly is kept (so the validator can flag it)', () => {
  const merged = mergeK6(
    { executor: 'per-vu-iterations', vus: 1 },
    { executor: 'constant-vus', duration: '1m', stages: [{ duration: '1m', target: 5 }] },
  );
  assert.ok('stages' in merged); // entry-set; merge keeps it, validate rejects it
});

test('entry ladder settings override shared defaults', () => {
  const eff = mergeScenario(
    { ladder: { dwell: '15m', abortFailureRate: 0.2 } },
    { name: 'cap', ladder: { concurrency: [1, 2], dwell: '5m' } },
  );
  assert.equal(eff.ladder.dwell, '5m');            // entry wins
  assert.equal(eff.ladder.abortFailureRate, 0.2);  // shared default kept
});
