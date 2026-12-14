begin;
select plan(28);

insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
values
 ('45140000-0000-4000-8000-000000000001','authenticated','authenticated','kyc-ex-admin@detail.invalid','',now(),'{}','{}',now(),now()),
 ('45140000-0000-4000-8000-000000000002','authenticated','authenticated','kyc-ex-paid@detail.invalid','',now(),'{}','{}',now(),now()),
 ('45140000-0000-4000-8000-000000000003','authenticated','authenticated','kyc-ex-existing-fee@detail.invalid','',now(),'{}','{}',now(),now()),
 ('45140000-0000-4000-8000-000000000004','authenticated','authenticated','kyc-ex-pending@detail.invalid','',now(),'{}','{}',now(),now()),
 ('45140000-0000-4000-8000-000000000005','authenticated','authenticated','kyc-ex-refunded@detail.invalid','',now(),'{}','{}',now(),now()),
 ('45140000-0000-4000-8000-000000000006','authenticated','authenticated','kyc-ex-wrong-owner@detail.invalid','',now(),'{}','{}',now(),now()),
 ('45140000-0000-4000-8000-000000000007','authenticated','authenticated','kyc-ex-failed@detail.invalid','',now(),'{}','{}',now(),now()),
 ('45140000-0000-4000-8000-000000000008','authenticated','authenticated','kyc-ex-settled-entitlement@detail.invalid','',now(),'{}','{}',now(),now()),
 ('45140000-0000-4000-8000-000000000009','authenticated','authenticated','kyc-ex-unpaid@detail.invalid','',now(),'{}','{}',now(),now());
set local role service_role;
select set_config('request.jwt.claim.role','service_role',true);
insert into public.users(id,email,displayName,photoURL,cleanerSelfieAt,role,verificationStatus,commissionBalance,cleanerOnboardingComplete,cleanerAgreementAccepted,hasAgreedToTerms)
values
 ('45140000-0000-4000-8000-000000000001','kyc-ex-admin@detail.invalid','KYC Exception Admin','',null,'ADMIN','NOT_STARTED',0,false,false,true),
 ('45140000-0000-4000-8000-000000000002','kyc-ex-paid@detail.invalid','Paid Applicant','detail-media/profile-photos/45140000-0000-4000-8000-000000000002/avatar.jpg',now(),'CLEANER','NOT_STARTED',2,false,false,true),
 ('45140000-0000-4000-8000-000000000003','kyc-ex-existing-fee@detail.invalid','Fee Already Settled','detail-media/profile-photos/45140000-0000-4000-8000-000000000003/avatar.jpg',now(),'CLEANER','PENDING',1,false,false,true),
 ('45140000-0000-4000-8000-000000000004','kyc-ex-pending@detail.invalid','Pending Payment','detail-media/profile-photos/45140000-0000-4000-8000-000000000004/avatar.jpg',now(),'CLEANER','NOT_STARTED',0,false,false,true),
 ('45140000-0000-4000-8000-000000000005','kyc-ex-refunded@detail.invalid','Refunded Payment','detail-media/profile-photos/45140000-0000-4000-8000-000000000005/avatar.jpg',now(),'CLEANER','NOT_STARTED',0,false,false,true),
 ('45140000-0000-4000-8000-000000000006','kyc-ex-wrong-owner@detail.invalid','Wrong Payment Owner','detail-media/profile-photos/45140000-0000-4000-8000-000000000006/avatar.jpg',now(),'CLEANER','NOT_STARTED',0,false,false,true),
 ('45140000-0000-4000-8000-000000000007','kyc-ex-failed@detail.invalid','Failed Identity','detail-media/profile-photos/45140000-0000-4000-8000-000000000007/avatar.jpg',now(),'CLEANER','REJECTED',2,false,false,true),
 ('45140000-0000-4000-8000-000000000008','kyc-ex-settled-entitlement@detail.invalid','Settled Fee Entitlement','detail-media/profile-photos/45140000-0000-4000-8000-000000000008/avatar.jpg',now(),'CLEANER','NOT_STARTED',1,false,false,true),
 ('45140000-0000-4000-8000-000000000009','kyc-ex-unpaid@detail.invalid','Unpaid Applicant','detail-media/profile-photos/45140000-0000-4000-8000-000000000009/avatar.jpg',now(),'CLEANER','NOT_STARTED',0,false,false,true)
on conflict(id) do update set role=excluded.role,photoURL=excluded.photoURL,cleanerSelfieAt=excluded.cleanerSelfieAt,
  verificationStatus=excluded.verificationStatus,commissionBalance=excluded.commissionBalance,
  cleanerOnboardingComplete=excluded.cleanerOnboardingComplete,cleanerAgreementAccepted=excluded.cleanerAgreementAccepted,hasAgreedToTerms=excluded.hasAgreedToTerms;
