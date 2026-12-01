-- 0011 · Active Income winner, referral lock, Pay-online switch, several payment screenshots
--
-- * leaderboard() also returns topDirect: the one member with the highest DIRECT income.
-- * A member gets a referral code only once a package is active. Codes that unpaid members
--   already have are kept (so an old link works again after purchase) but cannot be used.
-- * The direct referrer must always hold an active package to earn.
-- * app_settings.onlinePayment: admin switch for Pay online, off to begin with.
-- * purchases.manual_proof_paths: up to 5 screenshots (manual_proof_path stays the first one).
begin;

alter table purchases add column if not exists manual_proof_paths text[] not null default '{}';

insert into app_settings(key, value) values ('onlinePayment', '{"enabled": false}')
on conflict (key) do nothing;

update app_settings set value = value || '{"directRequiresActivePackage": true}'::jsonb where key = 'commission';
alter table app_settings drop constraint if exists commission_requires_package;
alter table app_settings add constraint commission_requires_package
  check (key <> 'commission' or coalesce((value->>'directRequiresActivePackage')::boolean, true));

-- ───────────────────────── referral lock ─────────────────────────
alter table profiles alter column referral_code drop not null;

create or replace function profile_referral_guard() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.sponsor_id is not null and not exists (
      select 1 from profiles s where s.id = new.sponsor_id and (s.role = 'admin' or s.active_package_id is not null)
    ) then
      raise exception 'INVALID_REFERRAL: this referral code is not active yet';
    end if;
    if new.role <> 'admin' and new.active_package_id is null then
      new.referral_code := null;
    end if;
  end if;
  if new.referral_code is null and (new.role = 'admin' or new.active_package_id is not null) then
    new.referral_code := gen_referral_code();
  end if;
  return new;
end $$;

drop trigger if exists t_profile_referral_guard on profiles;
create trigger t_profile_referral_guard before insert or update of active_package_id, role, referral_code on profiles
  for each row execute function profile_referral_guard();

-- ───────────────────────── leaderboard ─────────────────────────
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
      'me', (select jsonb_build_object('rank', r.rank, 'total', r.total) from ranked r where r.user_id = p_user),
      -- Active Income winner: direct commission (level 0) only, exactly one member.
      'topDirect', (
        select jsonb_build_object('userId', p.id, 'name', p.full_name, 'userCode', p.user_code,
                                  'avatarPath', p.avatar_path, 'total', d.total)
          from (select c.beneficiary_id, sum(c.amount) as total, max(c.created_at) as last_at
                  from commissions c
                  join profiles b on b.id = c.beneficiary_id and b.role = 'user'
                 where c.level = 0 and c.status in ('credited', 'pending')
                   and c.created_at >= v_from and c.created_at < v_to
                 group by c.beneficiary_id
                having sum(c.amount) > 0
                 order by total desc, last_at asc, c.beneficiary_id
                 limit 1) d
          join profiles p on p.id = d.beneficiary_id)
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

commit;
