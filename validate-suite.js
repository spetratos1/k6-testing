// validate-suite.js  (k6)
// Validate a suite file against the format and print the run plan — offline, no
// TFE, no network. The same lib/config/validate check runs inside the workload
// scripts whenever a suite is loaded; this is the standalone way to run it.
//
//   k6 run validate-suite.js -e SUITE_FILE=config/examples/nightly-checks.json
//   k6 run validate-suite.js -e SUITE_FILE=my-suite.json -e TAGS=nightly
//
// Exits non-zero (k6 abort) and lists every problem if the suite is invalid.

import exec from 'k6/execution';
import { parseSuite, selectScenarios } from './lib/config/load.js';
import { validateSuite } from './lib/config/validate.js';
import { mergeScenario } from './lib/config/merge.js';

const SUITE_FILE = __ENV.SUITE_FILE || 'config/examples/nightly-checks.json';
const TAGS = __ENV.TAGS || '';

const suite = parseSuite(open(SUITE_FILE));
const { errors, warnings } = validateSuite(suite);

export const options = { vus: 1, iterations: 1 };

export default function () {
  for (const w of warnings) console.log(`warn:  ${w}`);

  if (errors.length) {
    for (const e of errors) console.log(`error: ${e}`);
    exec.test.abort(`INVALID: ${errors.length} problem(s) in ${SUITE_FILE}`);
    return;
  }

  console.log(`OK: ${SUITE_FILE} is a valid suite (${suite.scenarios.length} scenario(s))`);
  console.log(`run plan${TAGS ? ` (tags: ${TAGS})` : ''}:`);
  for (const r of selectScenarios(suite, TAGS)) {
    const eff = mergeScenario(suite.defaults, suite.scenarios[r.index]);
    let how;
    if (eff.ladder) how = `ladder ${JSON.stringify(eff.ladder.concurrency)}${eff.ladder.returnToBaseline ? ` +return@${eff.ladder.returnToBaseline}` : ''}`;
    else if (eff.k6 && eff.k6.scenarios) how = `k6 workloads: ${Object.keys(eff.k6.scenarios).join(', ')}`;
    else how = `k6 ${(eff.k6 && eff.k6.executor) || 'ramping-vus'}`;
    console.log(`  [${r.included ? 'run ' : 'skip'}] ${r.name}  (${eff.script || '?'})  ${how}  — ${r.reason}`);
  }
}
