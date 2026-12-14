// Job view model: derived status plus expected runs, shared by the
// dashboard jobs list and the job detail route.
import { cronWindow, intervalWindow, firstUncovered } from "./cronmath.js";
import { deriveStatus } from "./state.js";

export function expectedFor(job, lastRunStartedAt, now) {
  if (job.schedule_kind === "cron" && job.cron_expr) {
    return cronWindow(job.cron_expr, job.timezone, now);
  }
  if (job.schedule_kind === "interval" && job.period_seconds) {
    return intervalWindow(
      lastRunStartedAt ? new Date(lastRunStartedAt) : null,
      job.period_seconds,
      now
    );
  }
  return { last: null, next: null };
}

export function statusFor(job, info, now = new Date()) {
  const win = expectedFor(job, info.lastRun?.started_at, now);
  // Same anchor as the check tick (lib/check.js): grace runs from the
  // first expected time no run covered. Anchor in the future means the
  // last run covers everything due, so a healthy job is Up; a frequent
  // job (period <= grace) still goes Late then Down once it stops.
  const anchor = firstUncovered(
    job,
    info.lastRun?.started_at ? new Date(info.lastRun.started_at) : null
  );
  return {
    status: deriveStatus(
      {
        hasFinishedRun: info.hasFinishedRun ?? Boolean(info.lastRun && info.lastRun.status !== "running"),
        hasSchedule: job.schedule_kind !== "none",
        openAlertKind: info.openAlertKind ?? null,
        hasRunningRun: info.hasRunningRun ?? false,
        lastExpected: anchor,
        coveredLastExpected: !anchor || anchor.getTime() >= now.getTime(),
        graceSeconds: job.grace_seconds,
      },
      now
    ),
    nextExpected: win.next,
    lastExpected: win.last,
  };
}
