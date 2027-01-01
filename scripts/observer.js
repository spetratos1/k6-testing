// scripts/observer.js  (k6, run by run.sh alongside a ladder step)
// Achieved-concurrency observer. A single VU samples, at a fixed interval for the
// span of one ladder step, how many runs are actually executing, and writes
// observe-<label>.json. This is the cross-check that a step held the concurrency
// it targeted: if a step drives for 8 but the server only ever executes 4 runs at
// once, the target was never reached and that step's latency/throughput describe
// a half-full system, not a saturated one.
//
// Two ways to count, by mode:
//   admin — cluster-wide, via the site-admin runs API (self-managed TFE; needs a
//           site-admin token named in tfe.admin_token_env). Captures every
//           tenant's load on a shared cluster, which is what a capacity test of
//           shared infrastructure wants.
//   org   — this framework's own runs only, found by workspace-name prefix via
//           the org API. The only option on HCP Terraform, where the admin API
//           isn't exposed; also correct on a single-tenant TFE where this
//           framework is the sole load.
//   auto  — probe admin once; use it if it answers, else fall back to org.
//
// The sampling window defaults to the step's dwell + gracefulStop, so it keeps
// counting while in-flight runs drain (that is when they are actually executing).
//
// Env: SUITE_FILE, SCENARIO_NAME, SUITE_ID, STEP_LABEL, STEP (target concurrency),
// RESULT_DIR, OBSERVE_MODE (auto), OBSERVE_INTERVAL (2s), OBSERVE_SECONDS
// (overrides the derived window).

import exec from 'k6/execution';
import { sleep } from 'k6';
import { Trend } from 'k6/metrics';
import { parseSuite } from '../lib/config/load.js';
import { mergeScenario } from '../lib/config/merge.js';
import { TFEClient } from '../lib/tfe.js';
import { parseDurationSeconds, workspacePrefix } from '../lib/util.js';
import { EXECUTING_STATES, observedStats, achievedRatio } from '../lib/observe.js';

const SUITE_FILE = __ENV.SUITE_FILE || 'config/examples/ladder.json';
const suite = parseSuite(open(SUITE_FILE));
const scenarios = suite.scenarios || [];
const rawScenario = (__ENV.SCENARIO_NAME ? scenarios.find((s) => s.name === __ENV.SCENARIO_NAME) : scenarios[0]) || null;
const EFF = rawScenario ? mergeScenario(suite.defaults, rawScenario) : null;
const NAME = EFF ? EFF.name : (__ENV.SCENARIO_NAME || 'scenario');
const SUITE_ID = __ENV.SUITE_ID || (suite.test && suite.test.id_prefix) || 'latest';
const STEP_LABEL = __ENV.STEP_LABEL || 'step';
const STEP = (__ENV.STEP != null && __ENV.STEP !== '') ? Number(__ENV.STEP) : null;
const MODE_REQ = (__ENV.OBSERVE_MODE || 'auto').toLowerCase();
const INTERVAL_S = parseDurationSeconds(__ENV.OBSERVE_INTERVAL || '2s');
const PREFIX = EFF ? workspacePrefix(SUITE_ID, NAME) : null;

// Derived window: dwell + gracefulStop, so sampling continues through the drain.
const ladder = (EFF && EFF.ladder) || {};
const derivedWindow = parseDurationSeconds(ladder.dwell || '60s') + parseDurationSeconds(ladder.gracefulStop || '0s');
const WINDOW_S = __ENV.OBSERVE_SECONDS ? parseDurationSeconds(__ENV.OBSERVE_SECONDS) : derivedWindow;
const OBSERVE_PATH = __ENV.RESULT_DIR ? `${__ENV.RESULT_DIR}/observe-${STEP_LABEL}.json` : `${NAME}-observe-${STEP_LABEL}.json`;

const client = EFF ? new TFEClient({
  address: suite.tfe && suite.tfe.address,
  tokenEnv: (suite.tfe && suite.tfe.token_env) || 'TFE_TOKEN',
  adminTokenEnv: suite.tfe && suite.tfe.admin_token_env,
}) : null;

const observedTrend = new Trend('observed_concurrency');
const samples = [];
let modeUsed = null;

export const options = {
  scenarios: { observer: { executor: 'constant-vus', vus: 1, duration: `${Math.max(1, Math.round(WINDOW_S))}s`, gracefulStop: '5s' } },
  insecureSkipTLSVerify: !!(suite.tfe && suite.tfe.tls_no_verify),
  // The observer's own API calls shouldn't fail the run; it's a passive probe.
  thresholds: {},
};

function sampleOnce() {
  if (modeUsed === 'admin') {
    const r = client.adminExecutingCount(EXECUTING_STATES);
    if (r.ok) record(r.count);
  } else if (modeUsed === 'org') {
    const r = client.orgExecutingCount(EFF.organization, PREFIX, EXECUTING_STATES);
    if (r.ok) record(r.count);
  }
}

function record(n) { samples.push(n); observedTrend.add(n); }

export default function () {
  if (!EFF || !client) { exec.test.abort('observer: no scenario/config'); return; }

  // Resolve the mode once, on the first iteration.
  if (modeUsed == null) {
    if (MODE_REQ === 'admin' || MODE_REQ === 'auto') {
      const probe = client.adminExecutingCount(EXECUTING_STATES);
      if (probe.ok) { modeUsed = 'admin'; record(probe.count); sleep(INTERVAL_S); return; }
      modeUsed = (MODE_REQ === 'admin') ? 'admin_unavailable' : 'org';
    } else {
      modeUsed = 'org';
    }
  }

  sampleOnce();
  sleep(INTERVAL_S);
}

export function handleSummary() {
  const stats = observedStats(samples);
  const out = {
    scenario: NAME,
    step: STEP_LABEL,
    step_concurrency: STEP,
    mode: modeUsed || (MODE_REQ === 'org' ? 'org' : MODE_REQ),
    requested_mode: MODE_REQ,
    interval_seconds: INTERVAL_S,
    window_seconds: WINDOW_S,
    executing_states: EXECUTING_STATES,
    stats,
    achieved_ratio: achievedRatio(STEP, stats.max),
    samples,
  };
  const o = {};
  o[OBSERVE_PATH] = JSON.stringify(out, null, 2);
  o.stdout = `observe ${STEP_LABEL}: mode=${out.mode} samples=${stats.n} mean=${stats.mean} max=${stats.max} (target ${STEP}) -> ${OBSERVE_PATH}\n`;
  return o;
}
