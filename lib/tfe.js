// lib/tfe.js
// Terraform Enterprise API client for k6 (JSON:API). Iteration 2.1 ships the
// request core and the read-only methods the connectivity ping needs. The
// mutating surface (workspaces, configuration versions, runs) and the run-status
// reads that a later iteration uses to gather run/phase durations from a run's
// `status-timestamps` are built on the same `request`/`getJSON` core, so they
// slot in without changing it.
//
// Security: the token is read from the environment variable *named* in the suite
// (never stored in the suite); the Authorization header is never logged, and the
// request-metric tag is the method + path only (no query string, no token).

import http from 'k6/http';
import { sleep } from 'k6';

const JSONAPI = 'application/vnd.api+json';

export class TFEClient {
  // opts: { address, tokenEnv='TFE_TOKEN', adminTokenEnv, maxRetries=5, baseBackoffMs=500 }
  constructor(opts) {
    const o = opts || {};
    if (!o.address) throw new Error('TFEClient: address is required');
    this.base = String(o.address).replace(/\/+$/, '') + '/api/v2';
    this.tokenEnv = o.tokenEnv || 'TFE_TOKEN';
    this.token = __ENV[this.tokenEnv];
    this.adminTokenEnv = o.adminTokenEnv || null;
    this.adminToken = this.adminTokenEnv ? __ENV[this.adminTokenEnv] : undefined;
    this.maxRetries = o.maxRetries != null ? o.maxRetries : 5;
    this.baseBackoffMs = o.baseBackoffMs != null ? o.baseBackoffMs : 500;
    if (!this.token) throw new Error(`TFEClient: environment variable ${this.tokenEnv} is empty — no token to authenticate with`);
  }

  _headers(admin) {
    const token = admin && this.adminToken ? this.adminToken : this.token;
    return { Authorization: `Bearer ${token}`, 'Content-Type': JSONAPI };
  }

  // Core request. Retries 429, 5xx, and transport errors (status 0) with
  // exponential backoff + jitter, honoring Retry-After on 429. Cross-origin
  // redirects are NOT followed (redirects:0) so the bearer token can't leak to
  // another host; a 3xx is returned as-is for the caller to notice.
  request(method, path, params) {
    const p = params || {};
    const url = String(path).startsWith('http') ? path : this.base + path;
    const tagName = `${method} ${String(path).split('?')[0]}`;
    let attempt = 0;
    for (;;) {
      const res = http.request(method, url, p.body != null ? JSON.stringify(p.body) : null, {
        headers: this._headers(p.admin === true),
        redirects: 0,
        responseType: 'text',
        tags: Object.assign({ name: tagName }, p.tags || {}),
      });
      const retryable = res.status === 429 || res.status === 0 || res.status >= 500;
      if (!retryable || attempt >= this.maxRetries) return res;
      sleep(this._backoffMs(res, attempt) / 1000);
      attempt += 1;
    }
  }

  _backoffMs(res, attempt) {
    const h = res.headers || {};
    const ra = h['Retry-After'] || h['Retry-after'] || h['retry-after'];
    if (ra && !Number.isNaN(Number(ra))) return Number(ra) * 1000;
    const exp = this.baseBackoffMs * Math.pow(2, attempt);
    return exp + Math.floor(Math.random() * this.baseBackoffMs); // full-jitter tail
  }

  // GET returning { status, json, seconds }. json is null if the body isn't JSON.
  getJSON(path, params) {
    const res = this.request('GET', path, params);
    let json = null;
    try { json = JSON.parse(res.body); } catch (_) { /* leave null */ }
    return { status: res.status, json, seconds: res.timings ? res.timings.duration / 1000 : null };
  }

  // Parse a POST/DELETE response into { status, json } (json null if no body).
  _result(res) {
    let json = null;
    try { json = res.body ? JSON.parse(res.body) : null; } catch (_) { /* leave null */ }
    return { status: res.status, json };
  }

  // ---- read-only methods (iteration 2.1) ----

  // The authenticated user — the cheapest proof the token/address/TLS work.
  accountDetails() { return this.getJSON('/account/details'); }

  // One organization — proves it exists and is visible to this token.
  organization(name) { return this.getJSON(`/organizations/${encodeURIComponent(name)}`); }

  // ---- mutating methods (iteration 2.2) ----

  createWorkspace(org, name, opts) {
    const o = opts || {};
    const body = { data: { type: 'workspaces', attributes: {
      name,
      'execution-mode': o.executionMode || 'remote',
      'auto-apply': o.autoApply === true,
    } } };
    return this._result(this.request('POST', `/organizations/${encodeURIComponent(org)}/workspaces`, { body }));
  }

  // DELETE is "safe delete" (refused if the workspace manages resources);
  // forceDeleteWorkspace is the fallback.
  deleteWorkspace(wsId) { return this._result(this.request('DELETE', `/workspaces/${wsId}`)); }
  forceDeleteWorkspace(wsId) { return this._result(this.request('POST', `/workspaces/${wsId}/actions/force-delete`)); }

  createConfigurationVersion(wsId, opts) {
    const o = opts || {};
    const body = { data: { type: 'configuration-versions', attributes: {
      'auto-queue-runs': o.autoQueueRuns === true,
    } } };
    return this._result(this.request('POST', `/workspaces/${wsId}/configuration-versions`, { body }));
  }
  readConfigurationVersion(cvId) { return this.getJSON(`/configuration-versions/${cvId}`); }

  // Raw PUT of the archive bytes to the pre-signed upload URL. No Authorization
  // header: the URL is already signed and is a different host than the API, so
  // the bearer must not be sent there.
  uploadConfiguration(uploadURL, bytes) {
    const res = http.put(uploadURL, bytes, { headers: { 'Content-Type': 'application/octet-stream' }, redirects: 0 });
    return { status: res.status };
  }

  createRun(wsId, opts) {
    const o = opts || {};
    const attributes = { 'auto-apply': o.autoApply === true };
    if (o.message) attributes.message = o.message;
    if (o.variables && o.variables.length) attributes.variables = o.variables;
    const relationships = { workspace: { data: { type: 'workspaces', id: wsId } } };
    if (o.cvId) relationships['configuration-version'] = { data: { type: 'configuration-versions', id: o.cvId } };
    return this._result(this.request('POST', '/runs', { body: { data: { type: 'runs', attributes, relationships } } }));
  }
  readRun(runId) { return this.getJSON(`/runs/${runId}`); }
  applyRun(runId, comment) { return this._result(this.request('POST', `/runs/${runId}/actions/apply`, { body: comment ? { comment } : null })); }
  cancelRun(runId, comment) { return this._result(this.request('POST', `/runs/${runId}/actions/cancel`, { body: comment ? { comment } : null })); }
}
