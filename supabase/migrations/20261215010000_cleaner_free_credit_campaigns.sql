-- Campaign credits are recorded as commission credit, never earnings or a Paynow payment.
create table public.cleaner_credit_campaigns (
  id uuid primary key, name text not null check (char_length(name) between 1 and 100),
  audience text not null check (audience in ('new','registered','specific','all')),
  timing text not null check (timing in ('before','after')),
  amount numeric(10,2) not null check (amount between 0.01 and 1000),
  max_claims integer not null check (max_claims between 1 and 5000),
  granted integer not null default 0 check (granted between 0 and max_claims),
  starts_at timestamptz not null default now(), ends_at timestamptz not null,
  ended_at timestamptz, created_by uuid references public.users(id) on delete set null,
  check (ends_at > starts_at), check (timing <> 'before' or audience in ('new','specific','all'))
);
create table public.cleaner_credit_targets (
  campaign_id uuid references public.cleaner_credit_campaigns on delete cascade,
  user_id uuid references public.users(id) on delete cascade,
  primary key(campaign_id,user_id)
);
create table public.cleaner_credit_grants (
  campaign_id uuid references public.cleaner_credit_campaigns on delete restrict,
  user_id uuid references public.users(id) on delete cascade,
  timing text not null check(timing in ('before','after')),
  amount numeric(10,2) not null check (amount > 0),
  granted_at timestamptz not null default now(),
  primary key(campaign_id,user_id)
);
create unique index cleaner_credit_once_before on public.cleaner_credit_grants(user_id) where timing='before';
alter table public.cleaner_credit_campaigns enable row level security;
alter table public.cleaner_credit_targets enable row level security;
alter table public.cleaner_credit_grants enable row level security;
revoke all on public.cleaner_credit_campaigns,public.cleaner_credit_targets,public.cleaner_credit_grants from public,anon,authenticated;
grant select on public.cleaner_credit_campaigns to service_role;

create or replace function public.record_wallet_transaction(
  p_user_id uuid,
  p_type text,
  p_amount numeric,
  p_balance_type text,
  p_description text,
  p_idempotency_key text,
  p_job_id uuid default null,
  p_payment_id text default null
) returns public.walletTransactions
language plpgsql security definer set search_path = public
as $$
declare result public.walletTransactions;
begin
  if p_amount <= 0 or p_type not in ('CREDIT','DEBIT') or p_balance_type not in ('GENERAL','EARNINGS','COMMISSION') then
    raise exception 'Invalid wallet transaction';
  end if;
  select * into result from public.walletTransactions where idempotencyKey = p_idempotency_key;
  if found then return result; end if;
  perform 1 from public.users where id = p_user_id for update;
  if not found then raise exception 'Wallet owner not found'; end if;
  if p_balance_type = 'GENERAL' then
    -- Aggregate balance includes commission/earnings. Promotional credit is
    -- never a source of GENERAL spending, including after a role switch.
    if p_type='DEBIT' and exists(select 1 from public.cleaner_credit_grants where user_id=p_user_id)
      and exists(select 1 from public.users where id=p_user_id and balance-commissionBalance-earningsBalance < p_amount)
    then raise exception 'Insufficient general wallet funds'; end if;
    update public.users set balance = balance + case when p_type = 'CREDIT' then p_amount else -p_amount end where id = p_user_id;
  elsif p_balance_type = 'EARNINGS' then
    update public.users set earningsBalance = earningsBalance + case when p_type = 'CREDIT' then p_amount else -p_amount end,
      balance = balance + case when p_type = 'CREDIT' then p_amount else -p_amount end where id = p_user_id;
  else
    update public.users set commissionBalance = commissionBalance + case when p_type = 'CREDIT' then p_amount else -p_amount end,
      balance = balance + case when p_type = 'CREDIT' then p_amount else -p_amount end where id = p_user_id;
  end if;
  insert into public.walletTransactions(userId, jobId, paymentId, type, amount, balanceType, description, idempotencyKey)
    values (p_user_id, p_job_id, p_payment_id, p_type, p_amount, p_balance_type, p_description, p_idempotency_key)
    returning * into result;
  return result;
end;
$$;
revoke all on function public.record_wallet_transaction(uuid,text,numeric,text,text,text,uuid,text) from public, anon, authenticated;
grant execute on function public.record_wallet_transaction(uuid,text,numeric,text,text,text,uuid,text) to service_role;


