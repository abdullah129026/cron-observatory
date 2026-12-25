# Changelog

## 0.1.10 - 2026-12-25

- Fix concurrent finish pings and the check tick both winning a run: finish was check-then-act over an unguarded update, so an SDK retry racing the original (one ok, one failed) ran both side-effect paths, leaving a success status with a fresh open failure alert, or a failed status with alerts resolved and a recovery sent. A finish landing as the tick timed the run out had the same shape, as did two ticks timing out one stuck run. The store update is now guarded on the expected status (and on finished_at still being null for a late finish after a timeout, so the first late finish wins too), and the loser returns as a late finish with no side effects. Two new barrier-interleaved tests cover finish-vs-finish and tick-vs-tick; both fail on the old code.
- Fix schedule-less jobs never timing out: the check tick excluded schedule_kind none jobs entirely, but the stuck-run sweep lives in that loop, so a job auto-registered without a schedule (the SDK wrap form) whose finish ping was lost stayed running forever, sent no alert, and read Up. Schedule-less jobs now ride the tick for the stuck sweep only and skip the missed-run section. One new test covers the timeout plus no missed alert for a quiet schedule-less job; it fails on the old code.

## 0.1.9 - 2026-12-22

- Fix reads silently truncating at the PostgREST 1000-row cap: the check tick listed scheduled jobs, running runs, and open alerts with plain selects, so past 1000 rows jobs were never checked and stuck runs and open alerts vanished from the tick. The same cap truncated the 30-day run window behind the dashboard stats, account exports (runs and alerts were hard-limited to the newest 1000), project job lists, and owner project/key lists, and the live-job count read only the first 1000 projects before counting. Every unbounded read in lib/store.js now pages with range() under a stable order with an id tiebreak; the tick fetches running runs and open alerts whole instead of an .in() list of every job id, and the job count chunks its project ids. Four new cap-enforcing stub tests in test/store.test.js cover the tick, project list, window/export, and owner lists/count; all fail on the old code.

## 0.1.8 - 2026-12-15

- Fix duplicate finish pings rewriting a finished run: the late-finish branch caught every non-running status, so an SDK finish retry arriving after the first finish landed overwrote `finished_at`, inflated `duration_ms` to the retry time (corrupting the duration stats derived from it), and a stray `ok: true` erased `exit_error` and `log_excerpt` on a failed run while its alert stayed open. Pings are documented as idempotent by `run_uuid`; now only a timed-out run gets the late-finish update, and an already success/failed run returns untouched. One new test covers the retry and the stray ok flip; it fails on the old code.

## 0.1.7 - 2026-12-14

- Fix frequent schedules never alerting when they die: grace was measured from the most recent expected time, which for a job whose period is shorter than its grace (the default for every cron job running every 6 minutes or faster, and for 60s interval jobs) is always inside grace, so a dead job read Late forever, never Down, and never sent a missed alert. Grace now runs from the first expected time no run covered, via one shared `firstUncovered` helper used by both the check tick and the status view, so the dashboard and the alert agree. A long outage still sends exactly one alert, and its expected time is now the first missed run. Three new tests cover frequent cron, frequent interval, and the status view; all fail on the old code.

## 0.1.6 - 2026-12-13

- Fix healthy scheduled jobs showing Late, then Down, all day: the display status never checked whether the last run covered the most recent expected time, and that expected time is always in the past, so any cron or interval job with an on-time success read Late inside grace and Down after it. `statusFor` now passes the same covered check the alert tick already used (`lastStart >= window.last`) into `deriveStatus`, which returns Up for a covered expected run. Open alerts still win, and a genuinely missed run still goes Late then Down. Three new tests in test/jobview.test.js cover the on-time, missed, and interval cases; the on-time and interval tests fail on the old code.

## 0.1.5 — 2026-12-12

- Fixed stale failure alerts sent after recovery: an alert queued while Slack was down and then resolved by a successful run was still picked up by the retry sweep once the webhook came back, sending the failure message after the recovery one, and it counted as queued forever. `listUnsentAlerts` and `countUnsentAlerts` now filter `resolved_at is null`, and migration `0004_claim_alert_send_unresolved.sql` adds the same check to the atomic claim so the list-then-claim race cannot send it either. A new test in test/alerts.test.js proves a resolved-but-unsent alert is never attempted, counted, or claimed. The test fails on the old code. Apply migration 0004 in the Supabase SQL editor; the store-side filter works without it, the claim race needs it.

## 0.1.4 — 2026-12-10

- Fixed `job_first_green` firing more than once: the check listed only the 2 newest runs, so a success after a failure re-fired the event whenever the earlier success had fallen out of the window. The check now counts all successful runs for the job (new `countSuccessfulRuns` store method) and fires only when the count is 1. A new test in test/ingest.test.js proves it: success, success, failure, success fires the event exactly once. The test fails on the old code.

## 0.1.3 — 2026-12-09

- Fixed a cross-project run leak in ingest: a start ping retrying a `run_uuid` from another project got that run echoed back, while finish already 404s foreign runs. `startRun` now throws the same 404 when the existing run belongs to another project. A new test in test/ingest.test.js proves it: the retry 404s and no second run is created. The test fails on the old code.

## 0.1.2 — 2026-12-08

- Fixed the check tick skipping quiet jobs: listJobsForCheck and listJobsByProject fetched recent runs with one global .limit(1000), so a chatty job filled the window and quiet jobs lost their lastRun. The tick then treated them as New and never alerted on them. Both now fetch the latest run per job.
- Fixed stuck runs never timing out: the running runs in the check query had no id, so finishRun got undefined. Running runs now ride a separate query that selects id.
- Added a regression test for both (test/store.test.js): a stubbed PostgREST fetch with a chatty job holding 1005 runs proves the quiet job keeps its lastRun and the stuck run keeps its id. The test fails on the old code and passes on the new.

## 0.1.1 — 2026-12-07

- Fixed silent 500s: routeError now logs the error before returning the generic 500, so unexpected route failures show up in the log drain.
- Fixed late finishes leaving finished_at null: a finish after a timeout now stamps finished_at like a normal finish, so run history shows when the job actually ended.

## 0.1.0 — 2026-11-09

First launch-ready release.

- SDK: `wrap(name, { schedule, timezone }, fn)` pings start and finish, captures the failed-log excerpt, never throws, never stalls the job.
- Ingest: `POST /v1/runs/start` and `/v1/runs/finish`, per-project API-key auth, idempotent by `run_uuid`, 60 pings per minute per key, 10 jobs per account.
- Detection: a check tick compares each job's expected run against actual pings. Inside grace is Late, past grace is Down, a start with no finish past `max_runtime` is Timed-out. Missed runs render as synthetic rows in run history.
- Alerts: one Slack message per incident until recovery, claim-then-send so a crashed isolate never double-sends, unsent alerts retried by the tick with backoff.
- Dashboard: urgency-sorted job table with 30-day tick strips, job detail with run history, p50 chart, alert history, schedule settings, and danger zone.
- Settings: projects, API keys (shown once), Slack webhook (encrypted, test send, health), data export, and two-step typed-DELETE account delete.
- Docs, onboarding, landing with a live demo strip, Terms and Privacy.
