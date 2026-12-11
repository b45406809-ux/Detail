-- Organization team visibility (Phase 1): cleaner consent, leaving, team dashboard,
-- one cleaner's jobs, live team view and monthly statement.

alter table public.organizationMembers
  add column if not exists joinedAt timestamptz,
  add column if not exists sharingConsentAt timestamptz,
  add column if not exists sharingConsentVersion smallint,
  add column if not exists data jsonb not null default '{}'::jsonb;

update public.organizationMembers set joinedAt = createdAt where joinedAt is null;
alter table public.organizationMembers alter column joinedAt set default now();
alter table public.organizationMembers alter column joinedAt set not null;

create or replace function public.organization_sharing_consent_version()
returns smallint language sql immutable as $$ select 1::smallint $$;

revoke all on function public.organization_sharing_consent_version() from public,anon,authenticated;
grant execute on function public.organization_sharing_consent_version() to service_role;

-- Returns the organization a user may view as owner, or null.
create or replace function public.organization_for_viewer(p_user_id uuid)
returns uuid language sql stable security definer set search_path=public as $$
  select o.id from public.organizations o
  where o.ownerId = p_user_id
  order by o.createdAt limit 1
$$;

revoke all on function public.organization_for_viewer(uuid) from public,anon,authenticated;
grant execute on function public.organization_for_viewer(uuid) to service_role;

-- Join with consent. The old join_organization_secure stays for older app builds.
create or replace function public.join_organization_with_consent(
  p_user_id uuid, p_email text, p_code_hash text, p_consent_version smallint
) returns uuid language plpgsql security definer set search_path=public as $$
declare org_id uuid;
begin
  if p_consent_version is distinct from public.organization_sharing_consent_version() then
    raise exception 'Please review and accept what your organization can see before joining';
  end if;
  org_id := public.join_organization_secure(p_user_id, p_email, p_code_hash);
  update public.organizationMembers
     set sharingConsentAt = now(), sharingConsentVersion = p_consent_version, joinedAt = now(), status = 'ACTIVE'
   where organizationId = org_id and userId = p_user_id;
  return org_id;
end; $$;

revoke all on function public.join_organization_with_consent(uuid,text,text,smallint) from public,anon,authenticated;
grant execute on function public.join_organization_with_consent(uuid,text,text,smallint) to service_role;

-- Give consent later (members who joined before this release).
create or replace function public.accept_organization_sharing(p_user_id uuid, p_consent_version smallint)
returns jsonb language plpgsql security definer set search_path=public as $$
declare m public.organizationMembers;
begin
  if p_consent_version is distinct from public.organization_sharing_consent_version() then
    raise exception 'Please update the app and try again';
  end if;
  select * into m from public.organizationMembers where userId = p_user_id and status = 'ACTIVE' for update;
  if not found then raise exception 'You are not part of an organization'; end if;
  update public.organizationMembers set sharingConsentAt = now(), sharingConsentVersion = p_consent_version where id = m.id;
  return jsonb_build_object('success', true, 'organizationId', m.organizationId);
end; $$;

revoke all on function public.accept_organization_sharing(uuid,smallint) from public,anon,authenticated;
grant execute on function public.accept_organization_sharing(uuid,smallint) to service_role;

-- Cleaner leaves the organization. The owner cannot leave.
create or replace function public.leave_organization_secure(p_user_id uuid)
returns jsonb language plpgsql security definer set search_path=public as $$
declare m public.organizationMembers;
begin
  if exists(select 1 from public.organizations where ownerId = p_user_id) then
    raise exception 'The organization owner cannot leave their own organization';
  end if;
  select * into m from public.organizationMembers where userId = p_user_id for update;
  if not found then raise exception 'You are not part of an organization'; end if;
  delete from public.organizationMembers where id = m.id;
  update public.users set organizationId = null, accountType = 'INDIVIDUAL', updatedAt = now()
   where id = p_user_id and organizationId = m.organizationId;
  return jsonb_build_object('success', true);
