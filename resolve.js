// resolve.js  (k6, run by run.sh — not a load generator)
// Validate the suite, compute the run id, and hand run.sh the facts it needs
// without making it parse JSON. Writes a few flat files under results/ (which
// run.sh created), keyed by RUN_HEX so concurrent runs don't clash:
//
//   results/_run-<hex>.env          SUITE_ID, RESULT_ROOT
//   results/_plan-<hex>.tsv         one row per runnable scenario: name<TAB>type<TAB>script
//   results/_scn-<hex>-<name>.env   that scenario's config archive source
//   results/_validation-<hex>.json  written (and the run aborted) if the suite is invalid
//
// Files are flat on purpose: k6 can't create directories from handleSummary, and
// run.sh makes the per-scenario result directories itself.
//
// Env: SUITE_FILE, RUN_HEX (4 hex chars from run.sh), TAGS (optional).

import exec from 'k6/execution';
import { parseSuite, makeSuiteId, selectScenarios } from './lib/config/load.js';
import { validateSuite } from './lib/config/validate.js';
import { mergeScenario } from './lib/config/merge.js';

const SUITE_FILE = __ENV.SUITE_FILE;
const RUN_HEX = __ENV.RUN_HEX || (Date.now() % 65536).toString(16).padStart(4, '0');
const TAGS = __ENV.TAGS || '';

const suite = parseSuite(open(SUITE_FILE));
const { errors, warnings } = validateSuite(suite);
const SUITE_ID = makeSuiteId(suite && suite.test && suite.test.id_prefix, new Date(), RUN_HEX);

export const options = { vus: 1, iterations: 1 };

export default function () {
  for (const w of warnings) console.log(`warn:  ${w}`);
  if (errors.length) {
    for (const e of errors) console.log(`error: ${e}`);
    exec.test.abort(`invalid suite: ${errors.length} problem(s)`);
  }
}

export function handleSummary() {
  const out = {};
  out[`results/_validation-${RUN_HEX}.json`] = JSON.stringify({ ok: errors.length === 0, errors, warnings }, null, 2);
  if (errors.length) return out; // run.sh will print the validation file and stop

  const runnable = selectScenarios(suite, TAGS).filter((r) => r.included);
  const planLines = [];
  for (const row of runnable) {
    const s = suite.scenarios[row.index];
    const eff = mergeScenario(suite.defaults, s);
    const cfg = eff.configuration || {};
    const lad = eff.ladder || {};
    planLines.push([s.name, eff.ladder ? 'ladder' : 'exec', eff.script || ''].join('\t'));
    out[`results/_scn-${RUN_HEX}-${s.name}.env`] = [
      `CONFIG_URL=${shq(cfg.url)}`,
      `CONFIG_FILE=${shq(cfg.file)}`,
      `CONFIG_SHA256=${shq(cfg.sha256)}`,
      `CONFIG_PRESENT=${cfg.url || cfg.file ? 1 : 0}`,
      `LADDER_CONCURRENCY=${shq(Array.isArray(lad.concurrency) ? lad.concurrency.join(' ') : '')}`,
      `LADDER_RETURN=${shq(lad.returnToBaseline != null ? String(lad.returnToBaseline) : '')}`,
      '',
    ].join('\n');
  }

  out[`results/_plan-${RUN_HEX}.tsv`] = planLines.join('\n') + '\n';
  out[`results/_run-${RUN_HEX}.env`] = [
    `SUITE_ID=${shq(SUITE_ID)}`,
    `RESULT_ROOT=${shq(`results/${SUITE_ID}`)}`,
    `RUNNABLE_COUNT=${runnable.length}`,
    '',
  ].join('\n');
  out.stdout = `resolve: ${SUITE_ID} — ${runnable.length} runnable scenario(s)\n`;
  return out;
}

// Single-quote a value for safe `source` in bash.
function shq(v) {
  if (v == null) return "''";
  return `'${String(v).replace(/'/g, `'\\''`)}'`;
}
