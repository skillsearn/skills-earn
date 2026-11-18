-- 0009 · Partial withdrawal payments + upgrade commissions on by default
--
-- Withdrawals
-- * An admin can pay a withdrawal in several parts. Each part is a row in
--   `withdrawal_payments` (amount, reference, optional screenshot, admin, time).
--   Amounts are in NET terms (what is actually transferred to the member).
-- * Status `partially_paid` until paid_amount = net_amount, then `paid`.
-- * Ledger per part X: withdrawal_hold_release +X, successful_withdrawal −X (wallet
--   unchanged: the gross was already held). On the final part also
--   withdrawal_hold_release +charge, platform_charge −charge. Totals stay exactly
--   as before (−gross per paid withdrawal).
-- * A partially paid withdrawal cannot be rejected/failed (money already went out);
--   the remaining amount must be paid.
-- * Members may have several open requests at once (the old one-open rule is dropped).
--
-- Upgrades
-- * `upgrade.commissionable` defaults to true: an upgrade pays upline commissions on the
--   price difference only, exactly like a new purchase. `commissions(purchase_id, level)`
--   uniqueness + `commission_status` already prevent any double credit.

-- ───────────────────────── upgrades ─────────────────────────
update app_settings
   set value = value || '{"commissionable": true}'::jsonb
 where key = 'upgrade' and coalesce((value->>'commissionBaseBps')::int, 0) > 0;
update app_settings
   set value = value || '{"commissionable": true, "commissionBaseBps": 10000}'::jsonb
 where key = 'upgrade' and coalesce((value->>'commissionBaseBps')::int, 0) = 0;

-- ───────────────────────── withdrawals ─────────────────────────
drop index if exists withdrawals_one_open_idx;

alter table withdrawals drop constraint if exists withdrawals_status_check;
alter table withdrawals add constraint withdrawals_status_check
  check (status in ('requested','under_review','approved','processing','partially_paid','paid','rejected','failed'));

alter table withdrawals add column if not exists paid_amount numeric(14,2) not null default 0;
update withdrawals set paid_amount = net_amount where status = 'paid' and paid_amount = 0;
alter table withdrawals drop constraint if exists withdrawals_paid_amount_check;
alter table withdrawals add constraint withdrawals_paid_amount_check check (paid_amount >= 0 and paid_amount <= net_amount);

create table if not exists withdrawal_payments (
  id               uuid primary key default gen_random_uuid(),
  withdrawal_id    uuid not null references withdrawals(id),
  amount           numeric(14,2) not null check (amount > 0),
  reference        text not null check (length(trim(reference)) > 0),
  proof_path       text,
  note             text,
  remaining_after  numeric(14,2) not null,
  paid_by          uuid references profiles(id),
  created_at       timestamptz not null default now()
);
create index if not exists withdrawal_payments_wd_idx on withdrawal_payments(withdrawal_id, created_at);
create unique index if not exists withdrawal_payments_ref_uq on withdrawal_payments(withdrawal_id, lower(trim(reference)));
alter table withdrawal_payments enable row level security;

-- Existing paid withdrawals get one history row so totals reconcile.
insert into withdrawal_payments(withdrawal_id, amount, reference, remaining_after, paid_by, created_at)
select w.id, w.net_amount, coalesce(nullif(trim(w.payment_reference), ''), 'legacy-' || w.id), 0, w.reviewed_by, coalesce(w.paid_at, w.updated_at)
  from withdrawals w
 where w.status = 'paid'
   and not exists (select 1 from withdrawal_payments p where p.withdrawal_id = w.id);

create or replace function request_withdrawal(
  p_user uuid, p_amount numeric, p_method text, p_details jsonb
) returns withdrawals
language plpgsql as $$
declare
  s jsonb := get_setting('withdrawal');
  v_amount numeric := money_round(p_amount);
  v_bps int := coalesce((s->>'chargeBps')::int, 500);
  v_charge numeric;
  v_prof profiles;
  v_w withdrawals;
