-- SKILLSEARN — referral lock + Active Income winner (0011). Runs in a transaction and rolls back.
-- psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/referral_leaderboard_test.sql
begin;
update app_settings set value = value || '{"referralRequired": false}' where key = 'registration';

do $$
declare
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); adm uuid := gen_random_uuid(); x uuid := gen_random_uuid();
  v_code text; v_pur uuid; gold packages; lb jsonb; v_p profiles;
begin
  select * into gold from packages where slug = 'gold';
  insert into auth.users(id, email) values (a, 'a@t'), (b, 'b@t'), (adm, 'adm@t'), (x, 'x@t');

  -- no code before purchase; generated on activation; unchanged afterwards
  v_p := create_profile(a, 'Asha', 'a@t', '+91700000001', null);
  assert v_p.referral_code is null, 'unpaid member must have no code';
  insert into purchases(user_id, package_id, type, amount, commission_base) values (a, gold.id, 'new', 2000, 2000) returning id into v_pur;
  perform activate_purchase(v_pur, 'manual', 'lb1', null);
  select referral_code into v_code from profiles where id = a;
  assert length(v_code) = 8, 'code generated on purchase';
  update profiles set active_package_id = (select id from packages where slug = 'diamond') where id = a;
  assert (select referral_code from profiles where id = a) = v_code, 'upgrade keeps the code';
  v_p := create_profile(adm, 'Boss', 'adm@t', '+91700000002', null, null, 'admin');
  assert v_p.referral_code is not null, 'admin always has a code';

  -- a member with a stored code but no package (registered before 0011) cannot sponsor
  perform create_profile(b, 'Bina', 'b@t', '+91700000003', v_code);
  update profiles set referral_code = 'LEGACY22' where id = b;
  begin
    perform create_profile(x, 'Xena', 'x@t', '+91700000004', 'LEGACY22');
    raise exception 'should have failed';
  exception when others then assert sqlerrm like 'INVALID_REFERRAL%', sqlerrm; end;
  perform create_profile(x, 'Xena', 'x@t', '+91700000004', v_code);

  -- the setting that would let unpaid members earn cannot be switched on
  begin
    update app_settings set value = value || '{"directRequiresActivePackage": false}' where key = 'commission';
    raise exception 'should have failed';
  exception when check_violation then null; end;

  -- winner = highest direct income, even when someone else leads the total
  insert into commissions(purchase_id, source_user_id, beneficiary_id, level, rate_bps, base_amount, amount, calculation, status, created_at) values
    (v_pur, x, a, 0, 0, 0, 500, 't', 'credited', now()),
    (v_pur, x, b, 1, 0, 0, 9000, 't', 'credited', now()),
    (v_pur, a, x, 2, 0, 0, 50, 't', 'credited', now()),
    (v_pur, x, adm, 3, 0, 0, 9999, 't', 'credited', now());
  lb := leaderboard('daily', 0, 50, a);
  assert lb->'entries'->0->>'name' = 'Bina', 'total ranking unchanged';
  assert lb->'topDirect'->>'name' = 'Asha' and (lb->'topDirect'->>'total')::numeric = 500, lb->>'topDirect';
  assert jsonb_typeof(lb->'topDirect') = 'object', 'exactly one winner';
  assert jsonb_typeof(leaderboard('daily', 5, 50, a)->'topDirect') = 'null', 'no winner without direct income';
  raise notice 'referral lock and leaderboard tests passed';
end $$;
rollback;
