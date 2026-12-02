// scripts/organization-api.js
// Read-only TFE API checks — no workspaces, no Terraform. Each iteration issues
// one list request and records its latency and whether it succeeded. Works in
// the single-workload form (default export) or the multi-workload form, where a
// scenario maps named workloads to the exported functions below (e.g. one for
// organizations, one for projects) so they run concurrently.
//
// Env: EFFECTIVE, SCENARIO_NAME, RESULT_DIR. `params.page_size` or env
// API_PAGE_SIZE sets the page size; `env.*` from the scenario is also visible.

import { check } from 'k6';
import { TFEClient } from '../lib/tfe.js';
import * as M from '../lib/metrics.js';
import { buildScenarioOptions } from '../lib/config/options.js';

const EFF = JSON.parse(open(__ENV.EFFECTIVE || './effective.json'));
const SCN = EFF.scenario;
const NAME = __ENV.SCENARIO_NAME || SCN.name;
const RESULT_DIR = __ENV.RESULT_DIR || `results/${EFF.suite_id}/${NAME}`;
const ORG = SCN.organization;
const PAGE = Number(__ENV.API_PAGE_SIZE || (SCN.params && SCN.params.page_size) || 20);

const client = new TFEClient({
  address: EFF.tfe.address,
  tokenEnv: EFF.tfe.token_env,
  adminTokenEnv: EFF.tfe.run_token_env,
});

export const options = buildScenarioOptions(EFF.scenario, {
  scenarioName: NAME,
  tlsNoVerify: EFF.tfe.tls_no_verify === true,
});

function getChecked(path, resource) {
  const r = client.apiGet(path);
  M.apiLatency.add(r.seconds * 1000, { resource });
  const ok = check(r, { 'status is 200': (x) => x.status === 200 }, { resource });
  M.apiCheckFailed.add(!ok, { resource });
  return r;
}

export function listOrganizations() {
  getChecked(`/api/v2/organizations?page%5Bsize%5D=${PAGE}`, 'organizations');
}

export function listProjects() {
  getChecked(`/api/v2/organizations/${ORG}/projects?page%5Bsize%5D=${PAGE}`, 'projects');
}

export function listWorkspaces() {
  getChecked(`/api/v2/organizations/${ORG}/workspaces?page%5Bsize%5D=${PAGE}`, 'workspaces');
}

// Single-form default: list organizations.
export default function () { listOrganizations(); }

export function handleSummary(data) {
  const m = data.metrics || {};
  const val = (n) => (m[n] && m[n].values) || {};
  const summary = {
    scenario: NAME,
    schema_version: '1',
    kind: 'api',
    generated_at: new Date().toISOString(),
    tfe: { address: EFF.tfe.address, organization: ORG },
    api: {
      requests: (val('tfe_test_api_requests_total').count) || 0,
      status_429: (val('tfe_test_api_429').count) || 0,
      check_failed_rate: val('tfe_test_api_check_failed').rate != null ? val('tfe_test_api_check_failed').rate : null,
      latency_ms: { p50: val('tfe_test_api_latency_seconds').med, p95: val('tfe_test_api_latency_seconds')['p(95)'], max: val('tfe_test_api_latency_seconds').max },
      http_req_duration_ms: { p95: val('http_req_duration')['p(95)'], max: val('http_req_duration').max },
    },
  };
  const out = {};
  out[`${RESULT_DIR}/summary.json`] = JSON.stringify(summary, null, 2);
  out.stdout = `api ${NAME}: requests=${summary.api.requests} 429=${summary.api.status_429} fail_rate=${summary.api.check_failed_rate}\n`;
  return out;
}