begin
  select * into v_prof from profiles where id = p_user for update;
  if not found then raise exception 'USER_NOT_FOUND: user not found'; end if;
  if v_prof.status <> 'active' then raise exception 'ACCOUNT_SUSPENDED: account is suspended'; end if;
  if not coalesce((s->>'processingEnabled')::boolean, true) then
    raise exception 'WITHDRAWALS_PAUSED: withdrawals are temporarily paused';
  end if;
  if not withdrawal_window_open(s) then
    raise exception 'WINDOW_CLOSED: withdrawal requests are not open today';
  end if;
  if v_amount < coalesce((s->>'minAmount')::numeric, 0) then
    raise exception 'BELOW_MINIMUM: minimum withdrawal is %', fmt_inr((s->>'minAmount')::numeric);
  end if;

  v_charge := money_round(v_amount * v_bps / 10000.0);

  insert into withdrawals(user_id, gross_amount, charge_bps, charge_amount, net_amount, method, payout_details)
  values (p_user, v_amount, v_bps, v_charge, v_amount - v_charge, p_method, p_details)
  returning * into v_w;

  insert into withdrawal_events(withdrawal_id, from_status, to_status, actor_id)
  values (v_w.id, null, 'requested', p_user);

  -- raises INSUFFICIENT_BALANCE if the wallet (already net of other holds) is short
  perform ledger_post(p_user, 'withdrawal_hold', -v_amount, 'Withdrawal request hold',
                      null, null, v_w.id, null,
                      jsonb_build_object('gross', v_amount, 'charge', v_charge, 'net', v_amount - v_charge));

  perform notify_user(p_user, 'withdrawal', 'Withdrawal requested',
    'Gross ' || fmt_inr(v_amount) || ' · charge ' || fmt_inr(v_charge) || ' · net ' || fmt_inr(v_amount - v_charge),
    '/app/withdrawals');
  return v_w;
end $$;

-- Records one (partial or final) payment of a withdrawal. Amount is net money sent.
create or replace function record_withdrawal_payment(
  p_id uuid, p_amount numeric, p_reference text, p_actor uuid,
  p_proof_path text default null, p_note text default null
) returns withdrawals
language plpgsql as $$
declare
  v_w withdrawals;
  v_before jsonb;
  v_amount numeric := money_round(p_amount);
  v_ref text := trim(coalesce(p_reference, ''));
  v_remaining numeric;
  v_to text;
begin
  select * into v_w from withdrawals where id = p_id for update;
  if not found then raise exception 'WITHDRAWAL_NOT_FOUND: withdrawal not found'; end if;
  v_before := to_jsonb(v_w);

  if v_w.status not in ('requested','under_review','approved','processing','partially_paid') then
    raise exception 'INVALID_TRANSITION: cannot record a payment on a % withdrawal', replace(v_w.status, '_', ' ');
  end if;
  if v_w.payout_id is not null or v_w.payout_status = 'initiating' then
    raise exception 'PAYOUT_IN_PROGRESS: a RazorpayX payout exists for this withdrawal';
  end if;
  if v_ref = '' then
    raise exception 'REFERENCE_REQUIRED: payment reference is required';
  end if;
  if v_amount is null or v_amount <= 0 then
    raise exception 'INVALID_AMOUNT: paid amount must be greater than zero';
  end if;
  v_remaining := v_w.net_amount - v_w.paid_amount;
  if v_amount > v_remaining then
    raise exception 'AMOUNT_EXCEEDS_REMAINING: only % is remaining', fmt_inr(v_remaining);
  end if;
  if exists (select 1 from withdrawal_payments where withdrawal_id = p_id and lower(trim(reference)) = lower(v_ref)) then
    raise exception 'DUPLICATE_REFERENCE: this payment reference is already recorded for this withdrawal';
  end if;

  v_remaining := v_remaining - v_amount;
  v_to := case when v_remaining = 0 then 'paid' else 'partially_paid' end;

  insert into withdrawal_payments(withdrawal_id, amount, reference, proof_path, note, remaining_after, paid_by)
  values (p_id, v_amount, v_ref, p_proof_path, nullif(trim(p_note), ''), v_remaining, p_actor);

  perform ledger_post(v_w.user_id, 'withdrawal_hold_release', v_amount,
                      'Withdrawal hold released for payout', null, null, v_w.id, null, null, p_actor);
  perform ledger_post(v_w.user_id, 'successful_withdrawal', -v_amount,
                      case when v_to = 'paid' and v_w.paid_amount = 0 then 'Withdrawal paid · ref ' || v_ref
                           else 'Withdrawal part payment · ref ' || v_ref end,
                      null, null, v_w.id, null,
                      jsonb_build_object('reference', v_ref, 'remaining', v_remaining), p_actor);
  if v_to = 'paid' and v_w.charge_amount > 0 then
    perform ledger_post(v_w.user_id, 'withdrawal_hold_release', v_w.charge_amount,
                        'Withdrawal hold released (platform charge)', null, null, v_w.id, null, null, p_actor);
    perform ledger_post(v_w.user_id, 'platform_charge', -v_w.charge_amount,
                        'Platform charge ' || fmt_pct(v_w.charge_bps) || ' on ' || fmt_inr(v_w.gross_amount),
                        null, null, v_w.id, null, null, p_actor);
  end if;

  update withdrawals
     set status = v_to,
         paid_amount = paid_amount + v_amount,
         payout_provider = coalesce(payout_provider, 'manual'),
         payment_reference = v_ref,
         admin_note = coalesce(nullif(trim(p_note), ''), admin_note),
         reviewed_by = p_actor,
         paid_at = case when v_to = 'paid' then now() else paid_at end
   where id = p_id
   returning * into v_w;

  insert into withdrawal_events(withdrawal_id, from_status, to_status, actor_id, note)
  values (p_id, v_before->>'status', v_to, p_actor,
          fmt_inr(v_amount) || ' paid · ref ' || v_ref || ' · remaining ' || fmt_inr(v_remaining));

  perform write_audit(p_actor, 'withdrawal.payment', 'withdrawal', p_id::text, v_before, to_jsonb(v_w));

  perform notify_user(v_w.user_id, 'withdrawal',
    case when v_to = 'paid' then 'Withdrawal fully paid: ' || fmt_inr(v_w.net_amount)
         else 'Partial payment received: ' || fmt_inr(v_amount) end,
    'Paid ' || fmt_inr(v_amount) || ' (ref ' || v_ref || ') · total paid ' || fmt_inr(v_w.paid_amount)
      || ' of ' || fmt_inr(v_w.net_amount) || ' · remaining balance ' || fmt_inr(v_remaining),
    '/app/withdrawals');
  return v_w;