insert into public.adminRoles(userId,elevated,permissions) values('45140000-0000-4000-8000-000000000001',true,array['users.manage']);
insert into public.privateKyc(userId,provider,sessionId,status) values('45140000-0000-4000-8000-000000000002','didit','synthetic-session','Pending');

insert into public.payments(id,customerId,provider,reference,amount,currency,status,data) values
 ('kyc-ex-paid-payment','45140000-0000-4000-8000-000000000002','PAYNOW','kyc-ex-ref-paid',2,'USD','PAID','{"type":"wallet_topup","purpose":"VERIFICATION"}'),
 ('kyc-ex-existing-fee-payment','45140000-0000-4000-8000-000000000003','PAYNOW','kyc-ex-ref-existing',2,'USD','PAID','{"type":"wallet_topup","purpose":"VERIFICATION"}'),
 ('kyc-ex-pending-payment','45140000-0000-4000-8000-000000000004','PAYNOW','kyc-ex-ref-pending',2,'USD','PENDING','{"type":"wallet_topup","purpose":"VERIFICATION"}'),
 ('kyc-ex-refunded-payment','45140000-0000-4000-8000-000000000005','PAYNOW','kyc-ex-ref-refunded',2,'USD','REFUNDED','{"type":"wallet_topup","purpose":"VERIFICATION"}'),
 ('kyc-ex-wrong-owner-payment','45140000-0000-4000-8000-000000000001','PAYNOW','kyc-ex-ref-wrong-owner',2,'USD','PAID','{"type":"wallet_topup","purpose":"VERIFICATION"}'),
 ('kyc-ex-failed-payment','45140000-0000-4000-8000-000000000007','PAYNOW','kyc-ex-ref-failed',2,'USD','PAID','{"type":"wallet_topup","purpose":"VERIFICATION"}');
insert into public.walletTransactions(id,userId,paymentId,type,amount,balanceType,status,description,idempotencyKey) values
 ('kyc-ex-paid-credit','45140000-0000-4000-8000-000000000002','kyc-ex-paid-payment','CREDIT',2,'COMMISSION','COMPLETED','Paynow top-up','wallet_topup_kyc-ex-paid-payment'),
 ('kyc-ex-existing-credit','45140000-0000-4000-8000-000000000003','kyc-ex-existing-fee-payment','CREDIT',2,'COMMISSION','COMPLETED','Paynow top-up','wallet_topup_kyc-ex-existing-fee-payment'),
 ('kyc-ex-existing-fee','45140000-0000-4000-8000-000000000003',null,'DEBIT',1,'COMMISSION','COMPLETED','One-time Didit cleaner identity verification fee','cleaner_kyc_fee_45140000-0000-4000-8000-000000000003'),
 ('kyc-ex-entitlement-fee','45140000-0000-4000-8000-000000000008',null,'DEBIT',1,'GENERAL','COMPLETED','One-time Didit cleaner identity verification fee','cleaner_kyc_fee_45140000-0000-4000-8000-000000000008');
update public.users set cleanerVerificationFeePaidAt=now() where id='45140000-0000-4000-8000-000000000003';

