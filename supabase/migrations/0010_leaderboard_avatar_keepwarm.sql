-- 0010 · Earnings leaderboard, profile photos, API keep-warm
--
-- Leaderboard
-- * Ranks members by commission earned (direct + generation + turnover, status credited or
--   pending) whose row was created inside the period. Periods follow IST calendar boundaries:
--   daily = today, weekly = Monday–Sunday, monthly = calendar month. A new period starts
--   automatically at IST midnight, so no reset job is needed and past periods stay queryable
--   (p_offset = 1 is the previous day/week/month, and so on).
-- * Ties: whoever reached the total first (earlier last commission) ranks higher.
-- * Admin accounts are never ranked.
--
-- Profile photos
-- * profiles.avatar_path points into the private `uploads` bucket (signed URLs only).
--
-- Keep-warm
-- * The API runs on a host that sleeps after ~15 idle minutes, which made the first page load
--   take ~30 s. pg_cron + pg_net call the health endpoint every 10 minutes so it stays awake.

alter table profiles add column if not exists avatar_path text;

create index if not exists commissions_created_idx on commissions(created_at) where status in ('credited', 'pending');

create or replace function leaderboard(p_period text, p_offset int default 0, p_limit int default 50, p_user uuid default null)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  v_now   timestamp := now() at time zone 'Asia/Kolkata';
  v_start timestamp;
  v_end   timestamp;
  v_from  timestamptz;
  v_to    timestamptz;
begin
  if p_period not in ('daily', 'weekly', 'monthly') then
    raise exception 'INVALID_PERIOD: period must be daily, weekly or monthly';
  end if;
  if p_offset < 0 or p_offset > 400 then
    raise exception 'INVALID_PERIOD: history goes back at most 400 periods';
  end if;

  v_start := case p_period
    when 'daily'  then date_trunc('day', v_now)   - make_interval(days => p_offset)
    when 'weekly' then date_trunc('week', v_now)  - make_interval(weeks => p_offset)
    else               date_trunc('month', v_now) - make_interval(months => p_offset)
  end;
  v_end := v_start + case p_period when 'daily' then interval '1 day' when 'weekly' then interval '1 week' else interval '1 month' end;
  v_from := v_start at time zone 'Asia/Kolkata';
  v_to   := v_end at time zone 'Asia/Kolkata';

  return (
    with totals as (
      select c.beneficiary_id as user_id, sum(c.amount) as total, max(c.created_at) as last_at
        from commissions c
        join profiles p on p.id = c.beneficiary_id and p.role = 'user'
       where c.status in ('credited', 'pending')
         and c.created_at >= v_from and c.created_at < v_to
       group by c.beneficiary_id
      having sum(c.amount) > 0
    ), ranked as (
      select t.*, row_number() over (order by t.total desc, t.last_at asc) as rank from totals t
    )
    select jsonb_build_object(
      'period', p_period,
      'offset', p_offset,
      'start', v_from,
      'end', v_to,
      'participants', (select count(*) from ranked),
      'entries', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'rank', r.rank, 'userId', r.user_id, 'name', p.full_name, 'userCode', p.user_code,
                 'avatarPath', p.avatar_path, 'total', r.total) order by r.rank)
          from ranked r join profiles p on p.id = r.user_id
         where r.rank <= p_limit), '[]'::jsonb),
      'me', (select jsonb_build_object('rank', r.rank, 'total', r.total) from ranked r where r.user_id = p_user)
    )
  );
end;
$$;

-- Same privileges as 0002: only the API (service_role) may call it.
revoke all on function leaderboard(text, int, int, uuid) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function leaderboard(text, int, int, uuid) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function leaderboard(text, int, int, uuid) to service_role;
  end if;
end $$;

-- ───────────────────────── keep the API awake ─────────────────────────
-- Change the URL if the API moves. Remove with: select cron.unschedule('keep-api-warm');
create extension if not exists pg_cron;
create extension if not exists pg_net;
do $$
begin
  if exists (select 1 from cron.job where jobname = 'keep-api-warm') then
    perform cron.unschedule('keep-api-warm');
  end if;
  perform cron.schedule('keep-api-warm', '*/10 * * * *',
    $job$ select net.http_get('https://skills-earn-api.onrender.com/api/health', timeout_milliseconds := 60000) $job$);
end $$;