end $$;

-- Same state machine as 0002, plus: partially_paid is closed to plain transitions
-- (only record_withdrawal_payment moves it) and a full 'paid' records a payment row.
create or replace function transition_withdrawal(
  p_id uuid, p_to text, p_actor uuid, p_note text default null, p_reference text default null
) returns withdrawals
language plpgsql as $$
declare
  v_w withdrawals;
  v_before jsonb;
  v_allowed boolean;
begin
  select * into v_w from withdrawals where id = p_id for update;
  if not found then raise exception 'WITHDRAWAL_NOT_FOUND: withdrawal not found'; end if;
  v_before := to_jsonb(v_w);

  v_allowed := case v_w.status
    when 'requested'    then p_to in ('under_review','approved','rejected')
    when 'under_review' then p_to in ('approved','rejected')
    when 'approved'     then p_to in ('processing','paid','rejected')
    when 'processing'   then p_to in ('paid','failed')
    else false end;
  if not v_allowed then
    raise exception 'INVALID_TRANSITION: cannot move withdrawal from % to %', v_w.status, p_to;
  end if;

  if p_to = 'paid' then
    if coalesce(trim(p_reference), '') = '' then
      raise exception 'REFERENCE_REQUIRED: payment reference is required to mark as paid';
    end if;
    perform ledger_post(v_w.user_id, 'withdrawal_hold_release', v_w.gross_amount,
                        'Withdrawal hold released for payout', null, null, v_w.id, null, null, p_actor);
    perform ledger_post(v_w.user_id, 'successful_withdrawal', -v_w.net_amount,
                        'Withdrawal paid · ref ' || trim(p_reference), null, null, v_w.id, null,
                        jsonb_build_object('reference', trim(p_reference)), p_actor);
    if v_w.charge_amount > 0 then
      perform ledger_post(v_w.user_id, 'platform_charge', -v_w.charge_amount,
                          'Platform charge ' || fmt_pct(v_w.charge_bps) || ' on ' || fmt_inr(v_w.gross_amount),
                          null, null, v_w.id, null, null, p_actor);
    end if;
    insert into withdrawal_payments(withdrawal_id, amount, reference, note, remaining_after, paid_by)
    values (p_id, v_w.net_amount, trim(p_reference), p_note, 0, p_actor);
  elsif p_to in ('rejected', 'failed') then
    perform ledger_post(v_w.user_id, 'failed_withdrawal_release', v_w.gross_amount,
                        case when p_to = 'rejected' then 'Withdrawal rejected · amount released'
                             else 'Payout failed · amount released' end,
                        null, null, v_w.id, null, jsonb_build_object('reason', p_note), p_actor);
  end if;

  update withdrawals
     set status = p_to,
         admin_note = coalesce(p_note, admin_note),
         payment_reference = coalesce(nullif(trim(p_reference), ''), payment_reference),
         paid_amount = case when p_to = 'paid' then net_amount else paid_amount end,
         reviewed_by = p_actor,
         paid_at = case when p_to = 'paid' then now() else paid_at end
   where id = p_id
   returning * into v_w;

  insert into withdrawal_events(withdrawal_id, from_status, to_status, actor_id, note)
  values (p_id, v_before->>'status', p_to, p_actor, coalesce(p_note, p_reference));

  perform write_audit(p_actor, 'withdrawal.' || p_to, 'withdrawal', p_id::text, v_before, to_jsonb(v_w));

  perform notify_user(v_w.user_id, 'withdrawal',
    case p_to
      when 'paid' then 'Withdrawal paid: ' || fmt_inr(v_w.net_amount)
      when 'rejected' then 'Withdrawal rejected'
      when 'failed' then 'Payout failed, amount returned to wallet'
      else 'Withdrawal ' || replace(p_to, '_', ' ') end,
    p_note, '/app/withdrawals');
  return v_w;