end; $$;

revoke all on function public.leave_organization_secure(uuid) from public,anon,authenticated;
grant execute on function public.leave_organization_secure(uuid) to service_role;

-- Team summary for the owner. Money and jobs count only from each member's join date,
-- and only for members who agreed to share.
create or replace function public.organization_team_summary(p_viewer_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare org public.organizations; result jsonb; members jsonb;
begin
  if p_from is null or p_to is null or p_to <= p_from then raise exception 'Choose a valid date range'; end if;
  if p_to - p_from > interval '370 days' then raise exception 'Choose a date range of up to one year'; end if;
  select * into org from public.organizations where id = public.organization_for_viewer(p_viewer_id);
  if not found then raise exception 'Only the organization owner can view team results'; end if;

  with base as (
    select m.id as memberid, m.userid, m.joinedat, m.sharingconsentat, m.sharingconsentversion, m.cleanername,
           u.displayname, u.photourl, u.status as availability, u.accountdeletedat,
           greatest(p_from, m.joinedat) as start_at,
           (m.sharingconsentat is not null and m.sharingconsentversion >= public.organization_sharing_consent_version()) as sharing
      from public.organizationMembers m
      join public.users u on u.id = m.userId
     where m.organizationId = org.id and m.status = 'ACTIVE' and u.accountDeletedAt is null
  ),
  stats as (
    select b.memberid,
      count(j.id) filter (where j.status='COMPLETED' and coalesce(j.completionSubmittedAt,j.updatedAt) >= b.start_at and coalesce(j.completionSubmittedAt,j.updatedAt) < p_to) as jobs_completed,
      coalesce(sum((j.earnings->>'gross')::numeric) filter (where j.status='COMPLETED' and j.earnings->>'finalized'='true' and coalesce(j.completionSubmittedAt,j.updatedAt) >= b.start_at and coalesce(j.completionSubmittedAt,j.updatedAt) < p_to),0) as gross,
      coalesce(sum((j.earnings->>'commission')::numeric) filter (where j.status='COMPLETED' and j.earnings->>'finalized'='true' and coalesce(j.completionSubmittedAt,j.updatedAt) >= b.start_at and coalesce(j.completionSubmittedAt,j.updatedAt) < p_to),0) as commission,
      coalesce(sum((j.earnings->>'net')::numeric) filter (where j.status='COMPLETED' and j.earnings->>'finalized'='true' and coalesce(j.completionSubmittedAt,j.updatedAt) >= b.start_at and coalesce(j.completionSubmittedAt,j.updatedAt) < p_to),0) as net,
      count(j.id) filter (where j.status in ('ASSIGNED','EN_ROUTE','IN_PROGRESS') and j.updatedAt >= b.joinedAt) as jobs_active,
      count(j.id) filter (where j.status='CANCELLED' and j.updatedAt >= b.start_at and j.updatedAt < p_to) as jobs_cancelled
      from base b left join public.jobs j on j.cleanerId = b.userId
     group by b.memberid
  ),
  ratings as (
    select b.memberid, round(avg(r.rating)::numeric,2) as avg_rating, count(r.id) as rating_count
      from base b left join public.reviews r on r.cleanerId = b.userId and r.createdAt >= b.start_at and r.createdAt < p_to
     group by b.memberid
  ),
  rows_out as (
    select b.*, s.jobs_completed, s.gross, s.commission, s.net, s.jobs_active, s.jobs_cancelled, rt.avg_rating, rt.rating_count
      from base b join stats s on s.memberid=b.memberid join ratings rt on rt.memberid=b.memberid
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'memberId', memberid, 'cleanerId', userid,
      'name', coalesce(nullif(displayname,''), nullif(cleanername,''), 'Cleaner'),
      'photoPath', nullif(photourl,''), 'joinedAt', joinedat,
      'sharing', sharing,
      'availability', case when sharing then availability else null end,
      'jobsCompleted', case when sharing then jobs_completed else null end,
      'gross', case when sharing then round(gross,2) else null end,
      'commission', case when sharing then round(commission,2) else null end,
      'net', case when sharing then round(net,2) else null end,
      'jobsActive', case when sharing then jobs_active else null end,
      'jobsCancelled', case when sharing then jobs_cancelled else null end,
      'ratingAverage', case when sharing then avg_rating else null end,
      'ratingCount', case when sharing then rating_count else null end
    ) order by sharing desc, case when sharing then net end desc nulls last, coalesce(nullif(displayname,''), 'Cleaner') asc), '[]'::jsonb)
    into members
    from rows_out;

  return jsonb_build_object(
    'organization', jsonb_build_object('id', org.id, 'name', org.name),
    'range', jsonb_build_object('from', p_from, 'to', p_to),
    'totals', jsonb_build_object(
      'jobsCompleted', coalesce((select sum((x->>'jobsCompleted')::int) from jsonb_array_elements(members) x),0),
      'gross', coalesce((select round(sum((x->>'gross')::numeric),2) from jsonb_array_elements(members) x),0),
      'commission', coalesce((select round(sum((x->>'commission')::numeric),2) from jsonb_array_elements(members) x),0),
      'net', coalesce((select round(sum((x->>'net')::numeric),2) from jsonb_array_elements(members) x),0),
      'jobsActive', coalesce((select sum((x->>'jobsActive')::int) from jsonb_array_elements(members) x),0),
      'jobsCancelled', coalesce((select sum((x->>'jobsCancelled')::int) from jsonb_array_elements(members) x),0),
      'ratingAverage', (select round(avg(r.rating)::numeric,2) from public.reviews r
                         where r.cleanerId in (select userid from public.organizationMembers where organizationId=org.id and sharingconsentat is not null)
                           and r.createdAt >= p_from and r.createdAt < p_to),
      'ratingCount', coalesce((select sum((x->>'ratingCount')::int) from jsonb_array_elements(members) x),0),
      'members', jsonb_array_length(members),
      'membersSharing', coalesce((select count(*) from jsonb_array_elements(members) x where (x->>'sharing')::boolean),0)
    ),
    'members', members
  );
