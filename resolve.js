// resolve.js  (k6 init/report step — not a load generator)
// Validate the suite, compute the suite id, merge defaults into every scenario,
// and emit everything the bash orchestrator needs to run the suite without
// parsing JSON itself:
//
//   results/.plan-<RUN_HEX>.env        SUITE_ID (bash sources this to find the run)
//   results/<suite_id>/plan.tsv        one line per RUNNABLE scenario
//   results/<suite_id>/<name>/effective.json   merged scenario + test + tfe
//   results/<suite_id>/<name>/fetch.env        config archive url/file/sha256
//   results/<suite_id>/suite.input.json        a copy of the input suite
//
// On any validation error it writes results/.plan-<RUN_HEX>.validation.json and
// aborts (non-zero exit) so run.sh stops before touching TFE.
//
// Env: SUITE_FILE (path), RUN_HEX (4 hex chars from the wrapper), TAGS (optional).

import exec from 'k6/execution';
import { parseSuite, makeSuiteId, selectScenarios } from './lib/config/load.js';
import { validateSuite } from './lib/config/validate.js';
import { mergeScenario } from './lib/config/merge.js';

const SUITE_FILE = __ENV.SUITE_FILE || './config/examples/nightly-checks.json';
const RUN_HEX = __ENV.RUN_HEX || (Date.now() % 65536).toString(16).padStart(4, '0');
const TAGS = __ENV.TAGS || '';

const raw = open(SUITE_FILE);
const suite = parseSuite(raw);
const { errors, warnings } = validateSuite(suite);

const SUITE_ID = makeSuiteId(suite && suite.test && suite.test.id_prefix, new Date(), RUN_HEX);
const ROOT = `results/${SUITE_ID}`;

export const options = { vus: 1, iterations: 1 };

export default function () {
  for (const w of warnings) console.log(JSON.stringify({ ev: 'validate_warn', msg: w }));
  for (const e of errors) console.log(JSON.stringify({ ev: 'validate_error', msg: e }));
  if (errors.length > 0) exec.test.abort(`invalid suite: ${errors.length} error(s)`);
}

function fetchEnv(cfg) {
  const url = (cfg && cfg.url) || '';
  const file = (cfg && cfg.file) || '';
  const sha = (cfg && cfg.sha256) || '';
  return [
    `CONFIG_URL="${url}"`,
    `CONFIG_FILE="${file}"`,
    `CONFIG_SHA256="${sha}"`,
    `CONFIG_PRESENT="${url || file ? '1' : '0'}"`,
    '',
  ].join('\n');
}

export function handleSummary() {
  const out = {};

  // Always record the validation outcome under a hex-keyed path the wrapper knows.
  const validation = { ok: errors.length === 0, suite_file: SUITE_FILE, errors, warnings };
  out[`results/.plan-${RUN_HEX}.validation.json`] = JSON.stringify(validation, null, 2);

  if (errors.length > 0) {
    out.stdout = `resolve: INVALID suite — ${errors.length} error(s). See results/.plan-${RUN_HEX}.validation.json\n`;
    return out;
  }

  const rows = selectScenarios(suite, TAGS);
  const planLines = [];
  for (const row of rows) {
    if (!row.included) continue;
    const s = suite.scenarios[row.index];
    const eff = mergeScenario(suite.defaults, s);
    const dir = `${ROOT}/${s.name}`;

    const effective = { suite_id: SUITE_ID, test: suite.test, tfe: suite.tfe, scenario: eff };
    out[`${dir}/effective.json`] = JSON.stringify(effective, null, 2);
    out[`${dir}/fetch.env`] = fetchEnv(eff.configuration);

    const type = eff.ladder ? 'ladder' : 'exec';
    const script = eff.script || '';
    const conc = eff.ladder && Array.isArray(eff.ladder.concurrency) ? eff.ladder.concurrency.join(',') : '-';
    const rtb = eff.ladder && eff.ladder.returnToBaseline != null ? String(eff.ladder.returnToBaseline) : '-';
    // columns: index  name  type  script  concurrency  returnToBaseline
    planLines.push([row.index, s.name, type, script, conc, rtb].join('\t'));
  }

  out[`${ROOT}/plan.tsv`] = planLines.join('\n') + '\n';
  out[`${ROOT}/suite.input.json`] = JSON.stringify(suite, null, 2);
  out[`results/.plan-${RUN_HEX}.env`] = [
    `SUITE_ID="${SUITE_ID}"`,
    `RESULT_ROOT="${ROOT}"`,
    `RUNNABLE_COUNT="${planLines.length}"`,
    '',
  ].join('\n');

  out.stdout = `resolve: ${SUITE_ID} — ${planLines.length} scenario(s) to run`
    + (warnings.length ? `, ${warnings.length} warning(s)` : '') + '\n';
  return out;
}
