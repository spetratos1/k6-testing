// tfe-ping.js  (k6)
// Iteration 2.1 — read-only connectivity check. Proves the token, address,
// private CA, and network egress work BEFORE any iteration creates workspaces or
// runs. It reads the TFE connection from a suite file (the iteration-1 config
// layer), validates it, and makes at most two authenticated GETs. It mutates
// nothing.
//
//   export TFE_TOKEN=xxxxx            # the var NAMED by tfe.token_env in the suite
//   export SSL_CERT_FILE=/path/ca.pem # private CA (preferred over tls_no_verify)
//   k6 run tfe-ping.js -e SUITE_FILE=my-suite.json
//
// Exits non-zero (k6 abort) if the suite is invalid or a check fails.

import exec from 'k6/execution';
import { parseSuite } from './lib/config/load.js';
import { validateSuite } from './lib/config/validate.js';
import { TFEClient } from './lib/tfe.js';

const SUITE_FILE = __ENV.SUITE_FILE || 'config/examples/nightly-checks.json';
const suite = parseSuite(open(SUITE_FILE));
const { errors } = validateSuite(suite);

export const options = {
  vus: 1,
  iterations: 1,
  insecureSkipTLSVerify: !!(suite.tfe && suite.tfe.tls_no_verify),
};

export default function () {
  if (errors.length) {
    for (const e of errors) console.log(`error: ${e}`);
    exec.test.abort(`suite ${SUITE_FILE} is invalid — fix it before pinging`);
    return;
  }

  const tfe = suite.tfe;
  const tokenVar = tfe.token_env || 'TFE_TOKEN';
  const client = new TFEClient({
    address: tfe.address,
    tokenEnv: tokenVar,
    adminTokenEnv: tfe.run_token_env,
  });

  // 1) Authentication (authoritative). Works for user, team, and organization
  //    tokens alike: a team/org token resolves to a synthetic "service user",
  //    still a 200. Only a 401 means the token itself was rejected.
  const acct = client.accountDetails();
  if (acct.status === 401) {
    exec.test.abort(`GET /account/details -> 401 Unauthorized at ${tfe.address}. The token in $${tokenVar} is missing, wrong, or expired.`);
    return;
  }
  if (acct.status !== 200) {
    exec.test.abort(`GET /account/details -> HTTP ${acct.status} at ${tfe.address} (unexpected — check the address and network/TLS).`);
    return;
  }
  const who = (acct.json && acct.json.data && acct.json.data.attributes) || {};
  const id = acct.json && acct.json.data && acct.json.data.id;
  console.log(`OK  auth: ${who.username || who.email || id || 'authenticated'} @ ${tfe.address}  (${acct.seconds.toFixed(3)}s)`);

  // 2) Organization visibility (best effort). A team token scoped to workspaces
  //    may not read org-level details — that is NOT an auth failure, so it is a
  //    note, not an abort.
  const org = suite.defaults && suite.defaults.organization;
  if (org) {
    const o = client.organization(org);
    if (o.status === 200) {
      console.log(`OK  org:  "${org}" visible  (${o.seconds.toFixed(3)}s)`);
    } else if (o.status === 403 || o.status === 404) {
      console.log(`note: GET /organizations/${org} -> ${o.status}. Authenticated, but this token can't read org-level details (common for a team token). It can still reach the workspaces its team has access to.`);
    } else {
      console.log(`note: GET /organizations/${org} -> HTTP ${o.status} (unexpected).`);
    }
  } else {
    console.log('note: no defaults.organization in the suite — skipped org visibility check');
  }

  // 3) Admin token presence (used later for the ladder observer). Report only;
  //    2.1 calls no privileged endpoint.
  if (tfe.run_token_env) {
    console.log(`note: run_token_env=${tfe.run_token_env} is ${client.adminToken ? 'present' : 'NOT SET'} in the environment`);
  }

  console.log('ping complete — authenticated to TFE/HCP OK');
}