end; $$;

revoke all on function public.organization_team_summary(uuid,timestamptz,timestamptz) from public,anon,authenticated;
grant execute on function public.organization_team_summary(uuid,timestamptz,timestamptz) to service_role;

-- One sharing member's jobs, newest first, keyset-paginated.
create or replace function public.organization_member_jobs(
  p_viewer_id uuid, p_member_id uuid, p_group text, p_before timestamptz, p_limit integer
) returns jsonb language plpgsql stable security definer set search_path=public as $$
declare org_id uuid; m public.organizationMembers; u public.users; lim integer; statuses text[]; rows_json jsonb; next_before timestamptz;
begin
  if p_group not in ('ACTIVE','COMPLETED','CANCELLED') then raise exception 'Choose active, completed or cancelled jobs'; end if;
  lim := least(greatest(coalesce(p_limit,20),1),50);
  statuses := case p_group when 'ACTIVE' then array['ASSIGNED','EN_ROUTE','IN_PROGRESS'] when 'COMPLETED' then array['COMPLETED'] else array['CANCELLED'] end;
  org_id := public.organization_for_viewer(p_viewer_id);
  if org_id is null then raise exception 'Only the organization owner can view team results'; end if;
  select * into m from public.organizationMembers where id = p_member_id and organizationId = org_id and status = 'ACTIVE';
  if not found then raise exception 'This cleaner is not in your organization'; end if;
  if m.sharingConsentAt is null or m.sharingConsentVersion < public.organization_sharing_consent_version() then
    raise exception 'This cleaner has not agreed to share their work yet';
  end if;
  select * into u from public.users where id = m.userId;

  with page as (
    select j.id, j.status, j.serviceType, j.category, j.scheduledDateTime, j.completionSubmittedAt, j.price, j.earnings,
           j.data, j.updatedAt,
           coalesce(j.completionSubmittedAt, j.scheduledDateTime, j.updatedAt) as sort_at
      from public.jobs j
     where j.cleanerId = m.userId and j.status = any(statuses)
       and coalesce(j.completionSubmittedAt, j.updatedAt) >= m.joinedAt
       and (p_before is null or coalesce(j.completionSubmittedAt, j.scheduledDateTime, j.updatedAt) < p_before)
     order by sort_at desc, j.id desc
     limit lim
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'jobId', p.id, 'status', p.status, 'serviceType', p.serviceType, 'category', p.category,
      'scheduledAt', p.scheduledDateTime, 'completedAt', p.completionSubmittedAt,
      'price', p.price,
      'commission', case when p.earnings->>'finalized'='true' then (p.earnings->>'commission')::numeric else null end,
      'net', case when p.earnings->>'finalized'='true' then (p.earnings->>'net')::numeric else null end,
      'moneyFinal', coalesce(p.earnings->>'finalized','false')='true',
      'rating', (select r.rating from public.reviews r where r.jobId = p.id),
      'customerConfirmed', coalesce(p.data#>>'{customerCompletionResponse,status}','') in ('CONFIRMED','AUTO_CONFIRMED')
    ) order by p.sort_at desc, p.id desc), '[]'::jsonb),
    max(p.sort_at)
    into rows_json, next_before
    from page p;

  return jsonb_build_object(
    'member', jsonb_build_object(
      'memberId', m.id, 'name', coalesce(nullif(u.displayName,''), nullif(m.cleanerName,''), 'Cleaner'),
      'photoPath', nullif(u.photoURL,''), 'joinedAt', m.joinedAt, 'availability', u.status,
      'ratingAverage', (select round(avg(r.rating)::numeric,2) from public.reviews r where r.cleanerId=m.userId and r.createdAt>=m.joinedAt),
      'ratingCount', (select count(*) from public.reviews r where r.cleanerId=m.userId and r.createdAt>=m.joinedAt),
      'jobsCompletedAllTime', (select count(*) from public.jobs j where j.cleanerId=m.userId and j.status='COMPLETED' and coalesce(j.completionSubmittedAt,j.updatedAt)>=m.joinedAt)
    ),
    'jobs', rows_json,
    'nextBefore', case when jsonb_array_length(rows_json) >= lim then next_before else null end
  );
