-- Campaign audience activity is based only on explicit app activity events.
alter table public.users add column if not exists lastSeenAt timestamptz;
create index if not exists users_marketing_last_seen_idx on public.users(lastSeenAt,id) where isBanned=false and isSuspended=false and accountDeletedAt is null;

create or replace function public.resolve_marketing_campaign_audience(p_filters jsonb,p_channels text[])
returns table(user_id uuid,channel text,destination text)
language sql security definer set search_path=public
as $$
with f as (
  select upper(coalesce(p_filters->>'sources','REGISTERED')) sources,
    upper(coalesce(p_filters->>'role',case upper(coalesce(p_filters->>'audience','')) when 'CUSTOMERS' then 'CUSTOMER' when 'CLEANERS' then 'CLEANER' else 'ALL' end)) role_name,
    upper(coalesce(p_filters->>'activity',case upper(coalesce(p_filters->>'audience','')) when 'INACTIVE_7' then 'INACTIVE' else 'ALL' end)) activity,
    greatest(1,least(3650,coalesce((p_filters->>'inactiveDays')::integer,case when upper(coalesce(p_filters->>'audience',''))='INACTIVE_7' then 7 else 30 end))) days
), registered as (
  select u.id,u.email,u.phone,p.emailEnabled,p.pushEnabled,p.inAppEnabled,p.smsEnabled,p.whatsappEnabled
  from public.users u join public.userMarketingPreferences p on p.userId=u.id cross join f
  where f.sources in ('REGISTERED','BOTH') and not u.isBanned and not u.isSuspended and u.accountDeletedAt is null
    and u.role::text in ('CUSTOMER','CLEANER')
    and (f.role_name='ALL' or (f.role_name='CUSTOMER' and u.role::text='CUSTOMER') or (f.role_name='CLEANER' and u.role::text='CLEANER'))
    and (f.activity='ALL' or (u.lastSeenAt is not null and ((f.activity='ACTIVE' and u.lastSeenAt>=now()-make_interval(days=>f.days)) or (f.activity in ('INACTIVE','LAST_SEEN_MORE_THAN') and u.lastSeenAt<now()-make_interval(days=>f.days)))))
), registered_channels as (
  select r.id user_id,'EMAIL'::text channel,lower(trim(r.email)) destination from registered r where 'EMAIL'=any(p_channels) and r.emailEnabled and nullif(trim(r.email),'') is not null
  union all
  select r.id,'PUSH',d.expoPushToken from registered r join public.userPushDevices d on d.userId=r.id where 'PUSH'=any(p_channels) and r.pushEnabled
  union all
  select r.id,'IN_APP',r.id::text from registered r where 'IN_APP'=any(p_channels) and r.inAppEnabled
  union all
  select r.id,'SMS',r.phone from registered r where 'SMS'=any(p_channels) and r.smsEnabled and r.phone ~ '^\+[1-9][0-9]{7,14}$'
  union all
  select r.id,'WHATSAPP',r.phone from registered r where 'WHATSAPP'=any(p_channels) and r.whatsappEnabled and r.phone ~ '^\+[1-9][0-9]{7,14}$'
), waitlist_channels as (
  select null::uuid user_id,'EMAIL'::text channel,lower(trim(w.email)) destination
  from public.betaWaitlist w cross join f
  where f.sources in ('WAITLIST','BOTH') and 'EMAIL'=any(p_channels)
    and upper(coalesce(w.marketingEmailPermission,'NO'))='YES' and nullif(trim(w.email),'') is not null
    and upper(w.participantType) in ('CUSTOMER','CUSTOMERS','CLEANER','CLEANERS')
    and (f.role_name='ALL' or (f.role_name='CUSTOMER' and upper(w.participantType) in ('CUSTOMER','CUSTOMERS')) or (f.role_name='CLEANER' and upper(w.participantType) in ('CLEANER','CLEANERS')))
    and f.activity='ALL'
    and not exists(select 1 from registered r where r.emailEnabled and lower(trim(r.email))=lower(trim(w.email)))
)
select * from registered_channels union all select * from waitlist_channels;
$$;
revoke all on function public.resolve_marketing_campaign_audience(jsonb,text[]) from public,anon,authenticated;
grant execute on function public.resolve_marketing_campaign_audience(jsonb,text[]) to service_role;

create or replace function public.beta_waitlist_email_opted_in(p_email text)
returns boolean language sql security definer set search_path=public
as $$ select exists(select 1 from public.betaWaitlist where lower(trim(email))=lower(trim(p_email)) and upper(coalesce(marketingEmailPermission,'NO'))='YES') $$;
revoke all on function public.beta_waitlist_email_opted_in(text) from public,anon,authenticated;
grant execute on function public.beta_waitlist_email_opted_in(text) to service_role;

create or replace function public.unsubscribe_beta_waitlist_email(p_email text)
returns integer language plpgsql security definer set search_path=public
as $$ declare changed integer:=0; begin
  update public.betaWaitlist set marketingEmailPermission='NO',marketingConsent=jsonb_build_object('granted',false,'source','unsubscribe','timestamp',now()) where lower(trim(email))=lower(trim(p_email));
  get diagnostics changed=row_count; return changed;
end; $$;
revoke all on function public.unsubscribe_beta_waitlist_email(text) from public,anon,authenticated;
grant execute on function public.unsubscribe_beta_waitlist_email(text) to service_role;

