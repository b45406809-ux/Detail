-- Arrival check: allow 500 m (phone GPS can be off by a few hundred metres) and tell the
-- cleaner how far they are from the booking pin instead of a bare refusal.
create or replace function public.mark_booking_arrived(
  p_job_id uuid,
  p_actor_id uuid,
  p_idempotency_key text,
  p_latitude double precision,
  p_longitude double precision
) returns timestamptz
language plpgsql
security definer
set search_path=public
as $$
declare
  job_record public.jobs;
  arrival timestamptz;
  target_lat double precision;
  target_lng double precision;
  distance_m double precision;
begin
  select * into job_record from public.jobs where id=p_job_id for update;
  if not found or job_record.cleanerId<>p_actor_id or job_record.status<>'EN_ROUTE' then
    raise exception 'Only the assigned cleaner can record arrival while en route';
  end if;
  if job_record.arrivalAt is not null then return job_record.arrivalAt; end if;
  if p_idempotency_key is null or length(trim(p_idempotency_key))<8
     or p_latitude is null or p_longitude is null
     or p_latitude not between -90 and 90 or p_longitude not between -180 and 180 then
    raise exception 'A current location is required to record arrival';
  end if;
  if coalesce(job_record.location->>'lat','') !~ '^-?[0-9]+([.][0-9]+)?$'
     or coalesce(job_record.location->>'lng','') !~ '^-?[0-9]+([.][0-9]+)?$' then
    raise exception 'This booking has no verifiable map location';
  end if;
  target_lat:=(job_record.location->>'lat')::double precision;
  target_lng:=(job_record.location->>'lng')::double precision;
  if target_lat not between -90 and 90 or target_lng not between -180 and 180 then
    raise exception 'This booking has no verifiable map location';
  end if;
  distance_m:=6371000*2*asin(sqrt(
    power(sin(radians(target_lat-p_latitude)/2),2)+
    cos(radians(p_latitude))*cos(radians(target_lat))*power(sin(radians(target_lng-p_longitude)/2),2)
  ));
  if distance_m>500 then
    raise exception 'You are about % km from the booking location. Move within 500 m to record arrival', round((distance_m/1000)::numeric,1);
  end if;
  arrival:=now();
  update public.jobs set arrivalAt=arrival,updatedAt=arrival where id=p_job_id;
  insert into public.jobEvents(jobId,actorId,actorRole,type,previousState,newState,idempotencyKey,data)
    values(p_job_id,p_actor_id,'CLEANER','ARRIVED','EN_ROUTE','EN_ROUTE',p_idempotency_key,jsonb_build_object('arrivalAt',arrival,'distanceMeters',round(distance_m::numeric)))
    on conflict(jobId,idempotencyKey) do nothing;
  return arrival;
end;
$$;