end; $$;

revoke all on function public.organization_member_jobs(uuid,uuid,text,timestamptz,integer) from public,anon,authenticated;
grant execute on function public.organization_member_jobs(uuid,uuid,text,timestamptz,integer) to service_role;

-- Live view: sharing members who are online, with a recent location and any active job.
create or replace function public.organization_team_live(p_viewer_id uuid)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare org_id uuid; result jsonb;
begin
  org_id := public.organization_for_viewer(p_viewer_id);
  if org_id is null then raise exception 'Only the organization owner can view team results'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'memberId', m.id,
      'name', coalesce(nullif(u.displayName,''), nullif(m.cleanerName,''), 'Cleaner'),
      'photoPath', nullif(u.photoURL,''),
      'availability', u.status,
      'position', case when u.status <> 'OFFLINE' and u.locationUpdatedAt > now() - interval '10 minutes' and u.location ? 'lat' and u.location ? 'lng'
                       then jsonb_build_object('lat', (u.location->>'lat')::float8, 'lng', (u.location->>'lng')::float8, 'updatedAt', u.locationUpdatedAt) end,
      'currentJob', (select jsonb_build_object('jobId', j.id, 'status', j.status, 'serviceType', j.serviceType, 'scheduledAt', j.scheduledDateTime)
                       from public.jobs j where j.cleanerId = m.userId and j.status in ('ASSIGNED','EN_ROUTE','IN_PROGRESS')
                      order by j.updatedAt desc limit 1)
    ) order by coalesce(nullif(u.displayName,''),'Cleaner')), '[]'::jsonb)
    into result
    from public.organizationMembers m join public.users u on u.id = m.userId
   where m.organizationId = org_id and m.status = 'ACTIVE' and u.accountDeletedAt is null
     and m.sharingConsentAt is not null and m.sharingConsentVersion >= public.organization_sharing_consent_version();
  return jsonb_build_object('members', result);
