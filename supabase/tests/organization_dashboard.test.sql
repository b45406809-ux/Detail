begin;
select plan(14);

-- Owner O, cleaner A (agrees to share), cleaner B (does not), cleaner C (another organization).
insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at) values
  ('11111111-0000-4000-8000-000000000001','authenticated','authenticated','org-owner@detail.invalid','',now(),'{}','{}',now(),now()),
  ('11111111-0000-4000-8000-000000000002','authenticated','authenticated','org-cleaner-a@detail.invalid','',now(),'{}','{}',now(),now()),
  ('11111111-0000-4000-8000-000000000003','authenticated','authenticated','org-cleaner-b@detail.invalid','',now(),'{}','{}',now(),now()),
  ('11111111-0000-4000-8000-000000000004','authenticated','authenticated','org-cleaner-c@detail.invalid','',now(),'{}','{}',now(),now()),
  ('11111111-0000-4000-8000-000000000005','authenticated','authenticated','org-customer@detail.invalid','',now(),'{}','{}',now(),now())
on conflict(id) do nothing;

select set_config('request.jwt.claim.role','service_role',true);
insert into public.users(id,email,displayName,role,accountType,photoURL,cleanerSelfieAt,verificationStatus,cleanerAgreementAccepted,cleanerOnboardingComplete,status) values
  ('11111111-0000-4000-8000-000000000001','org-owner@detail.invalid','Owner Co','CUSTOMER','ORGANIZATION','',null,'NOT_STARTED',false,false,'OFFLINE'),
  ('11111111-0000-4000-8000-000000000002','org-cleaner-a@detail.invalid','Tendai','CLEANER','ORGANIZATION','detail-media/profile-photos/11111111-0000-4000-8000-000000000002/avatar.jpg',now(),'VERIFIED',true,true,'OFFLINE'),
  ('11111111-0000-4000-8000-000000000003','org-cleaner-b@detail.invalid','Rudo','CLEANER','ORGANIZATION','detail-media/profile-photos/11111111-0000-4000-8000-000000000003/avatar.jpg',now(),'VERIFIED',true,true,'OFFLINE'),
  ('11111111-0000-4000-8000-000000000004','org-cleaner-c@detail.invalid','Other','CLEANER','ORGANIZATION','detail-media/profile-photos/11111111-0000-4000-8000-000000000004/avatar.jpg',now(),'VERIFIED',true,true,'OFFLINE'),
  ('11111111-0000-4000-8000-000000000005','org-customer@detail.invalid','Customer','CUSTOMER','INDIVIDUAL','',null,'NOT_STARTED',false,false,'OFFLINE')
on conflict(id) do update set email=excluded.email,displayName=excluded.displayName,role=excluded.role,accountType=excluded.accountType,photoURL=excluded.photoURL,cleanerSelfieAt=excluded.cleanerSelfieAt,verificationStatus=excluded.verificationStatus,cleanerAgreementAccepted=excluded.cleanerAgreementAccepted,cleanerOnboardingComplete=excluded.cleanerOnboardingComplete,status=excluded.status;
select set_config('request.jwt.claim.role','',true);

insert into public.organizations(id,ownerId,name,city,country) values
  ('22222222-0000-4000-8000-000000000001','11111111-0000-4000-8000-000000000001','Sparkle Co','Harare','Zimbabwe'),
  ('22222222-0000-4000-8000-000000000002','11111111-0000-4000-8000-000000000004','Other Co','Bulawayo','Zimbabwe');

insert into public.organizationMembers(id,organizationId,userId,status,cleanerName,joinedAt) values
  ('33333333-0000-4000-8000-000000000001','22222222-0000-4000-8000-000000000001','11111111-0000-4000-8000-000000000002','ACTIVE','Tendai',now()-interval '10 days'),
  ('33333333-0000-4000-8000-000000000002','22222222-0000-4000-8000-000000000001','11111111-0000-4000-8000-000000000003','ACTIVE','Rudo',now()-interval '10 days'),
  ('33333333-0000-4000-8000-000000000003','22222222-0000-4000-8000-000000000002','11111111-0000-4000-8000-000000000004','ACTIVE','Other',now()-interval '10 days');

-- A agrees to share. B never agrees.
select public.accept_organization_sharing('11111111-0000-4000-8000-000000000002', 1::smallint);

