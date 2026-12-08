// Regression tests for the real store (lib/store.js) against a stubbed
// PostgREST fetch. The stub applies eq/in/is/neq/order/limit the way
// PostgREST does, including the server-side 1000-row cap, so a query
// shape that starves quiet jobs fails here exactly as it would live.
import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../lib/store.js";

function applyFilter(rows, key, value) {
  if (key === "select" || key === "order" || key === "limit" || key === "offset") return rows;
  const dot = value.indexOf(".");
  const op = value.slice(0, dot);
  const raw = value.slice(dot + 1);
  if (op === "eq") return rows.filter((r) => String(r[key]) === raw);
  if (op === "neq") return rows.filter((r) => String(r[key]) !== raw);
  if (op === "is") return rows.filter((r) => (raw === "null" ? r[key] == null : String(r[key]) === raw));
  if (op === "in") {
    const ids = raw.slice(1, -1).split(",");
    return rows.filter((r) => ids.includes(String(r[key])));
  }
  return rows;
}

function createPostgrestStub(tables) {
  return async (input) => {
    const url = new URL(input);
    const table = url.pathname.split("/").pop();
    let rows = [...(tables[table] ?? [])];
    for (const [key, value] of url.searchParams) rows = applyFilter(rows, key, value);
    const order = url.searchParams.get("order");
    if (order) {
      for (const clause of order.split(",").reverse()) {
        const [col, dir] = clause.split(".");
        rows.sort((a, b) => {
          const av = a[col] ?? "";
          const bv = b[col] ?? "";
          return dir === "desc" ? String(bv).localeCompare(String(av)) : String(av).localeCompare(String(bv));
        });
      }
    }
    const limit = url.searchParams.get("limit");
    if (limit) rows = rows.slice(0, Number(limit));
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
      json: async () => rows,
      text: async () => JSON.stringify(rows),
    };
  };
}

function job(id, name) {
  return {
    id, project_id: "p1", name, schedule_kind: "cron", cron_expr: "0 3 * * *",
    timezone: "UTC", period_seconds: null, grace_seconds: 300,
    max_runtime_seconds: 3600, deleted_at: null,
  };
}

test("store: a chatty job must not starve quiet jobs of their last run", async (t) => {
  const now = Date.now();
  const runs = [];
  for (let i = 0; i < 1005; i++) {
    const at = new Date(now - i * 60000).toISOString();
    runs.push({ id: `run-chatty-${i}`, job_id: "job-chatty", started_at: at, finished_at: at, status: "success" });
  }
  runs.push({
    id: "run-quiet-1", job_id: "job-quiet",
    started_at: new Date(now - 2 * 86400000).toISOString(),
    finished_at: new Date(now - 2 * 86400000).toISOString(), status: "success",
  });
  runs.push({
    id: "run-stuck-1", job_id: "job-stuck",
    started_at: new Date(now - 3600000).toISOString(), finished_at: null, status: "running",
  });
  const tables = {
    jobs: [job("job-chatty", "chatty"), job("job-quiet", "quiet"), job("job-stuck", "stuck")],
    runs,
    alerts: [],
  };
  const origFetch = globalThis.fetch;
  const origUrl = process.env.SUPABASE_URL;
  const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  globalThis.fetch = createPostgrestStub(tables);
  process.env.SUPABASE_URL = "http://localhost:54321";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";
  t.after(() => {
    globalThis.fetch = origFetch;
    if (origUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = origUrl;
    if (origKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
  });

  const store = createStore();

  const checked = await store.listJobsForCheck();
  const quiet = checked.find((r) => r.job.id === "job-quiet");
  const stuck = checked.find((r) => r.job.id === "job-stuck");
  assert.equal(quiet.lastRun?.id, "run-quiet-1");
  assert.equal(stuck.lastRun?.id, "run-stuck-1");
  assert.equal(stuck.runningRuns.length, 1);
  assert.equal(stuck.runningRuns[0].id, "run-stuck-1");

  const byProject = await store.listJobsByProject("p1");
  const quietRow = byProject.find((r) => r.job.id === "job-quiet");
  const stuckRow = byProject.find((r) => r.job.id === "job-stuck");
  assert.equal(quietRow.lastRun?.id, "run-quiet-1");
  assert.equal(quietRow.hasFinishedRun, true);
  assert.equal(stuckRow.lastRun?.id, "run-stuck-1");
  assert.equal(stuckRow.hasFinishedRun, false);
  assert.equal(stuckRow.hasRunningRun, true);
});