create or replace function public.preview_marketing_campaign_audience(p_filters jsonb,p_channels text[])
returns jsonb language plpgsql security definer set search_path=public
as $$
declare eligible jsonb; filtered jsonb; counts jsonb; activity_available boolean; unknown_count bigint; suspended_count bigint; ch text; base_count bigint; eligible_count bigint;
begin
  select jsonb_object_agg(c.channel,c.n) into eligible from (select x.channel,count(distinct x.destination) n from public.resolve_marketing_campaign_audience(p_filters,p_channels) x group by x.channel) c;
  filtered:='{}'::jsonb;
  for ch in select distinct unnest(p_channels) loop
    if ch not in ('EMAIL','PUSH','IN_APP','SMS','WHATSAPP') then continue; end if;
    select count(*) into base_count from public.users u cross join (select upper(coalesce(p_filters->>'sources','REGISTERED')) sources,upper(coalesce(p_filters->>'role','ALL')) role_name,upper(coalesce(p_filters->>'activity','ALL')) activity,greatest(1,least(3650,coalesce((p_filters->>'inactiveDays')::integer,30))) days) f
      where f.sources in ('REGISTERED','BOTH') and u.role::text in ('CUSTOMER','CLEANER') and (f.role_name='ALL' or (f.role_name='CUSTOMER' and u.role::text='CUSTOMER') or (f.role_name='CLEANER' and u.role::text='CLEANER'))
        and (f.activity='ALL' or (u.lastSeenAt is not null and ((f.activity='ACTIVE' and u.lastSeenAt>=now()-make_interval(days=>f.days)) or (f.activity in ('INACTIVE','LAST_SEEN_MORE_THAN') and u.lastSeenAt<now()-make_interval(days=>f.days)))))
        and (u.isBanned or u.isSuspended or u.accountDeletedAt is not null or true);
    if ch='EMAIL' and upper(coalesce(p_filters->>'sources','REGISTERED')) in ('WAITLIST','BOTH') and upper(coalesce(p_filters->>'activity','ALL'))='ALL' then
      select base_count+count(*) into base_count from public.betaWaitlist w where upper(w.participantType) in ('CUSTOMER','CUSTOMERS','CLEANER','CLEANERS') and (upper(coalesce(p_filters->>'role','ALL'))='ALL' or (upper(coalesce(p_filters->>'role','ALL'))='CUSTOMER' and upper(w.participantType) in ('CUSTOMER','CUSTOMERS')) or (upper(coalesce(p_filters->>'role','ALL'))='CLEANER' and upper(w.participantType) in ('CLEANER','CLEANERS')));
    end if;
    select count(distinct x.destination) into eligible_count from public.resolve_marketing_campaign_audience(p_filters,array[ch]) x;
    filtered:=filtered||jsonb_build_object(ch,greatest(0,base_count-coalesce(eligible_count,0)));
  end loop;
  select exists(select 1 from public.users where lastSeenAt is not null and not isBanned and not isSuspended and accountDeletedAt is null) into activity_available;
  select count(*) into unknown_count from public.users u where upper(coalesce(p_filters->>'sources','REGISTERED')) in ('REGISTERED','BOTH') and u.role::text in ('CUSTOMER','CLEANER') and u.lastSeenAt is null and (upper(coalesce(p_filters->>'role','ALL'))='ALL' or (upper(p_filters->>'role')='CUSTOMER' and u.role::text='CUSTOMER') or (upper(p_filters->>'role')='CLEANER' and u.role::text='CLEANER'));
  select count(*) into suspended_count from public.users u where upper(coalesce(p_filters->>'sources','REGISTERED')) in ('REGISTERED','BOTH') and u.role::text in ('CUSTOMER','CLEANER') and (u.isBanned or u.isSuspended) and u.accountDeletedAt is null and (upper(coalesce(p_filters->>'role','ALL'))='ALL' or (upper(p_filters->>'role')='CUSTOMER' and u.role::text='CUSTOMER') or (upper(coalesce(p_filters->>'role','ALL'))='CLEANER' and u.role::text='CLEANER'));
  counts:=coalesce(eligible,'{}'::jsonb);
  return jsonb_build_object('counts',counts,'eligible',counts,'filtered',coalesce(filtered,'{}'::jsonb),'activityAvailable',activity_available,'unknownActivityCount',unknown_count,'suspendedCount',suspended_count);
end; $$;
revoke all on function public.preview_marketing_campaign_audience(jsonb,text[]) from public,anon,authenticated;
grant execute on function public.preview_marketing_campaign_audience(jsonb,text[]) to service_role;

create or replace function public.enqueue_filtered_marketing_campaign(p_campaign_id text,p_channels text[],p_filters jsonb)
returns jsonb language plpgsql security definer set search_path=public
as $$
declare counts jsonb;
begin
  insert into public.marketingCampaignDeliveries(campaignId,userId,channel,destination,payload)
  select p_campaign_id,r.user_id,r.channel,r.destination,
    case when r.channel='PUSH' then jsonb_build_object('title',c.subject,'body',c.message,'data',jsonb_build_object('type','ANNOUNCEMENT','campaignId',c.id,'title',c.subject,'body',c.message))
      else jsonb_build_object('subject',c.subject,'title',c.subject,'message',c.message,'body',c.message,'campaignId',c.id,'recipientSource',case when r.user_id is null then 'WAITLIST' else 'REGISTERED' end) end
  from public.resolve_marketing_campaign_audience(p_filters,p_channels) r join public.marketingCampaigns c on c.id=p_campaign_id
  on conflict(campaignId,channel,destination) do nothing;
  select jsonb_object_agg(channel,n) into counts from (select channel,count(*) n from public.marketingCampaignDeliveries where campaignId=p_campaign_id group by channel) q;
  return coalesce(counts,'{}'::jsonb);
end; $$;
revoke all on function public.enqueue_filtered_marketing_campaign(text,text[],jsonb) from public,anon,authenticated;
grant execute on function public.enqueue_filtered_marketing_campaign(text,text[],jsonb) to service_role;