insert into public.jobs(id,customerId,cleanerId,serviceType,status,price,completionSubmittedAt,earnings,updatedAt,data) values
  ('44444444-0000-4000-8000-000000000001','11111111-0000-4000-8000-000000000005','11111111-0000-4000-8000-000000000002','Office clean','COMPLETED',30,now()-interval '5 days',
   '{"gross":30,"commission":3,"net":27,"finalized":true}', now()-interval '5 days', '{"customerCompletionResponse":{"status":"CONFIRMED"}}'),
  ('44444444-0000-4000-8000-000000000002','11111111-0000-4000-8000-000000000005','11111111-0000-4000-8000-000000000002','Old job','COMPLETED',50,now()-interval '20 days',
   '{"gross":50,"commission":5,"net":45,"finalized":true}', now()-interval '20 days', '{}'),
  ('44444444-0000-4000-8000-000000000003','11111111-0000-4000-8000-000000000005','11111111-0000-4000-8000-000000000002','Current job','ASSIGNED',40,null,null, now()-interval '1 day', '{}'),
  ('44444444-0000-4000-8000-000000000004','11111111-0000-4000-8000-000000000005','11111111-0000-4000-8000-000000000002','Cancelled job','CANCELLED',20,null,null, now()-interval '2 days', '{}'),
  ('44444444-0000-4000-8000-000000000005','11111111-0000-4000-8000-000000000005','11111111-0000-4000-8000-000000000003','Rudo job','COMPLETED',60,now()-interval '3 days',
   '{"gross":60,"commission":6,"net":54,"finalized":true}', now()-interval '3 days', '{}');

insert into public.reviews(jobId,customerId,cleanerId,rating,createdAt)
  values('44444444-0000-4000-8000-000000000001','11111111-0000-4000-8000-000000000005','11111111-0000-4000-8000-000000000002',4,now()-interval '5 days');

-- 1-6: totals and privacy of non-sharing members.
select is((public.organization_team_summary('11111111-0000-4000-8000-000000000001', now()-interval '30 days', now()+interval '1 day')->'totals'->>'jobsCompleted')::int, 1, 'only post-join completed jobs of sharing members count');
select is((public.organization_team_summary('11111111-0000-4000-8000-000000000001', now()-interval '30 days', now()+interval '1 day')->'totals'->>'gross')::numeric, 30.00::numeric, 'gross total is 30');
select is((public.organization_team_summary('11111111-0000-4000-8000-000000000001', now()-interval '30 days', now()+interval '1 day')->'totals'->>'commission')::numeric, 3.00::numeric, 'commission total is 3');
select is((public.organization_team_summary('11111111-0000-4000-8000-000000000001', now()-interval '30 days', now()+interval '1 day')->'totals'->>'net')::numeric, 27.00::numeric, 'net total is 27');
select is((public.organization_team_summary('11111111-0000-4000-8000-000000000001', now()-interval '30 days', now()+interval '1 day')->'totals'->>'membersSharing')::int, 1, 'one member is sharing');
select ok(
  (select (m->>'sharing')::boolean = false and m->'net' = 'null'::jsonb
     from jsonb_array_elements(public.organization_team_summary('11111111-0000-4000-8000-000000000001', now()-interval '30 days', now()+interval '1 day')->'members') m
    where m->>'memberId' = '33333333-0000-4000-8000-000000000002'),
  'a non-sharing member shows null money and no numbers');

-- 7-8: access rules for the summary.
select throws_ok(
  $$select public.organization_team_summary('11111111-0000-4000-8000-000000000002', now()-interval '30 days', now())$$,
  'Only the organization owner can view team results', 'a cleaner cannot view team results');
select throws_ok(
  $$select public.organization_team_summary('11111111-0000-4000-8000-000000000001', now()-interval '400 days', now())$$,
  'Choose a date range of up to one year', 'ranges over 370 days are refused');

-- 9-11: one cleaner's jobs.
select throws_ok(
  $$select public.organization_member_jobs('11111111-0000-4000-8000-000000000001','33333333-0000-4000-8000-000000000002','COMPLETED',null,20)$$,
  'This cleaner has not agreed to share their work yet', 'a non-sharing cleaner''s jobs are refused');
select is(jsonb_array_length(public.organization_member_jobs('11111111-0000-4000-8000-000000000001','33333333-0000-4000-8000-000000000001','COMPLETED',null,20)->'jobs'), 1,
  'a sharing cleaner''s completed jobs since joining are returned (the job from before joining is excluded)');
select ok(
  not (public.organization_member_jobs('11111111-0000-4000-8000-000000000001','33333333-0000-4000-8000-000000000001','COMPLETED',null,20)->'jobs'->0 ?| array['customerId','customerName','location','photos']),
  'job rows contain no customer or location fields');

-- 12: other organization's member is not visible.
select throws_ok(
  $$select public.organization_member_jobs('11111111-0000-4000-8000-000000000001','33333333-0000-4000-8000-000000000003','COMPLETED',null,20)$$,
  'This cleaner is not in your organization', 'a cleaner from another organization is refused');

-- 13: owner cannot leave.
select throws_ok(
  $$select public.leave_organization_secure('11111111-0000-4000-8000-000000000001')$$,
  'The organization owner cannot leave their own organization', 'the owner cannot leave');

-- 14: joining without the current consent version is refused.
select throws_ok(
  $$select public.join_organization_with_consent('11111111-0000-4000-8000-000000000005','org-customer@detail.invalid','nohash',2::smallint)$$,
  'Please review and accept what your organization can see before joining', 'joining with an old consent version is refused');

select * from finish();
rollback;