select is((public.admin_accept_cleaner_kyc_exception('45140000-0000-4000-8000-000000000001','45140000-0000-4000-8000-000000000002','Synthetic paid exception test','kyc-exception-paid-key-0001')->>'ok')::boolean,true,'settled $2 verification payment funds exactly one $1 fee and grants the exception');
select is((select verificationStatus from public.users where id='45140000-0000-4000-8000-000000000002'),'NOT_STARTED','exception does not forge a Didit pass');
select is((select commissionBalance from public.users where id='45140000-0000-4000-8000-000000000002'),1.00::numeric,'the remaining $1 commission credit is preserved');
select is((select data->>'paymentId' from public.adminAuditEvents where id='kyc-exception-paid-key-0001'),'kyc-ex-paid-payment','exception binds to this cleaner’s settled verification payment');
select is((select data->>'newOnboardingState' from public.adminAuditEvents where id='kyc-exception-paid-key-0001'),'ACCEPTED_BY_ADMIN_ID_OPTIONAL','audit records the distinct onboarding state');
select is((public.admin_accept_cleaner_kyc_exception('45140000-0000-4000-8000-000000000001','45140000-0000-4000-8000-000000000002','Synthetic paid exception test','kyc-exception-paid-key-0001')->>'replayed')::boolean,true,'reopening with the same idempotency key safely replays');
select is((select count(*)::integer from public.walletTransactions where userId='45140000-0000-4000-8000-000000000002' and idempotencyKey='cleaner_kyc_fee_45140000-0000-4000-8000-000000000002'),1,'replay cannot debit the fee twice');
select is((public.charge_cleaner_verification_fee('45140000-0000-4000-8000-000000000002')->>'alreadyPaid')::boolean,true,'optional verification retry reuses the paid fee entitlement');
select is((select count(*)::integer from public.walletTransactions where userId='45140000-0000-4000-8000-000000000002' and idempotencyKey='cleaner_kyc_fee_45140000-0000-4000-8000-000000000002'),1,'optional verification retry does not create a second fee debit');
select is((public.admin_accept_cleaner_kyc_exception('45140000-0000-4000-8000-000000000001','45140000-0000-4000-8000-000000000003','Synthetic existing settled fee test','kyc-exception-existing-key-01')->>'ok')::boolean,true,'an already-settled fee entitlement can be accepted');
select is((select count(*)::integer from public.walletTransactions where userId='45140000-0000-4000-8000-000000000003' and idempotencyKey='cleaner_kyc_fee_45140000-0000-4000-8000-000000000003'),1,'existing fee entitlement is not debited again');
select is((select commissionBalance from public.users where id='45140000-0000-4000-8000-000000000003'),1.00::numeric,'already-paid case keeps all remaining commission credit');
select is((public.admin_accept_cleaner_kyc_exception('45140000-0000-4000-8000-000000000001','45140000-0000-4000-8000-000000000008','Synthetic settled entitlement test','kyc-exception-entitlement-01')->>'ok')::boolean,true,'a settled $1 fee entitlement does not require a new raw $2 payment record');
select is((select data->>'paymentReference' from public.adminAuditEvents where id='kyc-exception-entitlement-01'),'kyc-ex-entitlement-fee','legacy paid fee is audited by its authoritative ledger reference');
select ok((select cleanerVerificationFeePaidAt is not null from public.users where id='45140000-0000-4000-8000-000000000008'),'an existing fee ledger entry restores the paid entitlement marker for later Didit resume');
select is((select count(*)::integer from public.walletTransactions where userId='45140000-0000-4000-8000-000000000008'),1,'legacy entitlement is credited without another wallet transaction');
select ok(public.has_cleaner_kyc_exception('45140000-0000-4000-8000-000000000002'),'manual onboarding access is available after the accepted exception');
update public.users set verificationStatus='PENDING' where id='45140000-0000-4000-8000-000000000002';
select ok(public.has_cleaner_kyc_exception('45140000-0000-4000-8000-000000000002'),'a Didit pending recheck does not erase the exception');
update public.privateKyc set status='Failed' where userId='45140000-0000-4000-8000-000000000002';
select ok(not public.has_cleaner_kyc_exception('45140000-0000-4000-8000-000000000002'),'a provider failure hold blocks the exception even before the profile status syncs');
update public.users set verificationStatus='REJECTED' where id='45140000-0000-4000-8000-000000000002';
select ok(not public.has_cleaner_kyc_exception('45140000-0000-4000-8000-000000000002'),'a failed identity result remains a hard hold');
select throws_ok($$select public.admin_accept_cleaner_kyc_exception('45140000-0000-4000-8000-000000000001','45140000-0000-4000-8000-000000000004','Unpaid test','kyc-exception-pending-key-01')$$,null,'A settled, unreversed $2.00 cleaner registration payment is required','pending payment cannot authorize the exception');
select throws_ok($$select public.admin_accept_cleaner_kyc_exception('45140000-0000-4000-8000-000000000001','45140000-0000-4000-8000-000000000009','Unpaid test','kyc-exception-unpaid-key-01')$$,null,'A settled, unreversed $2.00 cleaner registration payment is required','missing payment cannot authorize the exception');
select throws_ok($$select public.admin_accept_cleaner_kyc_exception('45140000-0000-4000-8000-000000000001','45140000-0000-4000-8000-000000000005','Refunded test','kyc-exception-refund-key-001')$$,null,'A settled, unreversed $2.00 cleaner registration payment is required','refunded payment cannot authorize the exception');
select throws_ok($$select public.admin_accept_cleaner_kyc_exception('45140000-0000-4000-8000-000000000001','45140000-0000-4000-8000-000000000006','Wrong owner test','kyc-exception-owner-key-001')$$,null,'A settled, unreversed $2.00 cleaner registration payment is required','another account’s payment cannot authorize the exception');
select throws_ok($$select public.admin_accept_cleaner_kyc_exception('45140000-0000-4000-8000-000000000001','45140000-0000-4000-8000-000000000007','Failed identity test','kyc-exception-failed-key-01')$$,null,'A failed identity check cannot be overridden','failed identity remains blocked');
reset role;
select ok(not has_function_privilege('authenticated','public.admin_accept_cleaner_kyc_exception(uuid,uuid,text,text)','EXECUTE'),'ordinary users cannot call the privileged exception RPC');
update public.users set cleanerOnboardingComplete=true where id='45140000-0000-4000-8000-000000000004';
set local role service_role;
select set_config('request.jwt.claim.role','service_role',true);
select throws_ok($$select public.accept_cleaner_agreement('45140000-0000-4000-8000-000000000004')$$,null,'Complete registration and required cleaner checks first','default onboarding remains blocked without verification or exception');
reset role;
select ok(not has_function_privilege('service_role','public.request_cleaner_payout(uuid,numeric,text,text,text)','EXECUTE'),'the exception does not restore the disabled payout path');
select * from finish();
rollback;
