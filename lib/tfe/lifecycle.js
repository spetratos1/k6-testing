// lib/tfe/lifecycle.js
// One full TFE run lifecycle, factored out so every workload script shares it:
//   create workspace -> upload configuration -> create run -> poll to terminal
//   (apply if needed) -> derive phase durations -> delete workspace.
//
// Returns a plain record; it does NOT touch k6 metrics or write files, so the
// calling script decides how to record it (metrics, a TFERUN log line, a summary).
// k6-only (imports the TFE client, which uses k6/http).

import { sleep } from 'k6';
import { parseDurationSeconds, isTerminal, isCompleted, derivePhaseDurations } from '../util.js';

// ctx: { client, org, wsName, executionMode, autoApply, tarball, runVars, message,
//        runIntervalSec, deadlineFactor, expectedRunSec }
export function runLifecycle(ctx) {
  const rec = {
    workspace: ctx.wsName, workspace_id: null, run_id: null,
    outcome: 'unknown', ok: false, created_at: null, has_changes: null,
    durations: null, timed_out: false, deleted: false, error: null,
  };

  let ws;
  try {
    ws = ctx.client.createWorkspace(ctx.org, ctx.wsName, {
      executionMode: ctx.executionMode, autoApply: ctx.autoApply,
    });
    rec.workspace_id = ws.id;
  } catch (e) {
    rec.outcome = 'workspace_create_error';
    rec.error = String(e);
    return rec;
  }

  const createdMs = Date.now();
  rec.created_at = new Date(createdMs).toISOString();
  try {
    const cv = ctx.client.createConfigurationVersion(ws.id, { autoQueueRuns: false });
    ctx.client.uploadConfiguration(cv.uploadURL, ctx.tarball);
    const run = ctx.client.createRun(ws.id, cv.id, { message: ctx.message, variables: ctx.runVars });
    rec.run_id = run.id;

    const deadlineMs = createdMs + ctx.deadlineFactor * ctx.expectedRunSec * 1000;
    let r = run;
    for (;;) {
      const st = r.attributes.status;
      if (!ctx.autoApply && st === 'planned') ctx.client.applyRun(r.id);
      if (isTerminal(st)) { rec.outcome = st; break; }
      if (Date.now() > deadlineMs) {
        ctx.client.cancelRun(r.id);
        rec.outcome = 'timeout';
        rec.timed_out = true;
        break;
      }
      sleep(ctx.runIntervalSec);
      r = ctx.client.readRun(run.id);
    }

    rec.durations = derivePhaseDurations(r, createdMs);
    rec.has_changes = r.attributes && r.attributes['has-changes'];
    rec.ok = isCompleted(rec.outcome);
  } catch (e) {
    rec.outcome = 'lifecycle_error';
    rec.error = String(e);
  } finally {
    // Delete only when asked; capture the outcome first (above) so a failure's
    // cause is recorded before the workspace — the only place it lives — is gone.
    if (ws && ctx.cleanup) {
      try { rec.deleted = ctx.client.deleteWorkspace(ws.id); } catch (_) { rec.deleted = false; }
    }
  }
  return rec;
}

export { parseDurationSeconds };