-- Called after the user row is locked; campaign row lock serializes the grant cap.
create function public.apply_cleaner_campaign_credit(p_user uuid,p_campaign uuid)
returns numeric language plpgsql security definer set search_path=public as $$
declare c public.cleaner_credit_campaigns;
begin
  select * into c from public.cleaner_credit_campaigns where id=p_campaign for update;
  if not found or c.ended_at is not null or c.starts_at>now() or c.ends_at<=now() or c.granted>=c.max_claims then return 0; end if;
  insert into public.cleaner_credit_grants(campaign_id,user_id,timing,amount)
    values(c.id,p_user,c.timing,c.amount) on conflict do nothing;
  if not found then return 0; end if;
  perform public.record_wallet_transaction(p_user,'CREDIT',c.amount,'COMMISSION',
    'Detail promotional commission credit','cleaner_campaign_'||c.id||'_'||p_user,null,null);
  update public.cleaner_credit_campaigns set granted=granted+1 where id=c.id;
  return c.amount;
end; $$;
revoke all on function public.apply_cleaner_campaign_credit(uuid,uuid) from public,anon,authenticated,service_role;

-- Registration caller is server-authenticated; preview makes no writes.
create function public.cleaner_registration_credit(p_user uuid,p_claim boolean)
returns jsonb language plpgsql security definer set search_path=public as $$
declare u public.users; c public.cleaner_credit_campaigns; award numeric:=0; prior numeric;
begin
  select * into u from public.users where id=p_user for update;
  if not found or u.role<>'CUSTOMER' or u.cleanerAgreementAccepted or u.cleanerOnboardingComplete or u.isSuspended or u.isBanned
    or u.accountDeletedAt is not null or coalesce(u.walletRestricted,false) or coalesce(u.isReviewAccount,false)
  then return jsonb_build_object('offer',0,'awarded',0,'due',2); end if;
  select amount into prior from public.cleaner_credit_grants where user_id=p_user and timing='before';
  if prior is null and u.cleanerVerificationFeePaidAt is null and u.verificationStatus='NOT_STARTED' then
    select * into c from public.cleaner_credit_campaigns q
    where q.timing='before' and q.ended_at is null and q.starts_at<=now() and q.ends_at>now() and q.granted<q.max_claims
      and (q.audience in ('new','all') or exists(select 1 from public.cleaner_credit_targets where campaign_id=q.id and user_id=p_user))
    order by q.amount desc,q.starts_at,q.id limit 1;
    if p_claim and c.id is not null then
      if exists(select 1 from public.payments p where p.customerId=p_user and p.data->>'purpose'='VERIFICATION'
        and p.status in ('INITIATING','PENDING')) then
        raise exception 'Check your pending registration payment before claiming the offer';
      end if;
      award:=public.apply_cleaner_campaign_credit(p_user,c.id);
    end if;
  end if;
  -- Preserve legacy $2 top-up when no sponsorship was granted.
  return jsonb_build_object('offer',coalesce(c.amount,0),'awarded',coalesce(prior,award),
    'due',case when u.cleanerVerificationFeePaidAt is not null or u.verificationStatus='VERIFIED'
      or u.commissionBalance+award>=2 then 0
      when prior is not null or award>0 then greatest(0,2-u.commissionBalance-award)
      else 2 end);
end; $$;
revoke all on function public.cleaner_registration_credit(uuid,boolean) from public,anon,authenticated;
grant execute on function public.cleaner_registration_credit(uuid,boolean) to service_role;

-- One-time after-registration campaigns fire on the actual first agreement acceptance.
create function public.grant_cleaner_join_credit() returns trigger
language plpgsql security definer set search_path=public as $$
declare c record;
begin
  if old.cleanerAgreementAccepted or not new.cleanerAgreementAccepted or not new.cleanerOnboardingComplete
    or new.cleanerVerificationFeePaidAt is null or new.role<>'CLEANER' or new.isSuspended or new.isBanned
    or new.accountDeletedAt is not null or coalesce(new.walletRestricted,false) or coalesce(new.isReviewAccount,false)
    or exists(select 1 from public.cleaner_credit_grants where user_id=new.id and timing='before')
  then return new; end if;
  for c in select q.id from public.cleaner_credit_campaigns q
    where q.timing='after' and q.ended_at is null and q.starts_at<=now() and q.ends_at>now()
    and (q.audience in ('new','all') or exists(select 1 from public.cleaner_credit_targets where campaign_id=q.id and user_id=new.id))
    order by q.id
  loop perform public.apply_cleaner_campaign_credit(new.id,c.id); end loop;
  return new;
