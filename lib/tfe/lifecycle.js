// lib/tfe/lifecycle.js
// One full TFE/HCP run lifecycle, factored out so every workload script shares
// it: create workspace → create configuration version → upload archive → wait
// for it to process → create run → poll to terminal (confirming the apply when
// the run pauses for it) → derive durations → delete workspace.
//
// Returns a plain record. It does NOT touch k6 metrics or write files — the
// calling script decides how to record it (metrics, a summary, a log line).
// k6-only (imports the TFE client and sleep).

import { sleep } from 'k6';
import { isTerminal, isSuccess, derivePhaseDurations } from '../util.js';

function apiError(result, what) {
  const errs = result.json && result.json.errors;
  const first = Array.isArray(errs) && errs.length ? (errs[0].detail || errs[0].title) : null;
  return `${what} -> HTTP ${result.status}${first ? `: ${first}` : ''}`;
}

// ctx: { client, org, wsName, executionMode, autoApply, terraformVersion,
//        tarball, runVars, cleanup, message, pollIntervalSec, deadlineSec }
export function runLifecycle(ctx) {
  const rec = {
    workspace: ctx.wsName, workspace_id: null, run_id: null,
    outcome: 'unknown', ok: false, has_changes: null,
    durations: null, timestamps: null, timed_out: false, deleted: false, error: null,
  };

  let wsId = null;
  try {
    const ws = ctx.client.createWorkspace(ctx.org, ctx.wsName, { executionMode: ctx.executionMode, autoApply: ctx.autoApply, terraformVersion: ctx.terraformVersion });
    if (ws.status !== 201 || !ws.json || !ws.json.data) { rec.outcome = 'workspace_create_error'; rec.error = apiError(ws, 'create workspace'); return rec; }
    wsId = ws.json.data.id; rec.workspace_id = wsId;

    const cv = ctx.client.createConfigurationVersion(wsId, { autoQueueRuns: false });
    if (cv.status !== 201 || !cv.json || !cv.json.data) { rec.outcome = 'cv_create_error'; rec.error = apiError(cv, 'create configuration version'); return rec; }
    const cvId = cv.json.data.id;
    const uploadURL = cv.json.data.attributes['upload-url'];

    const up = ctx.client.uploadConfiguration(uploadURL, ctx.tarball);
    if (up.status < 200 || up.status >= 300) { rec.outcome = 'upload_error'; rec.error = `upload archive -> HTTP ${up.status}`; return rec; }

    // Wait for the configuration version to finish processing before the run.
    const cvDeadline = Date.now() + 60000;
    for (;;) {
      const c = ctx.client.readConfigurationVersion(cvId);
      const st = c.json && c.json.data && c.json.data.attributes.status;
      if (st === 'uploaded') break;
      if (st === 'errored') { rec.outcome = 'cv_errored'; rec.error = 'configuration version failed to process'; return rec; }
      if (Date.now() > cvDeadline) { rec.outcome = 'cv_timeout'; rec.error = 'configuration version not processed within 60s'; return rec; }
      sleep(2);
    }

    const run = ctx.client.createRun(wsId, { cvId, message: ctx.message, autoApply: ctx.autoApply, variables: ctx.runVars });
    if (run.status !== 201 || !run.json || !run.json.data) { rec.outcome = 'run_create_error'; rec.error = apiError(run, 'create run'); return rec; }
    const runId = run.json.data.id; rec.run_id = runId;

    const deadline = Date.now() + ctx.deadlineSec * 1000;
    let last = run.json.data;
    let applyRequested = false;
    for (;;) {
      const r = ctx.client.readRun(runId);
      if (r.status === 200 && r.json && r.json.data) last = r.json.data;
      const status = last.attributes.status;
      const confirmable = last.attributes.actions && last.attributes.actions['is-confirmable'];

      // Confirm the apply once, when the run pauses for it (auto-apply off).
      if (!ctx.autoApply && confirmable && !applyRequested) {
        ctx.client.applyRun(runId, 'confirmed by k6');
        applyRequested = true;
      }
      if (isTerminal(status)) { rec.outcome = status; break; }
      if (Date.now() > deadline) {
        rec.timed_out = true; rec.outcome = 'timeout';
        ctx.client.cancelRun(runId, 'k6 deadline exceeded');
        break;
      }
      sleep(ctx.pollIntervalSec);
    }

    rec.has_changes = last.attributes['has-changes'];
    rec.durations = derivePhaseDurations(last);
    rec.timestamps = last.attributes['status-timestamps'] || null;
    rec.ok = isSuccess(rec.outcome);
  } catch (e) {
    rec.outcome = 'lifecycle_error';
    rec.error = String(e);
  } finally {
    // Delete only when asked; the outcome/error is already captured above, so a
    // failure's cause survives the workspace it lived in.
    if (wsId && ctx.cleanup) {
      const d = ctx.client.deleteWorkspace(wsId);
      if (d.status >= 200 && d.status < 300) rec.deleted = true;
      else { const f = ctx.client.forceDeleteWorkspace(wsId); rec.deleted = (f.status >= 200 && f.status < 300); }
    }
  }
  return rec;
}
