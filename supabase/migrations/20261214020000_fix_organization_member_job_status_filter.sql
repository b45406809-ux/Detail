-- Compare the job enum as text against the role-specific status list.
-- This keeps the paginated organization dashboard query valid in PostgreSQL.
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
     where j.cleanerId = m.userId and j.status::text = any(statuses)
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
