-- Serialize booking creation by actor and operation key before checking for a
-- prior result. This makes retries safe even when the first response is lost.
create or replace function public.create_booking(p_actor_id uuid,p_idempotency_key text,p_booking jsonb)
returns uuid language plpgsql security definer set search_path=public,extensions
as $$
declare existing_id uuid; result_id uuid:=gen_random_uuid(); now_at timestamptz:=now(); mode text;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_actor_id::text||':'||p_idempotency_key,0));
  select e.jobId into existing_id from public.jobEvents e
    where e.idempotencyKey='created_'||p_idempotency_key and e.actorId=p_actor_id and e.type='CREATION' limit 1;
  if existing_id is not null then return existing_id; end if;
  if coalesce(p_booking->>'category','') not in ('HOUSE','CAR','LAUNDRY','CARPET') or coalesce(trim(p_booking->>'serviceType'),'')='' or coalesce(trim(p_booking#>>'{location,address}'),'')='' then raise exception 'Service and location are required'; end if;
  mode:=upper(coalesce(p_booking->>'bookingMode','SCHEDULED'));
  if mode not in ('SCHEDULED','INSTANT') then raise exception 'Invalid booking mode'; end if;
  if mode='INSTANT' and coalesce(p_booking->>'scheduledDateTime','')<>'' then raise exception 'Instant bookings cannot carry a scheduled time'; end if;
  insert into public.jobs(id,customerId,customerName,customerPhoto,category,serviceType,checklist,description,location,
    scheduledTime,scheduledDateTime,timePreference,status,pricingStrategy,budget,biddingExpiresAt,reminderSent,photos,createdAt,data,
    bookingMode,suppliesRequired,suppliesFee,estimatedDuration,matchExpiresAt,price)
  values(result_id,p_actor_id,p_booking->>'customerName',p_booking->>'customerPhoto',p_booking->>'category',p_booking->>'serviceType',p_booking->'checklist',
    coalesce(p_booking->>'description',''),coalesce(p_booking->'location','{}'::jsonb),p_booking->>'scheduledTime',
    nullif(p_booking->>'scheduledDateTime','')::timestamptz,p_booking->>'timePreference','PENDING',coalesce(p_booking->>'pricingStrategy','RECEIVE_BIDS'),
    nullif(p_booking->>'budget','')::numeric,nullif(p_booking->>'biddingExpiresAt','')::timestamptz,coalesce((p_booking->>'reminderSent')::boolean,false),
    coalesce(array(select jsonb_array_elements_text(coalesce(p_booking->'photos','[]'::jsonb))),'{}'),now_at,p_booking,
    mode,coalesce((p_booking->>'suppliesRequired')::boolean,false),greatest(0,coalesce(nullif(p_booking->>'suppliesFee','')::numeric,0)),
    greatest(30,least(720,coalesce(nullif(p_booking->>'estimatedDuration','')::integer,120))),
    case when mode='INSTANT' then now_at+interval '3 minutes' else null end,nullif(p_booking->>'price','')::numeric);
  insert into public.openJobs(jobId,status,category,serviceType,budget,biddingExpiresAt,customerId,createdAt,data)
  values(result_id,'PENDING',p_booking->>'category',p_booking->>'serviceType',nullif(p_booking->>'budget','')::numeric,
    nullif(p_booking->>'biddingExpiresAt','')::timestamptz,p_actor_id,now_at,
    jsonb_build_object('bookingMode',mode,'scheduledDateTime',p_booking->>'scheduledDateTime','timePreference',p_booking->>'timePreference',
      'serviceType',p_booking->>'serviceType','category',p_booking->>'category','estimatedDuration',coalesce(p_booking->>'estimatedDuration','120'),
      'suppliesRequired',coalesce((p_booking->>'suppliesRequired')::boolean,false),'suppliesFee',greatest(0,coalesce(nullif(p_booking->>'suppliesFee','')::numeric,0))));
  insert into public.jobEvents(jobId,actorId,actorRole,type,newState,idempotencyKey,createdAt)
    values(result_id,p_actor_id,'CUSTOMER','CREATION','PENDING','created_'||p_idempotency_key,now_at);
  return result_id;
end; $$;

alter table public.users add column transport_options jsonb not null default '{}'::jsonb;

create or replace function public.notify_scheduled_job_cleaners(p_job_id uuid,p_customer_id uuid,p_limit integer default 20)
returns integer language plpgsql security definer set search_path=public,extensions
as $$
declare job_record public.jobs; point extensions.geography(Point,4326); starts_at timestamptz;
  duration integer; candidate record; target_cleaner_id uuid; notified integer:=0;
  service_label text; budget_label text; when_label text; distance_label text; review_pair boolean;
begin
  select * into job_record from public.jobs where id=p_job_id and customerId=p_customer_id for update;
  if not found or job_record.status<>'PENDING' or job_record.bookingMode<>'SCHEDULED' then raise exception 'Scheduled booking is unavailable'; end if;
  if coalesce((job_record.data->>'isFavoriteRebook')::boolean,false) then
    begin target_cleaner_id:=nullif(job_record.data->>'preferredCleanerId','')::uuid;
    exception when invalid_text_representation then raise exception 'Invalid preferred cleaner on rebooking'; end;
    if target_cleaner_id is null then raise exception 'Rebooking has no selected cleaner'; end if;
  end if;
  review_pair:=public.is_review_account(p_customer_id);
  if coalesce(job_record.location->>'lat','') !~ '^-?[0-9]+([.][0-9]+)?$'
     or coalesce(job_record.location->>'lng','') !~ '^-?[0-9]+([.][0-9]+)?$' then return 0; end if;
  if (job_record.location->>'lat')::double precision not between -90 and 90
     or (job_record.location->>'lng')::double precision not between -180 and 180
     or ((job_record.location->>'lat')::double precision=0 and (job_record.location->>'lng')::double precision=0) then return 0; end if;
  point:=extensions.st_setsrid(extensions.st_makepoint((job_record.location->>'lng')::float8,(job_record.location->>'lat')::float8),4326)::extensions.geography;
  starts_at:=coalesce(job_record.scheduledDateTime,now()+interval '30 minutes');
  duration:=greatest(30,least(720,coalesce(job_record.estimatedDuration,120)));
  service_label:=coalesce(nullif(trim(job_record.serviceType),''),case when job_record.category='CAR' then 'Car cleaning' else 'Home cleaning' end);
  budget_label:=case when coalesce(job_record.budget,0)>0 then 'Budget $'||trim(to_char(job_record.budget,'FM999990.00')) else 'Open budget' end;
  when_label:=to_char(starts_at at time zone 'Africa/Harare','Dy DD Mon, HH24:MI');
  for candidate in
    select u.id, extensions.st_distance(u.locationPoint,point) as meters from public.users u
    where (target_cleaner_id is null or u.id=target_cleaner_id)
      and (u.id<>p_customer_id or review_pair)
      and u.isReviewAccount=review_pair
      and u.role in ('CLEANER','CUSTOMER') and u.verificationStatus='VERIFIED' and u.cleanerAgreementAccepted
      and not u.isSuspended and not u.isBanned and u.accountDeletedAt is null
      -- Review accounts reach each other from any location, online or not; real cleaners must be online nearby.
      and (review_pair or (u.role='CLEANER' and u.status='AVAILABLE'
        and u.locationPoint is not null and u.locationUpdatedAt>now()-interval '60 minutes'
        and extensions.st_dwithin(u.locationPoint,point,least(100000,coalesce(u.serviceRadiusKm,25)*1000))))
      and (
        (job_record.category in ('HOUSE','CAR') and (cardinality(u.serviceCategories)=0 or job_record.category=any(u.serviceCategories)))
        or (job_record.category in ('LAUNDRY','CARPET') and job_record.category=any(u.serviceCategories)
          and coalesce(u.transport_options->job_record.category,'[]'::jsonb) ? (job_record.checklist->>'transport'))
      )
      and not exists(select 1 from public.jobs a where a.cleanerId=u.id and a.status in ('ASSIGNED','EN_ROUTE','IN_PROGRESS'))
      and not exists(select 1 from public.cleanerAvailabilityBlocks b where b.cleanerId=u.id
        and b.startsAt<starts_at+make_interval(mins=>duration+60) and b.endsAt>starts_at)
    order by u.locationPoint<->point nulls last limit case when target_cleaner_id is null then greatest(1,least(coalesce(p_limit,20),50)) else 1 end
  loop
    insert into public.scheduledJobNotices(jobId,cleanerId) values(p_job_id,candidate.id) on conflict(jobId,cleanerId) do nothing;
    if found then
      distance_label:=case when candidate.meters is null then 'nearby' when candidate.meters<1000 then 'under 1 km away' else trim(to_char(candidate.meters/1000.0,'FM990.0'))||' km away' end;
      perform public.create_notification_outbox(candidate.id,
        case when target_cleaner_id is null then service_label||' request '||distance_label else 'A customer wants to book you again' end,
        case when target_cleaner_id is null then budget_label||' · '||when_label||'. Review the job and send a quote if it fits.'
          else service_label||' · '||when_label||'. Review the job details and send your quote in Detail.' end,
        'NEW_SCHEDULED_JOB',p_job_id,jsonb_build_object('bookingMode','SCHEDULED','isFavoriteRebook',target_cleaner_id is not null,'distanceMeters',case when candidate.meters is null then null else round(candidate.meters) end));
      notified:=notified+1;
    end if;
  end loop;
  return notified;
end;
$$;

create function public.record_booking_handoff(p_job_id uuid, p_cleaner uuid, p_step text)
returns boolean language plpgsql set search_path=public as $$
declare booking public.jobs;
begin
  select * into booking from public.jobs where id=p_job_id for update;
  if not found or booking.cleanerId is distinct from p_cleaner
    or booking.category not in ('LAUNDRY','CARPET')
    or coalesce(booking.checklist->>'transport','') not in ('CLEANER','CUSTOMER') then
    raise exception 'Booking handoff unavailable';
  end if;
  if p_step not in ('received','returned') then raise exception 'Invalid handoff'; end if;
  if booking.data->'handoff' ? p_step then return false; end if;
  if (p_step='received' and booking.status not in ('ASSIGNED','EN_ROUTE'))
    or (p_step='returned' and (booking.status<>'IN_PROGRESS' or booking.data#>>'{handoff,received}' is null)) then
    raise exception 'Handoff is unavailable at this stage';
  end if;
  update public.jobs set arrivalAt=case when p_step='received' then coalesce(arrivalAt, now()) else arrivalAt end,
    data=jsonb_set(data,'{handoff}',
    coalesce(data->'handoff','{}'::jsonb)||jsonb_build_object(p_step,now())) where id=p_job_id;
  return true;
end;
$$;
revoke all on function public.record_booking_handoff(uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.record_booking_handoff(uuid,uuid,text) to service_role;
