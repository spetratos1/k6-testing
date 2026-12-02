#!/usr/bin/env node
// tools/validate-suite.mjs
// Validate a suite file against the documented format (the same lib/config
// checker k6 runs at startup) and print the effective run plan. Node-only — no
// k6, no TFE calls. Exits non-zero and lists every problem if invalid.
//
// Usage: node tools/validate-suite.mjs <suite.json> [--tags a,b] [--plan]

import { readFileSync } from 'node:fs';
import { parseSuite, selectScenarios } from '../lib/config/load.js';
import { validateSuite } from '../lib/config/validate.js';
import { mergeScenario } from '../lib/config/merge.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const tags = (args.find((a) => a.startsWith('--tags=')) || '').split('=')[1]
  || (args.includes('--tags') ? args[args.indexOf('--tags') + 1] : '');
const showPlan = args.includes('--plan');

if (!file) {
  console.error('usage: node tools/validate-suite.mjs <suite.json> [--tags a,b] [--plan]');
  process.exit(2);
}

let suite;
try { suite = parseSuite(readFileSync(file, 'utf8')); } catch (e) {
  console.error(e.message);
  process.exit(2);
}

const { errors, warnings } = validateSuite(suite);
for (const w of warnings) console.log(`warn: ${w}`);
if (errors.length) {
  console.error(`\nINVALID (${errors.length} problem${errors.length === 1 ? '' : 's'}):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`OK: ${file} is a valid suite (${suite.scenarios.length} scenario${suite.scenarios.length === 1 ? '' : 's'}).`);

// Plan preview.
const rows = selectScenarios(suite, tags);
console.log(`\nRun plan${tags ? ` (tags: ${tags})` : ''}:`);
for (const r of rows) {
  const s = suite.scenarios[r.index];
  const eff = mergeScenario(suite.defaults, s);
  let how;
  if (eff.ladder) how = `ladder ${JSON.stringify(eff.ladder.concurrency)}${eff.ladder.returnToBaseline ? ` +return@${eff.ladder.returnToBaseline}` : ''}`;
  else if (eff.k6 && eff.k6.scenarios) how = `k6 workloads: ${Object.keys(eff.k6.scenarios).join(', ')}`;
  else how = `k6 ${(eff.k6 && eff.k6.executor) || 'ramping-vus'}`;
  const mark = r.included ? 'run ' : 'skip';
  console.log(`  [${mark}] ${r.name}  (${eff.script || '?'})  ${how}  — ${r.reason}`);
  if (showPlan && r.included) console.log(`         effective: ${JSON.stringify(eff)}`);
}