end $$;

-- Totals across a member's withdrawals (rejected/failed excluded). All "remaining"
-- figures are net money still to be sent. p_open_only limits to unsettled requests.
create or replace function withdrawal_totals(p_user uuid, p_open_only boolean default false) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'count',          count(*),
    'totalRequested', coalesce(sum(gross_amount), 0),
    'totalCharges',   coalesce(sum(charge_amount), 0),
    'totalPayable',   coalesce(sum(net_amount), 0),
    'totalPaid',      coalesce(sum(paid_amount), 0),
    'remaining',      coalesce(sum(net_amount - paid_amount), 0)
  )
  from withdrawals
  where user_id = p_user
    and status not in ('rejected', 'failed')
    and (not p_open_only or status <> 'paid')
$$;

create or replace function wallet_summary(p_user uuid) returns jsonb
language sql stable as $$
  with t as (select (now() at time zone 'Asia/Kolkata') as local_now),
  c as (
    select cm.*, (cm.credited_at at time zone 'Asia/Kolkata') as local_at
      from commissions cm where cm.beneficiary_id = p_user
  )
  select jsonb_build_object(
    'availableBalance', (select coalesce(sum(amount), 0) from wallet_ledger where user_id = p_user),
    'onHold',           (select coalesce(sum(gross_amount - paid_amount), 0) from withdrawals
                          where user_id = p_user and status in ('requested','under_review','approved','processing','partially_paid')),
    'pendingCommission',(select coalesce(sum(amount), 0) from c where status = 'pending'),
    'skippedCommission',(select coalesce(sum(amount), 0) from c where status = 'skipped'),
    'totalIncome',      (select coalesce(sum(amount), 0) from c where status = 'credited'),
    'todayIncome',      (select coalesce(sum(amount), 0) from c, t
                          where status = 'credited' and local_at::date = t.local_now::date),
    'weeklyIncome',     (select coalesce(sum(amount), 0) from c, t
                          where status = 'credited' and local_at >= date_trunc('week', t.local_now)),
    'monthlyIncome',    (select coalesce(sum(amount), 0) from c, t
                          where status = 'credited' and local_at >= date_trunc('month', t.local_now)),
    'directIncome',     (select coalesce(sum(amount), 0) from c where status = 'credited' and level = 0),
    'gen1Income',       (select coalesce(sum(amount), 0) from c where status = 'credited' and level = 1),
    'gen2Income',       (select coalesce(sum(amount), 0) from c where status = 'credited' and level = 2),
    'gen3Income',       (select coalesce(sum(amount), 0) from c where status = 'credited' and level = 3),
    'turnoverIncome',   (select coalesce(sum(amount), 0) from c where status = 'credited' and level > 3),
    'generationIncome', coalesce((select jsonb_object_agg(level, total order by level) from
                          (select level, sum(amount) as total from c where status = 'credited' and level > 0 group by level) g),
                          '{}'::jsonb),
    'ownTurnover',      (select coalesce(sum(amount), 0) from purchases where user_id = p_user and status = 'paid'),
    'teamTurnover',     (select coalesce(sum(pu.amount), 0) from purchases pu join profiles p on p.id = pu.user_id
                          where pu.status = 'paid' and p.ancestors @> array[p_user]),
    'totalWithdrawn',   (select coalesce(sum(paid_amount), 0) from withdrawals where user_id = p_user),
    'totalCharges',     (select coalesce(sum(charge_amount), 0) from withdrawals where user_id = p_user and status = 'paid')
  )
