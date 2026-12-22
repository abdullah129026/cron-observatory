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
  if (op === "gte") return rows.filter((r) => String(r[key]) >= raw);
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
    // PostgREST server cap: at most 1000 rows per response, ranged
    // or not. range() arrives as offset + limit params.
    const total = rows.length;
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 1000), 1000);
    rows = rows.slice(offset, offset + limit);
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => {
        const n = name.toLowerCase();
        if (n === "content-type") return "application/json";
        if (n === "content-range") return `0-${Math.max(rows.length - 1, 0)}/${total}`;
        return null;
      } },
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

function setupStore(t, tables) {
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
  return createStore();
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
  const store = setupStore(t, tables);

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

// The 1000-row cap class: every unbounded read must page, or rows past
// the cap silently vanish (jobs never checked, stats and exports
// truncated). Ids are zero-padded so string order is numeric order.
const pad = (i) => String(i).padStart(4, "0");

test("store: check tick pages past 1000 jobs, running runs, and open alerts", async (t) => {
  const now = new Date().toISOString();
  const jobs = Array.from({ length: 1005 }, (_, i) => job(`job-${pad(i)}`, `j${i}`));
  const runs = Array.from({ length: 1005 }, (_, i) => ({
    id: `run-${pad(i)}`, job_id: "job-0000", started_at: now, finished_at: null, status: "running",
  }));
  runs.push({ id: "run-zzzz", job_id: "job-1004", started_at: now, finished_at: null, status: "running" });
  const alerts = Array.from({ length: 1005 }, (_, i) => ({
    id: `alert-${pad(i)}`, job_id: "job-0000", kind: "missed", created_at: now, resolved_at: null,
  }));
  alerts.push({ id: "alert-zzzz", job_id: "job-1004", kind: "failure", created_at: now, resolved_at: null });
  const store = setupStore(t, { jobs, runs, alerts });

  const checked = await store.listJobsForCheck();
  assert.equal(checked.length, 1005);
  const last = checked.find((r) => r.job.id === "job-1004");
  assert.equal(last.runningRuns.length, 1);
  assert.equal(last.openAlerts.length, 1);
  assert.equal(checked[0].runningRuns.length, 1005);
});

test("store: project job list pages open alerts and running runs", async (t) => {
  const now = new Date().toISOString();
  const alerts = Array.from({ length: 1005 }, (_, i) => ({
    id: `alert-${pad(i)}`, job_id: "job-a", kind: "missed", created_at: now, resolved_at: null,
  }));
  alerts.push({ id: "alert-zzzz", job_id: "job-b", kind: "failure", created_at: now, resolved_at: null });
  const runs = Array.from({ length: 1005 }, (_, i) => ({
    id: `run-${pad(i)}`, job_id: "job-a", started_at: now, finished_at: null, status: "running",
  }));
  runs.push({ id: "run-zzzz", job_id: "job-b", started_at: now, finished_at: null, status: "running" });
  const store = setupStore(t, { jobs: [job("job-a", "a"), job("job-b", "b")], runs, alerts });

  const rows = await store.listJobsByProject("p1");
  const b = rows.find((r) => r.job.id === "job-b");
  assert.equal(b.openAlertKind, "failure");
  assert.equal(b.hasRunningRun, true);
});

test("store: 30-day run window and export page past 1000 rows", async (t) => {
  const base = Date.now();
  const runs = Array.from({ length: 1005 }, (_, i) => {
    const at = new Date(base - i * 60000).toISOString();
    return { id: `run-${pad(i)}`, job_id: "job-a", started_at: at, finished_at: at, status: "success", duration_ms: 5 };
  });
  const alerts = Array.from({ length: 1005 }, (_, i) => ({
    id: `alert-${pad(i)}`, job_id: "job-a", kind: "missed",
    created_at: new Date(base - i * 60000).toISOString(), resolved_at: null,
  }));
  const store = setupStore(t, {
    projects: [{ id: "p1", owner_id: "o1", name: "x", deleted_at: null, slack_webhook_enc: null, created_at: new Date(base).toISOString() }],
    jobs: [job("job-a", "a")], runs, alerts, api_keys: [],
  });

  const window = await store.listRunsInWindow("job-a", new Date(base - 30 * 86400000).toISOString());
  assert.equal(window.length, 1005);
  assert.equal(window[0].id, "run-0000");

  const exported = await store.exportForOwner("o1");
  assert.equal(exported.projects[0].runs.length, 1005);
  assert.equal(exported.projects[0].alerts.length, 1005);
});

test("store: owner projects, keys, and live-job count page past 1000", async (t) => {
  const now = new Date().toISOString();
  const projects = Array.from({ length: 1005 }, (_, i) => ({
    id: `p-${pad(i)}`, owner_id: "o1", name: `p${i}`, deleted_at: null, created_at: now,
  }));
  const jobs = [0, 1, 2].map((i) => ({ ...job(`job-${i}`, `j${i}`), project_id: "p-1004" }));
  const api_keys = Array.from({ length: 1005 }, (_, i) => ({
    id: `key-${pad(i)}`, project_id: "p-0000", name: `k${i}`,
    last_used_at: null, revoked_at: null, deleted_at: null, created_at: now,
  }));
  const store = setupStore(t, { projects, jobs, api_keys });

  assert.equal((await store.listProjectsByOwner("o1")).length, 1005);
  assert.equal((await store.listKeysByProject("p-0000")).length, 1005);
  assert.equal(await store.countLiveJobsForOwner("o1"), 3);
});
