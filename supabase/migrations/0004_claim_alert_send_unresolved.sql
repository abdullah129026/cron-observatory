-- 0004: claim_alert_send must not claim a resolved alert. A failure
-- alert queued while Slack was down, then resolved by a recovery run,
-- was still sent by the retry sweep once the webhook came back: a
-- stale failure message after the recovery message. The store queries
-- filter resolved_at too; this closes the list-then-claim race.
-- SECURITY DEFINER, service_role only, same as 0003.

create or replace function public.claim_alert_send(p_alert_id uuid)
returns setof public.alerts
language sql
security definer
set search_path = public
as $$
  update public.alerts
  set sending_started_at = now(), send_attempts = send_attempts + 1
  where id = p_alert_id
    and sent_at is null
    and resolved_at is null
    and send_failed = false
    and (sending_started_at is null
      or sending_started_at < now() - interval '5 minutes')
  returning *;
$$;

revoke all on function public.claim_alert_send(uuid) from public;
grant execute on function public.claim_alert_send(uuid) to service_role;
