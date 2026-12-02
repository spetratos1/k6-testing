// test/validate.test.mjs — suite validation rules. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSuite } from '../lib/config/validate.js';

// A minimal valid suite builder.
function suite(over = {}) {
  return Object.assign({
    version: 1,
    test: { name: 't' },
    tfe: { address: 'https://tfe.example.internal' },
    defaults: { script: 'scripts/workspace-lifecycle.js', k6: { executor: 'per-vu-iterations', vus: 1, iterations: 1 } },
    scenarios: [{ name: 'smoke' }],
  }, over);
}
const ok = (d) => validateSuite(d).errors;
const hasErr = (errs, needle) => errs.some((e) => e.includes(needle));

test('a minimal well-formed suite validates clean', () => {
  assert.deepEqual(ok(suite()), []);
});

test('version must be 1', () => {
  assert.ok(hasErr(ok(suite({ version: 2 })), 'version'));
});

test('unknown top-level and scenario fields are rejected', () => {
  assert.ok(hasErr(ok(suite({ nope: 1 })), '(root).nope'));
  const s = suite({ scenarios: [{ name: 'x', bogus: true }] });
  assert.ok(hasErr(ok(s), 'bogus'));
});

test('params is an open bag: unknown keys inside it are allowed', () => {
  const s = suite({ scenarios: [{ name: 'x', params: { anything: { deep: [1, 2] } } }] });
  assert.deepEqual(ok(s), []);
});

test('tfe.address must be https', () => {
  assert.ok(hasErr(ok(suite({ tfe: { address: 'http://x' } })), 'tfe.address'));
});

test('duplicate scenario names are rejected', () => {
  const s = suite({ scenarios: [{ name: 'a' }, { name: 'a' }] });
  assert.ok(hasErr(ok(s), 'duplicate'));
});

test('script is required when no defaults.script', () => {
  const s = { version: 1, test: { name: 't' }, tfe: { address: 'https://h' }, scenarios: [{ name: 'a' }] };
  assert.ok(hasErr(ok(s), 'script'));
});

test('configuration: exactly one of url or file', () => {
  const s = suite({ scenarios: [{ name: 'x', configuration: { url: 'https://h/a', file: 'a' } }] });
  assert.ok(hasErr(ok(s), 'exactly one of url or file'));
});

test('k6 and ladder are mutually exclusive on one scenario', () => {
  const s = suite({ scenarios: [{ name: 'x', k6: { executor: 'constant-vus', duration: '1m' }, ladder: { concurrency: [1] } }] });
  assert.ok(hasErr(ok(s), 'mutually exclusive'));
});

test('stages on constant-vus is an error, not ignored', () => {
  const s = suite({ scenarios: [{ name: 'x', k6: { executor: 'constant-vus', duration: '1m', stages: [{ duration: '1m', target: 5 }] } }] });
  assert.ok(hasErr(ok(s), 'stages'));
});

test('constant-vus requires duration (even via defaults merge)', () => {
  const s = suite({ defaults: { script: 'a.js' }, scenarios: [{ name: 'x', k6: { executor: 'constant-vus' } }] });
  assert.ok(hasErr(ok(s), 'duration'));
});

test('a default supplying duration satisfies an entry executor requirement', () => {
  const s = suite({
    defaults: { script: 'a.js', k6: { executor: 'constant-vus', duration: '2m' } },
    scenarios: [{ name: 'x', k6: { vus: 4 } }],
  });
  assert.deepEqual(ok(s), []);
});

test('multi-workload block rejects top-level execution fields and requires per-workload executor', () => {
  const s = suite({ scenarios: [{ name: 'x', k6: { vus: 2, scenarios: { api: { duration: '2m' } } } }] });
  const errs = ok(s);
  assert.ok(hasErr(errs, 'not allowed on a multi-workload'));
  assert.ok(hasErr(errs, 'executor'));
});

test('arrival-rate requires rate/duration/preAllocatedVUs', () => {
  const s = suite({ scenarios: [{ name: 'x', k6: { executor: 'constant-arrival-rate' } }] });
  const errs = ok(s);
  assert.ok(hasErr(errs, 'rate'));
  assert.ok(hasErr(errs, 'preAllocatedVUs'));
});

test('a ladder scenario needs a concurrency array; defaults.concurrency only warns', () => {
  assert.ok(hasErr(ok(suite({ scenarios: [{ name: 'x', ladder: { dwell: '5m' } }] })), 'concurrency'));
  const w = validateSuite(suite({ defaults: { script: 'a.js', ladder: { concurrency: [1, 2] } }, scenarios: [{ name: 'x', ladder: { concurrency: [1, 2] } }] }));
  assert.ok(w.warnings.some((m) => m.includes('normally set per scenario')));
});
