// lib/tfe.js
// Terraform Enterprise / HCP Terraform API client for k6 (JSON:API). Everything
// goes through one request core (retry, backoff, metrics); the read, workspace,
// configuration-version and run methods are thin wrappers over it.
//
// Security: the token is read from the environment variable *named* in the suite
// (it is never stored in the suite). The Authorization header is never logged,
// and the request-metric tag is the method plus a templated path (resource IDs
// replaced with :id), so tags carry no token and don't explode in cardinality.

import http from 'k6/http';
import { sleep } from 'k6';
import { apiRequests, api429 } from './metrics.js';
import { countExecutingOnPage, paginationTotal } from './observe.js';

const JSONAPI = 'application/vnd.api+json';

// Metric/request tag: method + path with resource IDs collapsed, e.g.
// "GET /runs/run-abc123" -> "GET /runs/:id". Without this, every run/workspace
// id would create its own time series.
function metricName(method, path) {
  const parts = String(path).split('?')[0].split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const prev = parts[i - 1];
    if (prev === 'runs' || prev === 'workspaces' || prev === 'configuration-versions') parts[i] = ':id';
    else if (prev === 'organizations') parts[i] = ':org';
  }
  return `${method} ${parts.join('/')}`;
}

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
    const tagName = metricName(method, path);
    let attempt = 0;
    for (;;) {
      const res = http.request(method, url, p.body != null ? JSON.stringify(p.body) : null, {
        headers: this._headers(p.admin === true),
        redirects: 0,
        responseType: 'text',
        tags: Object.assign({ name: tagName }, p.tags || {}),
      });
      apiRequests.add(1);
      if (res.status === 429) api429.add(1);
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

  // ---- reads ----

  // The authenticated user — the cheapest proof the token/address/TLS work.
  accountDetails() { return this.getJSON('/account/details'); }

  // One organization — proves it exists and is visible to this token.
  organization(name) { return this.getJSON(`/organizations/${encodeURIComponent(name)}`); }

  // ---- workspaces ----

  createWorkspace(org, name, opts) {
    const o = opts || {};
    const attributes = {
      name,
      'execution-mode': o.executionMode || 'remote',
      'auto-apply': o.autoApply === true,
    };
    if (o.terraformVersion) attributes['terraform-version'] = o.terraformVersion;
    const body = { data: { type: 'workspaces', attributes } };
    return this._result(this.request('POST', `/organizations/${encodeURIComponent(org)}/workspaces`, { body }));
  }

  // List workspaces in an org whose name starts with `prefix`, following
  // pagination. `search[name]` is a contains-match, so results are filtered
  // client-side to a true prefix. Returns [{ id, name }].
  listWorkspaces(org, prefix) {
    const out = [];
    let page = 1;
    for (;;) {
      let q = `/organizations/${encodeURIComponent(org)}/workspaces?page%5Bsize%5D=100&page%5Bnumber%5D=${page}`;
      if (prefix) q += `&search%5Bname%5D=${encodeURIComponent(prefix)}`;
      const r = this.getJSON(q);
      if (r.status !== 200 || !r.json || !Array.isArray(r.json.data)) break;
      for (const w of r.json.data) out.push({ id: w.id, name: w.attributes && w.attributes.name });
      const pag = r.json.meta && r.json.meta.pagination;
      if (!pag || !pag['next-page'] || page >= 50) break;
      page = pag['next-page'];
    }
    return prefix ? out.filter((w) => (w.name || '').indexOf(prefix) === 0) : out;
  }

  // DELETE is "safe delete" (refused if the workspace manages resources);
  // forceDeleteWorkspace is the fallback.
  deleteWorkspace(wsId) { return this._result(this.request('DELETE', `/workspaces/${wsId}`)); }
  forceDeleteWorkspace(wsId) { return this._result(this.request('POST', `/workspaces/${wsId}/actions/force-delete`)); }

  // ---- configuration versions ----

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

  // ---- runs ----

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

  // ---- observer sampling (achieved concurrency) ----

  // Count runs cluster-wide that are in one of `states`, via the site-admin runs
  // API. This is a self-managed Terraform Enterprise endpoint; it uses the admin
  // token when one is configured. The count comes from the pagination total, so a
  // page size of 1 is enough. Returns { ok, count, status }; ok is false on HCP
  // (the endpoint 404s) or when the token lacks site-admin rights (401/403),
  // which the observer reads as "fall back to org-scoped sampling".
  adminExecutingCount(states) {
    const filter = encodeURIComponent((states || []).join(','));
    const r = this.getJSON(`/admin/runs?filter%5Bstatus%5D=${filter}&page%5Bsize%5D=1`, { admin: true });
    const total = paginationTotal(r.json);
    if (r.status === 200 && total != null) return { ok: true, count: total, status: 200 };
    return { ok: false, count: null, status: r.status };
  }

  // Count this framework's runs that are in one of `states`, scoped to the
  // workspaces whose name starts with `prefix`. This works with an ordinary
  // org/team token and is the fallback when the admin API isn't available (HCP).
  // It lists the prefixed workspaces with their current run embedded
  // (include=current-run) and counts the embedded runs in the wanted states;
  // if a server doesn't honor the include, it reads those runs directly.
  orgExecutingCount(org, prefix, states) {
    const want = {};
    for (const s of states || []) want[s] = true;
    let executing = 0;
    let workspaces = 0;
    let ok = false;
    let page = 1;
    const unresolved = []; // current-run ids the include didn't populate
    for (;;) {
      let q = `/organizations/${encodeURIComponent(org)}/workspaces?page%5Bsize%5D=100&page%5Bnumber%5D=${page}&include=current-run`;
      if (prefix) q += `&search%5Bname%5D=${encodeURIComponent(prefix)}`;
      const r = this.getJSON(q);
      if (r.status !== 200 || !r.json || !Array.isArray(r.json.data)) break;
      ok = true;
      const page1 = countExecutingOnPage(r.json, prefix, states);
      executing += page1.executing;
      workspaces += page1.workspaces;
      for (const id of page1.unresolved) unresolved.push(id);
      const pag = r.json.meta && r.json.meta.pagination;
      if (!pag || !pag['next-page'] || page >= 50) break;
      page = pag['next-page'];
    }
    for (const id of unresolved) {
      const rr = this.readRun(id);
      const st = rr.json && rr.json.data && rr.json.data.attributes && rr.json.data.attributes.status;
      if (want[st]) executing += 1;
    }
    return { ok, count: executing, workspaces };
  }
}
