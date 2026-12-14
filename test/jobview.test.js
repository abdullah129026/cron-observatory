import test from "node:test";
import assert from "node:assert/strict";
import { statusFor } from "../lib/jobview.js";

const cronJob = {
  schedule_kind: "cron",
  cron_expr: "0 3 * * *",
  timezone: "UTC",
  grace_seconds: 300,
  period_seconds: null,
};

test("statusFor: on-time success stays Up all day", () => {
  const info = {
    lastRun: { started_at: "2026-12-13T03:00:05Z", status: "success" },
    hasFinishedRun: true,
    openAlertKind: null,
    hasRunningRun: false,
  };
  // Inside grace, past grace, and hours later: the 03:00 run covered the
  // most recent expected time, so none of these is Late or Down.
  for (const t of ["2026-12-13T03:04:00Z", "2026-12-13T03:06:00Z", "2026-12-13T12:00:00Z"]) {
    assert.equal(statusFor(cronJob, info, new Date(t)).status, "up", t);
  }
});

test("statusFor: missed expected run is still Down past grace", () => {
  const info = {
    lastRun: { started_at: "2026-12-12T03:00:05Z", status: "success" },
    hasFinishedRun: true,
    openAlertKind: null,
    hasRunningRun: false,
  };
  assert.equal(statusFor(cronJob, info, new Date("2026-12-13T03:04:00Z")).status, "late");
  assert.equal(statusFor(cronJob, info, new Date("2026-12-13T12:00:00Z")).status, "down");
});

test("statusFor: interval job stays Up until the next period is missed", () => {
  const job = { schedule_kind: "interval", cron_expr: null, timezone: "UTC", grace_seconds: 300, period_seconds: 3600 };
  const info = {
    lastRun: { started_at: "2026-12-13T10:00:00Z", status: "success" },
    hasFinishedRun: true,
    openAlertKind: null,
    hasRunningRun: false,
  };
  assert.equal(statusFor(job, info, new Date("2026-12-13T10:30:00Z")).status, "up");
  // Next expected 11:00, grace 5 min: missed by 11:30.
  assert.equal(statusFor(job, info, new Date("2026-12-13T11:30:00Z")).status, "down");
});

test("statusFor: frequent cron goes Late then Down, healthy stays Up", () => {
  const job = { schedule_kind: "cron", cron_expr: "*/5 * * * *", timezone: "UTC", grace_seconds: 360, period_seconds: null };
  const missed = {
    lastRun: { started_at: "2026-12-14T10:00:00Z", status: "success" },
    hasFinishedRun: true, openAlertKind: null, hasRunningRun: false,
  };
  assert.equal(statusFor(job, missed, new Date("2026-12-14T10:10:00Z")).status, "late");
  assert.equal(statusFor(job, missed, new Date("2026-12-14T12:00:00Z")).status, "down");
  const healthy = {
    lastRun: { started_at: "2026-12-14T11:55:05Z", status: "success" },
    hasFinishedRun: true, openAlertKind: null, hasRunningRun: false,
  };
  assert.equal(statusFor(job, healthy, new Date("2026-12-14T11:59:00Z")).status, "up");
});
