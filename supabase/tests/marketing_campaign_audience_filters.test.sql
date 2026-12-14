begin;
select plan(11);

insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
values
 ('e510a2e6-d050-41ce-82c1-a181c29ce001','authenticated','authenticated','campaign-customer@detail.invalid','',now(),'{}','{}',now(),now()),
 ('e510a2e6-d050-41ce-82c1-a181c29ce002','authenticated','authenticated','campaign-cleaner@detail.invalid','',now(),'{}','{}',now(),now()),
 ('e510a2e6-d050-41ce-82c1-a181c29ce003','authenticated','authenticated','campaign-unknown@detail.invalid','',now(),'{}','{}',now(),now()),
 ('e510a2e6-d050-41ce-82c1-a181c29ce004','authenticated','authenticated','campaign-suspended@detail.invalid','',now(),'{}','{}',now(),now());
select set_config('request.jwt.claim.role','service_role',true);
insert into public.users(id,email,displayName,role,isSuspended,lastSeenAt,photoURL,cleanerSelfieAt)
values
 ('e510a2e6-d050-41ce-82c1-a181c29ce001','customer@example.invalid','Campaign Customer','CUSTOMER',false,now()-interval '60 days',null,null),
 ('e510a2e6-d050-41ce-82c1-a181c29ce002','cleaner@example.invalid','Campaign Cleaner','CLEANER',false,now(),'detail-media/profile-photos/e510a2e6-d050-41ce-82c1-a181c29ce002/avatar.jpg',now()),
 ('e510a2e6-d050-41ce-82c1-a181c29ce003','unknown@example.invalid','Campaign Unknown','CUSTOMER',false,null,null,null),
 ('e510a2e6-d050-41ce-82c1-a181c29ce004','suspended@example.invalid','Campaign Suspended','CUSTOMER',true,now()-interval '90 days',null,null)
on conflict(id) do update set email=excluded.email,displayName=excluded.displayName,role=excluded.role,isSuspended=excluded.isSuspended,lastSeenAt=excluded.lastSeenAt,photoURL=excluded.photoURL,cleanerSelfieAt=excluded.cleanerSelfieAt;
select set_config('request.jwt.claim.role','',true);
insert into public.userMarketingPreferences(userId,emailEnabled,inAppEnabled,pushEnabled)
values
 ('e510a2e6-d050-41ce-82c1-a181c29ce001',true,true,true),
 ('e510a2e6-d050-41ce-82c1-a181c29ce002',true,true,true),
 ('e510a2e6-d050-41ce-82c1-a181c29ce003',true,true,true),
 ('e510a2e6-d050-41ce-82c1-a181c29ce004',true,true,true);
insert into public.betaWaitlist(id,email,fullName,participantType,serviceInterest,marketingEmailPermission)
values
 ('e510a2e6-d050-41ce-82c1-a181c29ce010','customer@example.invalid','Duplicate waitlist','CUSTOMER','HOUSE','YES'),
 ('e510a2e6-d050-41ce-82c1-a181c29ce011','waitlist-only@example.invalid','Waitlist only','CUSTOMER','CAR','YES'),
 ('e510a2e6-d050-41ce-82c1-a181c29ce012','no-consent@example.invalid','No consent','CUSTOMER','HOUSE','NO');
insert into public.marketingCampaigns(id,subject,message,status)
values('campaign-filter-test','Synthetic filter test','No send: queued rows only','QUEUED');

select is((select count(distinct destination)::integer from public.resolve_marketing_campaign_audience('{"sources":"REGISTERED","role":"ALL","activity":"ALL"}',array['IN_APP']) where channel='IN_APP'),3,'in-app inbox audience includes registered users without push tokens and excludes suspended accounts');
select is((select count(*)::integer from public.resolve_marketing_campaign_audience('{"sources":"WAITLIST","role":"ALL","activity":"ALL"}',array['IN_APP'])),0,'waitlist-only records never receive registered-user inbox messages');
select is((select count(distinct destination)::integer from public.resolve_marketing_campaign_audience('{"sources":"BOTH","role":"ALL","activity":"ALL"}',array['EMAIL']) where channel='EMAIL'),4,'registered and opted-in waitlist email recipients deduplicate matching addresses');
select is((select count(*)::integer from public.resolve_marketing_campaign_audience('{"sources":"REGISTERED","role":"CLEANER","activity":"ALL"}',array['IN_APP']) where channel='IN_APP'),1,'role filter selects cleaners only');
select is((select count(*)::integer from public.resolve_marketing_campaign_audience('{"sources":"REGISTERED","role":"CUSTOMER","activity":"INACTIVE","inactiveDays":30}',array['IN_APP']) where channel='IN_APP'),1,'inactive filter uses lastSeenAt and does not infer from signup');
select is((select count(*)::integer from public.resolve_marketing_campaign_audience('{"sources":"REGISTERED","role":"CUSTOMER","activity":"ACTIVE","inactiveDays":30}',array['IN_APP']) where channel='IN_APP'),0,'active filter excludes never-seen and older activity separately');
select is((public.preview_marketing_campaign_audience('{"sources":"REGISTERED","role":"ALL","activity":"ALL"}',array['IN_APP'])->>'unknownActivityCount')::integer,1,'preview reports never-seen activity separately');
select is((public.preview_marketing_campaign_audience('{"sources":"REGISTERED","role":"ALL","activity":"ALL"}',array['IN_APP'])->>'suspendedCount')::integer,1,'preview reports suspended accounts separately');
select ok(not has_function_privilege('authenticated','public.preview_marketing_campaign_audience(jsonb,text[])','EXECUTE'),'authenticated users cannot call the privileged preview resolver directly');
select is((public.enqueue_filtered_marketing_campaign('campaign-filter-test',array['IN_APP'],'{"sources":"REGISTERED","role":"CLEANER","activity":"ACTIVE","inactiveDays":30}')->>'IN_APP')::integer,1,'execution uses the same role and activity filters as preview');
select is((public.enqueue_filtered_marketing_campaign('campaign-filter-test',array['IN_APP'],'{"sources":"REGISTERED","role":"CLEANER","activity":"ACTIVE","inactiveDays":30}')->>'IN_APP')::integer,1,'repeating the same filtered enqueue remains deduplicated');

select * from finish();
rollback;
