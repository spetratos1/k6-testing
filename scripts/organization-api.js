// scripts/organization-api.js  (k6)
// Read-only TFE/HCP API checks — no workspaces, no Terraform. Each exported
// function makes one list request, recording its latency and whether it
// returned 200. A multi-workload scenario (k6.scenarios) maps named workloads to
// these functions so they run concurrently; the single-workload form runs the
// default export (listOrganizations).
//
// Env (from run.sh): SUITE_FILE, SCENARIO_NAME, RESULT_DIR. Read-only, so there
// is nothing to guard or tear down.

import { check } from 'k6';
import { parseSuite } from '../lib/config/load.js';
import { mergeScenario } from '../lib/config/merge.js';
import { TFEClient } from '../lib/tfe.js';
import * as M from '../lib/metrics.js';
import { buildScenarioOptions } from '../lib/config/options.js';

const SUITE_FILE = __ENV.SUITE_FILE || 'config/examples/hcp-smoke.json';
const suite = parseSuite(open(SUITE_FILE));
const scenarios = suite.scenarios || [];
const rawScenario = (__ENV.SCENARIO_NAME ? scenarios.find((s) => s.name === __ENV.SCENARIO_NAME) : scenarios[0]) || null;
const EFF = rawScenario ? mergeScenario(suite.defaults, rawScenario) : null;
const NAME = EFF ? EFF.name : (__ENV.SCENARIO_NAME || 'scenario');
const SUMMARY_PATH = __ENV.RESULT_DIR ? `${__ENV.RESULT_DIR}/summary.json` : `${NAME}-summary.json`;
const EFFECTIVE_PATH = __ENV.RESULT_DIR ? `${__ENV.RESULT_DIR}/effective.json` : `${NAME}-effective.json`;

const ORG = EFF && EFF.organization;
const PAGE = Number(__ENV.API_PAGE_SIZE || (EFF && EFF.params && EFF.params.page_size) || 20);

const client = new TFEClient({
  address: suite.tfe && suite.tfe.address,
  tokenEnv: (suite.tfe && suite.tfe.token_env) || 'TFE_TOKEN',
  adminTokenEnv: suite.tfe && suite.tfe.run_token_env,
});

export const options = (EFF && EFF.k6)
  ? buildScenarioOptions(EFF, { scenarioName: NAME, tlsNoVerify: !!(suite.tfe && suite.tfe.tls_no_verify) })
  : { vus: 1, iterations: 1 };

// One checked GET: records latency and whether the response was 200.
function get(path, resource) {
  const r = client.getJSON(path);
  M.apiLatency.add(r.seconds, { resource });
  const ok = check(r, { 'status is 200': (x) => x.status === 200 }, { resource });
  M.apiCheckFailed.add(!ok, { resource });
  return r;
}

export function listOrganizations() { get(`/organizations?page%5Bsize%5D=${PAGE}`, 'organizations'); }
export function listProjects() { get(`/organizations/${encodeURIComponent(ORG)}/projects?page%5Bsize%5D=${PAGE}`, 'projects'); }
export function listWorkspaces() { get(`/organizations/${encodeURIComponent(ORG)}/workspaces?page%5Bsize%5D=${PAGE}`, 'workspaces'); }

export default function () { listOrganizations(); }

export function handleSummary(data) {
  const m = data.metrics || {};
  const val = (n) => (m[n] && m[n].values) || {};
  const summary = {
    scenario: NAME,
    schema_version: '1',
    kind: 'api',
    generated_at: new Date().toISOString(),
    tfe: { address: suite.tfe && suite.tfe.address, organization: ORG },
    window_seconds: data.state && data.state.testRunDurationMs ? Math.round(data.state.testRunDurationMs / 1000) : null,
    api: {
      requests: val('tfe_test_api_requests_total').count || 0,
      status_429: val('tfe_test_api_429').count || 0,
      check_failed_rate: val('tfe_test_api_check_failed').rate != null ? val('tfe_test_api_check_failed').rate : null,
      latency_seconds: { p50: val('tfe_test_api_latency_seconds').med, p95: val('tfe_test_api_latency_seconds')['p(95)'], max: val('tfe_test_api_latency_seconds').max },
    },
  };
  const out = {};
  out[SUMMARY_PATH] = JSON.stringify(summary, null, 2);
  if (EFF) out[EFFECTIVE_PATH] = JSON.stringify(EFF, null, 2);
  out.stdout = `scenario ${NAME} (api): requests=${summary.api.requests} 429=${summary.api.status_429} fail_rate=${summary.api.check_failed_rate}\n`;
  return out;
}
