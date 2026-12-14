begin;
select plan(23);

insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
select ('90a00000-0000-4000-8000-00000000000'||i)::uuid,'authenticated','authenticated',
  'credit-fixture-'||i||'@detail.invalid','',now(),'{}','{}',now(),now()
from generate_series(1,6) i;
select set_config('request.jwt.claim.role','service_role',true);
select ok(not has_function_privilege('authenticated','public.create_cleaner_credit_campaign(uuid,uuid,text,text,text,numeric,integer,integer,uuid[])','execute'),'ordinary users cannot activate campaigns');
select ok(not has_function_privilege('authenticated','public.cleaner_registration_credit(uuid,boolean)','execute'),'ordinary users cannot claim for arbitrary user ids');
select is((public.create_cleaner_credit_campaign('90a00000-0000-4000-8000-000000000001','90b00000-0000-4000-8000-000000000001',
  'Full sponsor','specific','before',2,7,1,array['90a00000-0000-4000-8000-000000000002'::uuid])->>'granted')::int,0,'before campaign creates an offer without granting');
select is((public.cleaner_registration_credit('90a00000-0000-4000-8000-000000000003',false)->>'offer')::numeric,0::numeric,'not a targeted user');
select is((public.cleaner_registration_credit('90a00000-0000-4000-8000-000000000002',false)->>'offer')::numeric,2::numeric,'target sees offer');
select is((select commissionBalance from public.users where id='90a00000-0000-4000-8000-000000000002'),0::numeric,'offer preview does not change balance');
select is((public.cleaner_registration_credit('90a00000-0000-4000-8000-000000000002',true)->>'due')::numeric,0::numeric,'full sponsor leaves nothing to pay');
select is((public.cleaner_registration_credit('90a00000-0000-4000-8000-000000000002',true)->>'awarded')::numeric,2::numeric,'retry reuses the first grant');
select is((select count(*) from public.walletTransactions where userId='90a00000-0000-4000-8000-000000000002'),1::bigint,'only one ledger entry');
select throws_ok($$ select public.record_wallet_transaction('90a00000-0000-4000-8000-000000000002','DEBIT',1,'GENERAL','not allowed','general-promo-test') $$,'P0001','Insufficient general wallet funds','campaign money cannot fund a customer wallet purchase');
select is((public.charge_cleaner_verification_fee('90a00000-0000-4000-8000-000000000002')->>'commissionBalance')::numeric,1::numeric,'canonical fee takes $1 and leaves $1 commission');
select is((select verificationStatus::text from public.users where id='90a00000-0000-4000-8000-000000000002'),'NOT_STARTED','sponsorship never verifies identity');
select ok(public.end_cleaner_credit_campaign('90a00000-0000-4000-8000-000000000001','90b00000-0000-4000-8000-000000000001'),'admin ends future grants');
select is((select commissionBalance from public.users where id='90a00000-0000-4000-8000-000000000002'),1::numeric,'ending campaign preserves earned credit');

do $$ begin
  perform public.create_cleaner_credit_campaign('90a00000-0000-4000-8000-000000000001','90b00000-0000-4000-8000-000000000002',
    'Partial sponsor','new','before',0.75,7,1,'{}'::uuid[]);
end $$;
-- Distinct pre-existing balances ensure the grant adds rather than overwrites.
update public.users set balance=10.25,commissionBalance=0.25,earningsBalance=6.00
  where id='90a00000-0000-4000-8000-000000000003';
select is((public.cleaner_registration_credit('90a00000-0000-4000-8000-000000000003',true)->>'due')::numeric,1.00::numeric,'partial sponsorship combines with existing commission credit');
select is((select commissionBalance from public.users where id='90a00000-0000-4000-8000-000000000003'),1.00::numeric,'grant adds $0.75 to the existing $0.25 commission balance');
select is((select balance from public.users where id='90a00000-0000-4000-8000-000000000003'),11.00::numeric,'aggregate wallet grows by $0.75 rather than being replaced');
select is((select earningsBalance from public.users where id='90a00000-0000-4000-8000-000000000003'),6.00::numeric,'earned money is untouched');
select is((select balance-commissionBalance-earningsBalance from public.users where id='90a00000-0000-4000-8000-000000000003'),4.00::numeric,'existing general spendable money is untouched');
select is((public.cleaner_registration_credit('90a00000-0000-4000-8000-000000000004',true)->>'awarded')::numeric,0::numeric,'campaign cannot exceed grant cap');

do $$ begin
  perform public.create_cleaner_credit_campaign('90a00000-0000-4000-8000-000000000001','90b00000-0000-4000-8000-000000000003',
    'Post signup','new','after',3,7,10,'{}'::uuid[]);
  perform public.record_wallet_transaction('90a00000-0000-4000-8000-000000000005','CREDIT',2,'COMMISSION','Synthetic deposit','credit-test-deposit');
  perform public.charge_cleaner_verification_fee('90a00000-0000-4000-8000-000000000005');
end $$;
select is((select commissionBalance from public.users where id='90a00000-0000-4000-8000-000000000005'),1::numeric,'after campaign gives nothing before agreement');
update public.users set photoURL='detail-media/profile-photos/90a00000-0000-4000-8000-000000000005/avatar.jpg',
  cleanerSelfieAt=now(),hasAgreedToTerms=true,cleanerOnboardingComplete=true,verificationStatus='VERIFIED'
where id='90a00000-0000-4000-8000-000000000005';
do $$ begin
  perform public.accept_cleaner_agreement('90a00000-0000-4000-8000-000000000005');
  perform public.accept_cleaner_agreement('90a00000-0000-4000-8000-000000000005');
end $$;
select is((select commissionBalance from public.users where id='90a00000-0000-4000-8000-000000000005'),4::numeric,'first post-payment agreement grants once');
insert into public.cleaner_credit_campaigns(id,name,audience,timing,amount,max_claims,starts_at,ends_at)
  values('90b00000-0000-4000-8000-000000000004','Expired','new','before',5,5,now()-interval '8 days',now()-interval '1 day');
select is((public.cleaner_registration_credit('90a00000-0000-4000-8000-000000000006',true)->>'awarded')::numeric,0::numeric,'new registrations after the window get nothing');
select * from finish();
rollback;