end; $$;
revoke all on function public.grant_cleaner_join_credit() from public,anon,authenticated,service_role;
create trigger cleaner_credit_on_agreement after update of cleanerAgreementAccepted on public.users
  for each row execute function public.grant_cleaner_join_credit();

-- Admin activation and immediate grants use one transaction. No silently truncated audience.
create function public.create_cleaner_credit_campaign(
  p_actor uuid,p_id uuid,p_name text,p_audience text,p_timing text,p_amount numeric,
  p_duration integer,p_max integer,p_targets uuid[]
) returns jsonb language plpgsql security definer set search_path=public as $$
declare c public.cleaner_credit_campaigns; ids uuid[]; uid uuid;
begin
  if p_duration not between 1 and 365 or p_max not between 1 and 5000 or p_amount<>round(p_amount,2)
    or coalesce(cardinality(p_targets),0)>5000 or (p_audience='specific')<>(coalesce(cardinality(p_targets),0)>0)
    or (p_audience='specific' and exists(select 1 from unnest(p_targets) t(id) where not exists(select 1 from public.users u where u.id=t.id)))
  then raise exception 'Invalid credit campaign settings'; end if;
  insert into public.cleaner_credit_campaigns(id,name,audience,timing,amount,max_claims,ends_at,created_by)
    values(p_id,p_name,p_audience,p_timing,p_amount,p_max,now()+make_interval(days=>p_duration),p_actor)
    on conflict(id) do nothing returning * into c;
  if not found then
    select * into c from public.cleaner_credit_campaigns where id=p_id and created_by=p_actor;
    if not found then raise exception 'Campaign ID unavailable'; end if;
    return jsonb_build_object('id',c.id,'granted',c.granted);
  end if;
  if p_audience='specific' then
    insert into public.cleaner_credit_targets(campaign_id,user_id)
      select distinct p_id,t.id from unnest(p_targets) t(id);
  end if;
  if p_timing='after' and p_audience in ('registered','all','specific') then
    select array(select u.id from public.users u where u.cleanerAgreementAccepted and u.cleanerOnboardingComplete
      and not u.isBanned and not u.isSuspended and u.accountDeletedAt is null and not coalesce(u.walletRestricted,false)
      and not coalesce(u.isReviewAccount,false) and (p_audience<>'specific' or u.id=any(p_targets))
      order by u.id limit p_max+1 for update) into ids;
    if cardinality(ids)>p_max then raise exception 'Increase the grant limit or select fewer existing cleaners'; end if;
    foreach uid in array ids loop perform public.apply_cleaner_campaign_credit(uid,p_id); end loop;
  end if;
  select * into c from public.cleaner_credit_campaigns where id=p_id;
  insert into public.adminAuditEvents(action,actorId,targetId,reason,data)
    values('create_cleaner_credit_campaign',p_actor,p_id::text,p_name,
      jsonb_build_object('audience',p_audience,'timing',p_timing,'amount',p_amount,'maxClaims',p_max,'durationDays',p_duration));
  return jsonb_build_object('id',c.id,'granted',c.granted);
end; $$;
revoke all on function public.create_cleaner_credit_campaign(uuid,uuid,text,text,text,numeric,integer,integer,uuid[]) from public,anon,authenticated;
grant execute on function public.create_cleaner_credit_campaign(uuid,uuid,text,text,text,numeric,integer,integer,uuid[]) to service_role;

create function public.end_cleaner_credit_campaign(p_actor uuid,p_id uuid)
returns boolean language plpgsql security definer set search_path=public as $$
begin
  update public.cleaner_credit_campaigns set ended_at=now() where id=p_id and ended_at is null;
  if not found then return false; end if;
  insert into public.adminAuditEvents(action,actorId,targetId,reason)
    values('end_cleaner_credit_campaign',p_actor,p_id::text,'Ended future claims. Existing credits retained.');
  return true;
end; $$;
revoke all on function public.end_cleaner_credit_campaign(uuid,uuid) from public,anon,authenticated;
grant execute on function public.end_cleaner_credit_campaign(uuid,uuid) to service_role;