end; $$;

revoke all on function public.organization_team_live(uuid) from public,anon,authenticated;
grant execute on function public.organization_team_live(uuid) to service_role;

-- Monthly statement: finalized completed jobs in a range, optionally for one member.
create or replace function public.organization_statement(p_viewer_id uuid, p_member_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare org public.organizations; rows_json jsonb;
begin
  if p_from is null or p_to is null or p_to <= p_from or p_to - p_from > interval '32 days' then
    raise exception 'Choose one month at a time';
  end if;
  select * into org from public.organizations where id = public.organization_for_viewer(p_viewer_id);
  if not found then raise exception 'Only the organization owner can view team results'; end if;
  if p_member_id is not null and not exists(
      select 1 from public.organizationMembers m where m.id = p_member_id and m.organizationId = org.id and m.status='ACTIVE'
        and m.sharingConsentAt is not null and m.sharingConsentVersion >= public.organization_sharing_consent_version()) then
    raise exception 'This cleaner has not agreed to share their work yet';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'completedAt', x.completedat, 'cleanerName', x.cleaner, 'serviceType', x.servicetype,
      'price', round(x.gross,2), 'commission', round(x.commission,2), 'net', round(x.net,2)
    ) order by x.completedat asc), '[]'::jsonb)
    into rows_json
    from (
      select coalesce(j.completionSubmittedAt,j.updatedAt) as completedat, coalesce(nullif(u.displayName,''),'Cleaner') as cleaner,
             j.serviceType as servicetype, (j.earnings->>'gross')::numeric as gross,
             (j.earnings->>'commission')::numeric as commission, (j.earnings->>'net')::numeric as net
        from public.organizationMembers m
        join public.users u on u.id = m.userId
        join public.jobs j on j.cleanerId = m.userId
       where m.organizationId = org.id and m.status='ACTIVE' and u.accountDeletedAt is null
         and m.sharingConsentAt is not null and m.sharingConsentVersion >= public.organization_sharing_consent_version()
         and (p_member_id is null or m.id = p_member_id)
         and j.status = 'COMPLETED' and j.earnings->>'finalized' = 'true'
         and coalesce(j.completionSubmittedAt,j.updatedAt) >= greatest(p_from, m.joinedAt)
         and coalesce(j.completionSubmittedAt,j.updatedAt) < p_to
    ) x;

  return jsonb_build_object(
    'organization', jsonb_build_object('name', org.name),
    'range', jsonb_build_object('from', p_from, 'to', p_to),
    'rows', rows_json,
    'totals', jsonb_build_object(
      'jobs', jsonb_array_length(rows_json),
      'gross', coalesce((select round(sum((x->>'price')::numeric),2) from jsonb_array_elements(rows_json) x),0),
      'commission', coalesce((select round(sum((x->>'commission')::numeric),2) from jsonb_array_elements(rows_json) x),0),
      'net', coalesce((select round(sum((x->>'net')::numeric),2) from jsonb_array_elements(rows_json) x),0)
    )
  );
end; $$;

revoke all on function public.organization_statement(uuid,uuid,timestamptz,timestamptz) from public,anon,authenticated;
grant execute on function public.organization_statement(uuid,uuid,timestamptz,timestamptz) to service_role;