$$;

-- As 0008, plus partially_paid in pending figures, payouts counted by money sent,
-- and upgrade commissions.
create or replace function admin_dashboard() returns jsonb
language sql stable as $$
  with t as (select (now() at time zone 'Asia/Kolkata')::date as today)
  select jsonb_build_object(
    'totalUsers',        (select count(*) from profiles where role = 'user'),
    'activeUsers',       (select count(*) from profiles where role = 'user' and status = 'active' and active_package_id is not null),
    'suspendedUsers',    (select count(*) from profiles where status = 'suspended'),
    'newUsersToday',     (select count(*) from profiles, t where role = 'user' and (created_at at time zone 'Asia/Kolkata')::date = t.today),
    'packageWiseUsers',  coalesce((select jsonb_agg(jsonb_build_object('package', pk.name, 'level', pk.level, 'users',
                           (select count(*) from profiles p where p.active_package_id = pk.id)) order by pk.level)
                           from packages pk), '[]'::jsonb),
    'totalSalesCount',   (select count(*) from purchases where status = 'paid'),
    'verifiedPaymentAmount', (select coalesce(sum(amount), 0) from purchases where status = 'paid'),
    'grossSalesAmount',  (select coalesce(sum(coalesce(list_amount, amount)), 0) from purchases where status = 'paid'),
    'discountsGiven',    (select coalesce(sum(discount_amount), 0) from purchases where status = 'paid'),
    'discountedSalesCount', (select count(*) from purchases where status = 'paid' and discount_code_id is not null),
    'freeActivations',   (select count(*) from purchases where status = 'paid' and amount = 0),
    'newPackageSales',   (select coalesce(sum(amount), 0) from purchases where status = 'paid' and type = 'new'),
    'upgradeSales',      (select coalesce(sum(amount), 0) from purchases where status = 'paid' and type = 'upgrade'),
    'salesToday',        (select coalesce(sum(amount), 0) from purchases, t where status = 'paid' and (paid_at at time zone 'Asia/Kolkata')::date = t.today),
    'pendingPayments',   (select count(*) from purchases where status = 'pending'),
    'directCommissions', (select coalesce(sum(amount), 0) from commissions where status = 'credited' and level = 0),
    'generationCommissions', (select coalesce(sum(amount), 0) from commissions where status = 'credited' and level between 1 and 3),
    'turnoverCommissions',   (select coalesce(sum(amount), 0) from commissions where status = 'credited' and level > 3),
    'upgradeCommissions',    (select coalesce(sum(c.amount), 0) from commissions c join purchases p on p.id = c.purchase_id
                               where c.status = 'credited' and p.type = 'upgrade'),
    'pendingCommissions',(select coalesce(sum(amount), 0) from commissions where status = 'pending'),
    'skippedCommissions',(select coalesce(sum(amount), 0) from commissions where status = 'skipped'),
    'pendingWithdrawalsCount',  (select count(*) from withdrawals where status in ('requested','under_review','approved','processing','partially_paid')),
    'pendingWithdrawalsAmount', (select coalesce(sum(net_amount - paid_amount), 0) from withdrawals where status in ('requested','under_review','approved','processing','partially_paid')),
    'successfulPayouts', (select coalesce(sum(paid_amount), 0) from withdrawals),
    'platformCharges',   (select coalesce(sum(charge_amount), 0) from withdrawals where status = 'paid'),
    'walletLiability',   (select coalesce(sum(amount), 0) from wallet_ledger),
    'courseEnrolments',  (select count(*) from enrolments),
    'openFraudAlerts',   (select count(*) from fraud_alerts where resolved_at is null)
  )
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'request_withdrawal(uuid, numeric, text, jsonb)',
    'record_withdrawal_payment(uuid, numeric, text, uuid, text, text)',
    'transition_withdrawal(uuid, text, uuid, text, text)',
    'withdrawal_totals(uuid, boolean)',
    'wallet_summary(uuid)',
    'admin_dashboard()'
  ] loop
    execute format('revoke all on function %s from public', f);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon, authenticated', f);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', f);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on withdrawal_payments from anon, authenticated;
  end if;
end $$;
