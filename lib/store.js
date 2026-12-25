// Data access over Supabase (service_role). One object of small
// functions; lib/ingest.js and lib/check.js take a store, so tests
// inject an in-memory fake with the same shape instead of a DB.
// Every function returns plain rows or null, and throws on DB error.
import { serviceClient } from "./db.js";
import { tickStrip } from "./state.js";

function mustRows(res, what) {
  if (res.error) throw new Error(`db ${what}: ${res.error.message}`);
  return res.data;
}

// PostgREST caps every response at 1000 rows (Supabase db-max-rows),
// so a plain select over more than 1000 rows silently returns a
// subset: jobs past the cap were never checked, and window stats and
// exports truncated with no error. Every unbounded read pages through
// here. build() returns a fresh query each call, ordered by something
// stable with a unique tiebreak (usually id), or rows can repeat or
// vanish between pages.
const PAGE_SIZE = 1000;
async function selectAll(what, build) {
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const batch = mustRows(await build().range(from, from + PAGE_SIZE - 1), what);
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return rows;
  }
}

export function createStore() {
  const db = serviceClient();
  if (!db) throw new Error("db unconfigured");
  const nowIso = () => new Date().toISOString();

  // Latest run per job, plus whether any run finished. One global
  // query with .limit(1000) let a chatty job fill the window and
  // starve quiet jobs of their lastRun, so the check tick skipped
  // them as New and stuck runs went untimed-out. One row per job
  // instead; job counts here are small and the tick already fans
  // out per job for alerts.
  async function latestRunInfo(jobId) {
    const res = await db.from("runs").select("job_id, started_at, finished_at, status")
      .eq("job_id", jobId).order("started_at", { ascending: false }).limit(1);
    const latest = mustRows(res, "list latest run")[0] ?? null;
    if (!latest || latest.status !== "running") {
      return { latest, hasFinishedRun: Boolean(latest) };
    }
    const fin = await db.from("runs").select("id")
      .eq("job_id", jobId).neq("status", "running").limit(1);
    return { latest, hasFinishedRun: mustRows(fin, "list finished run").length > 0 };
  }

  return {
    // --- API keys (ingest auth) ---
    async getKeyByHash(hash) {
      const res = await db.from("api_keys")
        .select("*, projects!inner(id, owner_id, deleted_at)")
        .eq("key_hash", hash)
        .is("revoked_at", null)
        .is("deleted_at", null)
        .single();
      if (res.error) return null; // no row: bad key, not a DB error
      const row = res.data;
      if (row.projects?.deleted_at) return null;
      return { ...row, project: row.projects };
    },
    async touchKeyLastUsed(key) {
      const oneHourAgo = new Date(Date.now() - 3600000).toISOString();
      await db.from("api_keys").update({ last_used_at: nowIso() })
        .eq("id", key.id)
        .or(`last_used_at.is.null,last_used_at.lt.${oneHourAgo}`);
    },
    async countLiveJobsForOwner(ownerId) {
      const projects = await selectAll("list projects", () =>
        db.from("projects").select("id").eq("owner_id", ownerId)
          .is("deleted_at", null).order("id"));
      // Chunked: one .in() over every project id makes a URL that
      // outgrows server limits long before the count is wrong.
      let total = 0;
      for (let i = 0; i < projects.length; i += 100) {
        const res = await db.from("jobs")
          .select("id", { count: "exact", head: true })
          .in("project_id", projects.slice(i, i + 100).map((p) => p.id))
          .is("deleted_at", null);
        if (res.error) throw new Error(`db count jobs: ${res.error.message}`);
        total += res.count ?? 0;
      }
      return total;
    },

    // --- jobs ---
    async getJobByName(projectId, name) {
      const res = await db.from("jobs").select("*")
        .eq("project_id", projectId).eq("name", name).is("deleted_at", null)
        .maybeSingle();
      if (res.error) throw new Error(`db get job: ${res.error.message}`);
      return res.data;
    },
    async getDeletedJobByName(projectId, name) {
      const res = await db.from("jobs").select("*")
        .eq("project_id", projectId).eq("name", name).not("deleted_at", "is", null)
        .maybeSingle();
      if (res.error) throw new Error(`db get deleted job: ${res.error.message}`);
      return res.data;
    },
    async getJobById(id) {
      const res = await db.from("jobs").select("*").eq("id", id).maybeSingle();
      if (res.error) throw new Error(`db get job: ${res.error.message}`);
      return res.data;
    },
    async createJob(projectId, fields) {
      return mustRows(
        await db.from("jobs").insert({ project_id: projectId, ...fields }).select().single(),
        "create job");
    },
    async updateJob(id, fields) {
      return mustRows(
        await db.from("jobs").update(fields).eq("id", id).select().single(),
        "update job");
    },
    async listJobsByProject(projectId) {
      const jobs = await selectAll("list jobs", () =>
        db.from("jobs").select("*").eq("project_id", projectId)
          .is("deleted_at", null).order("name").order("id"));
      if (jobs.length === 0) return [];
      const ids = jobs.map((j) => j.id);
      const infos = await Promise.all(ids.map((id) => latestRunInfo(id)));
      const byId = new Map(ids.map((id, i) => [id, infos[i]]));
      const alerts = await selectAll("list open alerts", () =>
        db.from("alerts").select("job_id, kind")
          .in("job_id", ids).is("resolved_at", null).order("id"));
      const running = await selectAll("list running runs", () =>
        db.from("runs").select("job_id").in("job_id", ids)
          .eq("status", "running").order("id"));
      return jobs.map((j) => ({
        job: j,
        lastRun: byId.get(j.id).latest,
        hasFinishedRun: byId.get(j.id).hasFinishedRun,
        openAlertKind: alerts.find((a) => a.job_id === j.id)?.kind ?? null,
        hasRunningRun: running.some((r) => r.job_id === j.id),
      }));
    },

    // --- runs ---
    async createRun(fields) {
      const res = await db.from("runs").insert(fields).select().single();
      if (res.error) {
        // run_uuid is unique: a retry of the same ping returns the
        // existing row instead of a duplicate (idempotency).
        if (res.error.code === "23505") {
          const existing = await db.from("runs").select("*")
            .eq("run_uuid", fields.run_uuid).single();
          if (!existing.error) return { run: existing.data, created: false };
        }
        throw new Error(`db create run: ${res.error.message}`);
      }
      return { run: res.data, created: true };
    },
    async getRunByUuid(runUuid) {
      const res = await db.from("runs").select("*").eq("run_uuid", runUuid).maybeSingle();
      if (res.error) throw new Error(`db get run: ${res.error.message}`);
      return res.data;
    },
    // Guarded finish: with a guard, the update only lands while the
    // run is still in that state, and returns null when another
    // writer got there first. Finish pings and the check tick race
    // each other (SDK retry vs original, finish vs timeout), and an
    // unguarded update let both writers run their side effects:
    // success status with a fresh failure alert, or the reverse.
    async finishRun(id, fields, guard) {
      let q = db.from("runs").update(fields).eq("id", id);
      if (guard?.status) q = q.eq("status", guard.status);
      if (guard && "finished_at" in guard) q = q.is("finished_at", guard.finished_at);
      const res = await q.select().maybeSingle();
      if (res.error) throw new Error(`db finish run: ${res.error.message}`);
      return res.data;
    },
    async listRunsForJob(jobId, limit, offset) {
      const res = await db.from("runs").select("*", { count: "exact" })
        .eq("job_id", jobId).order("started_at", { ascending: false })
        .range(offset, offset + limit - 1);
      if (res.error) throw new Error(`db list runs: ${res.error.message}`);
      return { rows: res.data, total: res.count ?? 0 };
    },
    async countSuccessfulRuns(jobId) {
      const res = await db.from("runs").select("id", { count: "exact", head: true })
        .eq("job_id", jobId).eq("status", "success");
      if (res.error) throw new Error(`db count successful runs: ${res.error.message}`);
      return res.count ?? 0;
    },
    async listRunsInWindow(jobId, sinceIso) {
      return selectAll("list runs in window", () =>
        db.from("runs").select("status, started_at, finished_at, duration_ms")
          .eq("job_id", jobId).gte("started_at", sinceIso)
          .order("started_at", { ascending: false })
          .order("id", { ascending: false }));
    },

    // --- alerts ---
    async claimAlert(fields) {
      const res = await db.rpc("claim_alert", {
        p_project_id: fields.project_id,
        p_job_id: fields.job_id,
        p_run_id: fields.run_id ?? null,
        p_kind: fields.kind,
        p_message: fields.message ?? "",
      });
      if (res.error) throw new Error(`db claim alert: ${res.error.message}`);
      return res.data?.[0] ?? null;
    },
    async claimAlertSend(id) {
      const res = await db.rpc("claim_alert_send", { p_alert_id: id });
      if (res.error) throw new Error(`db claim send: ${res.error.message}`);
      return res.data?.[0] ?? null;
    },
    async markAlertSent(id, now) {
      await db.from("alerts").update({ sent_at: now.toISOString() }).eq("id", id);
    },
    async markAlertSendFailed(id, giveUp) {
      await db.from("alerts").update({ send_failed: giveUp, sending_started_at: null }).eq("id", id);
    },
    async resolveOpenAlerts(jobId) {
      const res = await db.rpc("resolve_open_alerts", { p_job_id: jobId });
      if (res.error) throw new Error(`db resolve alerts: ${res.error.message}`);
      return res.data ?? [];
    },
    async resolveAlertKind(jobId, kind) {
      const res = await db.rpc("resolve_alert_kind", { p_job_id: jobId, p_kind: kind });
      if (res.error) throw new Error(`db resolve alert kind: ${res.error.message}`);
      return res.data ?? [];
    },
    async listUnsentAlerts() {
      return mustRows(
        await db.from("alerts")
          .select("*, jobs!inner(id, name, project_id), projects!inner(id, name, owner_id)")
          .is("sent_at", null).is("resolved_at", null).eq("send_failed", false)
          .order("created_at", { ascending: true }).limit(100),
        "list unsent alerts");
    },
    async listAlertsForJob(jobId, limit) {
      return mustRows(
        await db.from("alerts").select("*").eq("job_id", jobId)
          .order("created_at", { ascending: false }).limit(limit),
        "list alerts");
    },
    async countUnsentAlerts(projectId) {
      const res = await db.from("alerts")
        .select("id", { count: "exact", head: true })
        .eq("project_id", projectId).is("sent_at", null).is("resolved_at", null).eq("send_failed", false);
      if (res.error) throw new Error(`db count unsent: ${res.error.message}`);
      return res.count ?? 0;
    },

    // --- projects, keys, webhooks (dashboard) ---
    async listProjectsByOwner(ownerId) {
      return selectAll("list projects", () =>
        db.from("projects").select("*").eq("owner_id", ownerId)
          .is("deleted_at", null).order("created_at").order("id"));
    },
    async getProjectById(id) {
      const res = await db.from("projects").select("*").eq("id", id).maybeSingle();
      if (res.error) throw new Error(`db get project: ${res.error.message}`);
      return res.data;
    },
    async createProject(ownerId, name) {
      return mustRows(
        await db.from("projects").insert({ owner_id: ownerId, name }).select().single(),
        "create project");
    },
    async softDeleteProject(id) {
      const now = nowIso();
      await db.from("projects").update({ deleted_at: now }).eq("id", id);
      await db.from("jobs").update({ deleted_at: now }).eq("project_id", id).is("deleted_at", null);
      await db.from("api_keys").update({ revoked_at: now, deleted_at: now })
        .eq("project_id", id).is("deleted_at", null);
      await db.from("projects").update({ slack_webhook_enc: null, slack_enabled: false })
        .eq("id", id);
    },
    async listKeysByProject(projectId) {
      return selectAll("list keys", () =>
        db.from("api_keys").select("id, name, last_used_at, revoked_at, created_at")
          .eq("project_id", projectId).is("deleted_at", null)
          .order("created_at", { ascending: false })
          .order("id", { ascending: false }));
    },
    async createKey(projectId, name, hash) {
      return mustRows(
        await db.from("api_keys").insert({ project_id: projectId, name, key_hash: hash })
          .select("id, name, created_at").single(),
        "create key");
    },
    async revokeKey(id) {
      await db.from("api_keys").update({ revoked_at: nowIso() }).eq("id", id);
    },
    async getProjectWebhook(projectId) {
      const res = await db.rpc("get_project_webhook", { p_project_id: projectId });
      if (res.error) throw new Error(`db get webhook: ${res.error.message}`);
      return res.data ?? null;
    },
    async setProjectWebhook(projectId, url) {
      const res = await db.rpc("set_project_webhook", { p_project_id: projectId, p_url: url });
      if (res.error) throw new Error(`db set webhook: ${res.error.message}`);
    },
    async clearWebhook(projectId) {
      await db.from("projects")
        .update({ slack_webhook_enc: null, slack_enabled: false, slack_test_succeeded_at: null })
        .eq("id", projectId);
      // Queued unsent alerts are dropped with the webhook (docs 9).
      await db.from("alerts").update({ send_failed: true })
        .eq("project_id", projectId).is("sent_at", null);
    },
    async recordWebhookFailure(projectId) {
      const p = await db.from("projects").select("slack_consecutive_failures")
        .eq("id", projectId).single();
      const n = (p.data?.slack_consecutive_failures ?? 0) + 1;
      await db.from("projects").update({ slack_consecutive_failures: n }).eq("id", projectId);
      return n;
    },
    async recordWebhookSuccess(projectId, testSucceeded) {
      const fields = { slack_consecutive_failures: 0 };
      if (testSucceeded) fields.slack_test_succeeded_at = nowIso();
      await db.from("projects").update(fields).eq("id", projectId);
    },

    // --- monitor heartbeat ---
    async getMeta() {
      const res = await db.from("meta").select("*").eq("id", 1).single();
      if (res.error) throw new Error(`db meta: ${res.error.message}`);
      return res.data;
    },
    async updateMetaCheck(now) {
      await db.from("meta").update({ last_check_at: now.toISOString() }).eq("id", 1);
    },
    async listJobsForCheck() {
      // Schedule-less jobs ride along for the stuck-run sweep only;
      // runCheck skips their missed-run section. Excluding them
      // here left a lost finish ping running forever, reading Up.
      const jobs = await selectAll("list jobs for check", () =>
        db.from("jobs").select("*").is("deleted_at", null).order("id"));
      if (jobs.length === 0) return [];
      const ids = jobs.map((j) => j.id);
      const infos = await Promise.all(ids.map((id) => latestRunInfo(id)));
      const byId = new Map(ids.map((id, i) => [id, infos[i]]));
      // Running runs ride a separate query, with id: the tick
      // finishes stuck runs by id, and the old shared window never
      // selected it, so finishRun got undefined.
      // No .in(job ids) here: the id list itself outgrows URL limits
      // as jobs grow. Running runs and open alerts are the small sets;
      // fetch them whole (paged) and match in memory below.
      const running = await selectAll("list running runs", () =>
        db.from("runs").select("id, job_id, started_at, finished_at, status")
          .eq("status", "running").order("id"));
      const alerts = await selectAll("list open alerts for check", () =>
        db.from("alerts").select("job_id, kind, created_at")
          .is("resolved_at", null).order("id"));
      return jobs.map((j) => ({
        job: j,
        lastRun: byId.get(j.id).latest,
        runningRuns: running.filter((r) => r.job_id === j.id),
        openAlerts: alerts.filter((a) => a.job_id === j.id),
      }));
    },

    // --- export / account ---
    async exportForOwner(ownerId) {
      const projects = await this.listProjectsByOwner(ownerId);
      const out = { exported_at: nowIso(), projects: [] };
      for (const p of projects) {
        const jobs = await selectAll("export jobs", () =>
          db.from("jobs").select("*").eq("project_id", p.id)
            .is("deleted_at", null).order("id"));
        const keys = await this.listKeysByProject(p.id);
        const jobIds = jobs.map((j) => j.id);
        const runs = jobIds.length ? await selectAll("export runs", () =>
          db.from("runs").select("*").in("job_id", jobIds)
            .order("started_at", { ascending: false })
            .order("id", { ascending: false })) : [];
        const alerts = jobIds.length ? await selectAll("export alerts", () =>
          db.from("alerts").select("*").in("job_id", jobIds)
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })) : [];
        out.projects.push({
          ...p, slack_webhook_enc: undefined, slack_webhook_present: Boolean(p.slack_webhook_enc),
          jobs, api_keys: keys, runs, alerts,
        });
      }
      return out;
    },
    async deleteAccountData(ownerId) {
      const projects = await this.listProjectsByOwner(ownerId);
      for (const p of projects) await this.softDeleteProject(p.id);
    },

    // --- demo strip (public landing page) ---
    // The landing page renders from real demo data only (docs 1).
    // Returns null when the demo project or its job does not exist
    // yet; the page then renders hollow ticks with an honest caption.
    async getDemoStrip() {
      const projectRes = await db.from("projects").select("id").eq("name", "demo")
        .is("deleted_at", null).order("created_at").limit(1).maybeSingle();
      if (projectRes.error) throw new Error(`db demo project: ${projectRes.error.message}`);
      if (!projectRes.data) return null;
      const jobRes = await db.from("jobs").select("id, name").eq("project_id", projectRes.data.id)
        .eq("name", "nightly-backup").is("deleted_at", null).maybeSingle();
      if (jobRes.error) throw new Error(`db demo job: ${jobRes.error.message}`);
      if (!jobRes.data) return null;
      const since = new Date(Date.now() - 30 * 86400000).toISOString();
      const runs = await selectAll("demo runs", () =>
        db.from("runs").select("status, started_at").eq("job_id", jobRes.data.id)
          .gte("started_at", since).order("started_at", { ascending: false })
          .order("id", { ascending: false }));
      const missed = await selectAll("demo missed", () =>
        db.from("alerts").select("created_at").eq("job_id", jobRes.data.id)
          .eq("kind", "missed").gte("created_at", since).order("id"));
      const failed = mustRows(
        await db.from("runs").select("started_at, exit_error, log_excerpt").eq("job_id", jobRes.data.id)
          .eq("status", "failed").order("started_at", { ascending: false }).limit(1),
        "demo failure");
      const alert = mustRows(
        await db.from("alerts").select("message, created_at").eq("job_id", jobRes.data.id)
          .eq("kind", "failure").order("created_at", { ascending: false }).limit(1),
        "demo alert");
      return {
        jobName: jobRes.data.name,
        strip: tickStrip(runs, missed, 30, new Date()),
        failure: failed[0] ?? null,
        alert: alert[0] ?? null,
      };
    },
  };
}
