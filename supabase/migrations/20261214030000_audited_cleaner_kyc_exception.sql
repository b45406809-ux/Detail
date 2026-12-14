-- A narrow, audited alternative to Didit for a specifically reviewed cleaner.
-- This never changes verificationStatus or creates a provider KYC result.
alter table public.users
  add column if not exists cleanerKycExceptionAt timestamptz;

create or replace function public.has_cleaner_kyc_exception(p_user_id uuid)
returns boolean language sql stable security definer set search_path=public as $$
  select exists(select 1 from public.users u where u.id=p_user_id and u.cleanerKycExceptionAt is not null
    and u.role='CLEANER' and not u.isSuspended and not u.isBanned and u.accountDeletedAt is null
    and not coalesce(u.walletRestricted,false) and u.verificationStatus<>'REJECTED'
    and not exists(select 1 from public.privateKyc k where k.userId=u.id and lower(k.status) in ('declined','rejected','failed','action required')))
$$;
revoke all on function public.has_cleaner_kyc_exception(uuid) from public,anon,authenticated;
grant execute on function public.has_cleaner_kyc_exception(uuid) to authenticated,service_role;

create or replace function public.cleaner_marketplace_kyc_allowed(p_user_id uuid)
returns boolean language sql stable security definer set search_path=public as $$
  select exists(select 1 from public.users u where u.id=p_user_id and u.role='CLEANER'
    and (u.verificationStatus='VERIFIED' or (u.cleanerKycExceptionAt is not null and u.verificationStatus<>'REJECTED'))
    and not u.isSuspended and not u.isBanned and u.accountDeletedAt is null and not coalesce(u.walletRestricted,false)
    and (u.verificationStatus='VERIFIED' or not exists(select 1 from public.privateKyc k where k.userId=u.id and lower(k.status) in ('declined','rejected','failed','action required'))))
$$;
revoke all on function public.cleaner_marketplace_kyc_allowed(uuid) from public,anon;
grant execute on function public.cleaner_marketplace_kyc_allowed(uuid) to authenticated,service_role;

drop policy if exists "Users read own and verified cleaner profiles" on public.users;
create policy "Users read own and eligible cleaner profiles" on public.users for select to authenticated
using (id=auth.uid() or public.cleaner_marketplace_kyc_allowed(id) or public.is_admin());
drop policy if exists "Job participant and eligible cleaner read" on public.jobs;
create policy "Job participant and eligible cleaner read" on public.jobs for select to authenticated
using (customerId=auth.uid() or cleanerId=auth.uid() or public.is_admin() or (status='PENDING' and exists (
  select 1 from public.users u where u.id=auth.uid() and public.cleaner_marketplace_kyc_allowed(u.id) and u.cleanerAgreementAccepted)));
drop policy if exists "Verified cleaners read open feed" on public.openJobs;
drop policy if exists "Verified cleaners read sanitized open feed" on public.openJobs;
create policy "Eligible cleaners read open feed" on public.openJobs for select to authenticated
using ((status='PENDING' and exists (select 1 from public.users u where u.id=auth.uid()
  and public.cleaner_marketplace_kyc_allowed(u.id) and u.cleanerAgreementAccepted)) or customerId=auth.uid() or public.is_admin());
drop policy if exists "Verified cleaner profile photos visible to authenticated users" on storage.objects;
create policy "Eligible cleaner profile photos visible to authenticated users" on storage.objects for select to authenticated
using (bucket_id='detail-media' and (storage.foldername(name))[1]='profile-photos'
  and public.cleaner_marketplace_kyc_allowed(((storage.foldername(name))[2])::uuid));

create or replace function public.accept_cleaner_agreement(p_user_id uuid)
returns boolean language plpgsql security definer set search_path=public as $$
declare profile public.users;
begin
  select * into profile from public.users where id=p_user_id for update;
  if not found or not profile.hasAgreedToTerms or not profile.cleanerOnboardingComplete
     or (profile.verificationStatus<>'VERIFIED' and not public.has_cleaner_kyc_exception(p_user_id))
     or profile.isSuspended or profile.isBanned or profile.accountDeletedAt is not null or coalesce(profile.walletRestricted,false) then
    raise exception 'Complete registration and required cleaner checks first';
  end if;
  insert into public.legalDocumentAcceptances(userId,documentType,documentVersion)
    values(p_user_id,'CLEANER','cleaner-2026-11-25-direct-payments') on conflict(userId,documentType,documentVersion) do nothing;
  update public.users set role='CLEANER',cleanerAgreementAccepted=true,updatedAt=now() where id=p_user_id;
  return true;
end; $$;
revoke all on function public.accept_cleaner_agreement(uuid) from public,anon,authenticated;
grant execute on function public.accept_cleaner_agreement(uuid) to service_role;

create or replace function public.accept_bid(
  p_actor_id uuid,p_job_id uuid,p_bid_id uuid,p_payment_method text,p_idempotency_key text
) returns jsonb language plpgsql security definer set search_path=public as $$
declare j public.jobs; b public.bids; cleaner public.users; customer public.users;
  existing_event public.jobEvents; payment public.payments; amount numeric(12,2); commission numeric(12,2);
  payment_status text; payment_reference text; payment_provider text; commission_policy smallint;
begin
  select * into j from public.jobs where id=p_job_id for update;
  if not found then raise exception 'Job not found'; end if;
  if j.customerId<>p_actor_id then raise exception 'Only the customer can accept a bid'; end if;
  select * into existing_event from public.jobEvents where jobId=p_job_id and idempotencyKey=p_idempotency_key and type='BID_ACCEPTED';
  if found then
    if existing_event.actorId<>p_actor_id or existing_event.data->>'bidId'<>p_bid_id::text then raise exception 'Idempotency key is already bound to another acceptance'; end if;
    select * into payment from public.payments where id=p_job_id::text||'_booking';
    select * into cleaner from public.users where id=j.cleanerId;
    return jsonb_build_object('success',true,'state','ASSIGNED','replayed',true,'paymentMethod',existing_event.data->>'paymentMethod',
      'payment',jsonb_build_object('status',payment.status,'amount',payment.amount,'reference',payment.reference),
      'redirectUrl',payment.redirectUrl,'cleanerId',j.cleanerId,'cleanerName',cleaner.displayName);
  end if;
  select * into b from public.bids where id=p_bid_id and jobId=p_job_id for update;
  if not found then raise exception 'Bid not found'; end if;
  if j.status not in ('PENDING','CONFIRMED') or j.cleanerId is not null then raise exception 'JOB_UNAVAILABLE'; end if;
  if b.status not in ('PENDING','COUNTERED') then raise exception 'BID_UNAVAILABLE'; end if;
  if p_payment_method not in ('WALLET','CASH','ECOCASH','INNBUCKS','PAYNOW','DIRECT_OFFLINE') then raise exception 'Invalid payment method'; end if;
  p_payment_method:='DIRECT_OFFLINE';
  select * into customer from public.users where id=p_actor_id for update;
  select * into cleaner from public.users where id=b.cleanerId for update;
  if b.cleanerId=p_actor_id and not public.is_review_account(p_actor_id) then raise exception 'OWN_QUOTE'; end if;
  if cleaner.id is null or not public.cleaner_marketplace_kyc_allowed(cleaner.id) or not cleaner.cleanerAgreementAccepted
     or not cleaner.cleanerOnboardingComplete then raise exception 'Cleaner is not eligible'; end if;
  if cleaner.photoURL is distinct from 'detail-media/profile-photos/'||cleaner.id::text||'/avatar.jpg' or cleaner.cleanerSelfieAt is null then
    raise exception 'This cleaner must update their customer-visible profile selfie before this quote can be accepted'; end if;
  if coalesce(cleaner.commissionOwed,0)>0 then raise exception 'Pay any outstanding commission before accepting more work'; end if;
  amount:=round(b.bidPrice,2); commission:=round(amount*0.1,2);
  if p_payment_method='WALLET' then
    if customer.balance<amount then raise exception 'INSUFFICIENT_FUNDS'; end if;
    perform public.record_wallet_transaction(p_actor_id,'DEBIT',amount,'GENERAL','Held for booking '||p_job_id,'booking_capture_'||p_job_id,p_job_id,null);
  end if;
  payment_status:=case when p_payment_method='WALLET' then 'CAPTURED' when p_payment_method='PAYNOW' then 'INITIATING' when p_payment_method='DIRECT_OFFLINE' then 'PENDING' else 'AUTHORIZED' end;
  payment_reference:=case when p_payment_method='PAYNOW' then p_job_id::text||'-'||substr(replace(gen_random_uuid()::text,'-',''),1,12) else null end;
  payment_provider:=case when p_payment_method='PAYNOW' then 'PAYNOW' when p_payment_method='DIRECT_OFFLINE' then 'OFFLINE' else p_payment_method end;
  commission_policy:=case when p_payment_method='DIRECT_OFFLINE' then 2 else null end;
  insert into public.payments(id,jobId,customerId,cleanerId,provider,reference,amount,status,idempotencyKey,createdAt,data)
    values(p_job_id::text||'_booking',p_job_id,p_actor_id,b.cleanerId,payment_provider,payment_reference,amount,payment_status,p_idempotency_key,now(),
      jsonb_build_object('method',p_payment_method,'originalSource',p_payment_method,'suppliesFee',0,'paymentUnavailable',p_payment_method='DIRECT_OFFLINE','detailProcessing',p_payment_method<>'DIRECT_OFFLINE'))
    on conflict(id) do update set cleanerId=excluded.cleanerId,amount=excluded.amount,status=excluded.status,idempotencyKey=excluded.idempotencyKey,reference=excluded.reference,data=excluded.data;
  update public.bids set status=case when id=p_bid_id then 'ACCEPTED' else 'REJECTED' end,updatedAt=now() where jobId=p_job_id and status in ('PENDING','COUNTERED');
  update public.jobs set status='ASSIGNED',cleanerId=b.cleanerId,cleanerName=b.cleanerName,cleanerPhoto=b.cleanerPhoto,cleanerRating=b.cleanerRating,
    cleanerPhone=cleaner.phone,customerPhone=customer.phone,price=amount,paymentMethod=p_payment_method,paymentStatus=payment_status,
    paidAt=case when p_payment_method='DIRECT_OFFLINE' then null else paidAt end,directCommissionPolicyVersion=commission_policy,
    updatedAt=now(),data=data||jsonb_build_object('acceptedAt',now(),'paymentUnavailable',p_payment_method='DIRECT_OFFLINE',
      'directCommissionPolicyVersion',commission_policy,'directCommissionRate',case when p_payment_method='DIRECT_OFFLINE' then 0.10 else null end) where id=p_job_id returning * into j;
  delete from public.openJobs where jobId=p_job_id;
  insert into public.jobEvents(jobId,actorId,actorRole,type,previousState,newState,idempotencyKey,data)
    values(p_job_id,p_actor_id,'CUSTOMER','BID_ACCEPTED','CONFIRMED','ASSIGNED',p_idempotency_key,jsonb_build_object('bidId',p_bid_id,'paymentMethod',p_payment_method,'amount',amount,'commissionReserve',0));
  return jsonb_build_object('success',true,'state','ASSIGNED','replayed',false,'paymentMethod',p_payment_method,
    'payment',jsonb_build_object('status',payment_status,'amount',amount,'reference',payment_reference),
    'cleanerId',b.cleanerId,'cleanerName',b.cleanerName,'commissionReserved',0);
end; $$;
revoke all on function public.accept_bid(uuid,uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.accept_bid(uuid,uuid,uuid,text,text) to service_role;

create or replace function public.admin_accept_cleaner_kyc_exception(
  p_actor_id uuid,p_cleaner_id uuid,p_reason text,p_idempotency_key text
) returns jsonb language plpgsql security definer set search_path=public as $$
declare u public.users; fee public.walletTransactions; pay public.payments; payment_credit public.walletTransactions;
  prior public.adminAuditEvents; now_at timestamptz:=now(); fee_already_paid boolean:=false; fee_reference text;
begin
  if coalesce(length(trim(p_reason)),0)<4 or coalesce(length(trim(p_reason)),0)>500 then raise exception 'A meaningful reason is required'; end if;
  if coalesce(length(trim(p_idempotency_key)),0)<16 then raise exception 'A valid idempotency key is required'; end if;
  select * into u from public.users where id=p_cleaner_id for update;
  if not found or u.role<>'CLEANER' then raise exception 'Select an individual cleaner account'; end if;
  select * into prior from public.adminAuditEvents where id=p_idempotency_key;
  if found then
    if prior.action<>'accept_cleaner_kyc_exception' or prior.actorId<>p_actor_id or prior.targetId<>p_cleaner_id::text then
      raise exception 'Idempotency key is already bound to another admin action';
    end if;
    return jsonb_build_object('ok',true,'replayed',true,'auditId',prior.id);
  end if;
  if u.isSuspended or u.isBanned or u.accountDeletedAt is not null or coalesce(u.walletRestricted,false) then
    raise exception 'This cleaner has an account or payment hold';
  end if;
  if u.verificationStatus='REJECTED' then raise exception 'A failed identity check cannot be overridden'; end if;
  if exists(select 1 from public.privateKyc k where k.userId=p_cleaner_id and lower(k.status) in ('declined','rejected','failed','action required')) then
    raise exception 'A failed identity check cannot be overridden';
  end if;
  if u.cleanerKycExceptionAt is not null then raise exception 'This cleaner already has an active admin verification exception'; end if;
  if u.verificationStatus='VERIFIED' then raise exception 'This cleaner is already identity verified'; end if;

  select * into fee from public.walletTransactions where userId=p_cleaner_id
    and idempotencyKey='cleaner_kyc_fee_'||p_cleaner_id::text for update;
  if found and fee.status='COMPLETED' and fee.type='DEBIT' and fee.amount=1.00 then
    -- The one-time fee has already settled. Keep the remaining commission credit untouched.
    fee_already_paid:=true;
    select * into payment_credit from public.walletTransactions where userId=p_cleaner_id and paymentId=fee.paymentId
      and type='CREDIT' and status='COMPLETED' order by createdAt limit 1;
    if payment_credit.paymentId is not null then
      select * into pay from public.payments where id=payment_credit.paymentId and customerId=p_cleaner_id
      and provider='PAYNOW' and jobId is null and amount=2.00 and currency='USD'
      and data->>'type'='wallet_topup' and data->>'purpose'='VERIFICATION';
      if found and pay.status<>'PAID' then raise exception 'The verification payment was not settled or has been refunded'; end if;
      if found and exists(select 1 from public.paynowrefundtransactions r where r.paymentId=pay.id and r.status in ('REQUESTED','SUBMITTED','CONFIRMED','RECONCILIATION_REQUIRED')) then
        raise exception 'The verification payment has a refund or reconciliation hold';
      end if;
    end if;
    if pay.id is null then
      -- Legacy fee debits may not carry the funding payment link. Find the settled
      -- verification top-up linked to this cleaner's completed commission credit.
      select p.* into pay from public.payments p join public.walletTransactions c on c.paymentId=p.id
       where c.userId=p_cleaner_id and c.type='CREDIT' and c.status='COMPLETED'
        and p.customerId=p_cleaner_id and p.provider='PAYNOW' and p.jobId is null and p.amount=2.00
        and p.currency='USD' and p.data->>'type'='wallet_topup' and p.data->>'purpose'='VERIFICATION'
       order by c.createdAt limit 1;
      if found and pay.status<>'PAID' then raise exception 'The verification payment was not settled or has been refunded'; end if;
      if found and exists(select 1 from public.paynowrefundtransactions r where r.paymentId=pay.id and r.status in ('REQUESTED','SUBMITTED','CONFIRMED','RECONCILIATION_REQUIRED')) then
        raise exception 'The verification payment has a refund or reconciliation hold';
      end if;
    end if;
  else
    -- A missing fee entitlement can be collected only from the canonical settled
    -- $2 registration payment. The existing idempotent fee RPC debits $1 and
    -- leaves the other $1 as commission credit; no extra top-up is requested.
    select p.* into pay from public.payments p join public.walletTransactions c on c.paymentId=p.id
      where c.userId=p_cleaner_id and c.type='CREDIT' and c.status='COMPLETED' and c.amount=2.00
       and c.balanceType='COMMISSION' and p.customerId=p_cleaner_id and p.provider='PAYNOW'
       and p.jobId is null and p.amount=2.00 and p.currency='USD' and p.status='PAID'
       and p.data->>'type'='wallet_topup' and p.data->>'purpose'='VERIFICATION'
       and not exists(select 1 from public.paynowrefundtransactions r where r.paymentId=p.id and r.status in ('REQUESTED','SUBMITTED','CONFIRMED','RECONCILIATION_REQUIRED'))
       and not exists(select 1 from public.walletTransactions reversal where reversal.paymentId=p.id
         and reversal.type='DEBIT' and reversal.status='COMPLETED' and reversal.description ilike '%refund%')
      order by c.createdAt limit 1 for update of p;
    if not found then raise exception 'A settled, unreversed $2.00 cleaner registration payment is required'; end if;
    if u.cleanerVerificationFeePaidAt is not null then raise exception 'The verification fee record is inconsistent; contact support'; end if;
    perform public.charge_cleaner_verification_fee(p_cleaner_id);
    select * into fee from public.walletTransactions where userId=p_cleaner_id
      and idempotencyKey='cleaner_kyc_fee_'||p_cleaner_id::text for update;
    if not found or fee.status<>'COMPLETED' or fee.type<>'DEBIT' or fee.amount<>1.00 then
      raise exception 'The one-time verification fee has not settled';
    end if;
  end if;
  if not fee_already_paid and (pay.id is null or pay.status<>'PAID') then raise exception 'A settled, unreversed cleaner registration payment is required'; end if;
  fee_reference:=coalesce(pay.reference,fee.paymentId,fee.id);
  update public.users set cleanerKycExceptionAt=now_at,
    cleanerVerificationFeePaidAt=coalesce(cleanerVerificationFeePaidAt,now_at), updatedAt=now_at
    where id=p_cleaner_id;
  insert into public.adminAuditEvents(id,action,actorId,targetId,reason,amount,createdAt,immutable,data)
    values(p_idempotency_key,'accept_cleaner_kyc_exception',p_actor_id,p_cleaner_id::text,trim(p_reason),1.00,now_at,true,
      jsonb_build_object('paymentId',coalesce(pay.id,fee.paymentId),'paymentReference',fee_reference,'paymentAmount',coalesce(pay.amount,fee.amount),
        'priorVerificationStatus',u.verificationStatus,'newOnboardingState','ACCEPTED_BY_ADMIN_ID_OPTIONAL',
        'identityVerified',false,'feeTransactionId',fee.id));
  return jsonb_build_object('ok',true,'replayed',false,'auditId',p_idempotency_key,'paymentId',pay.id,
    'verificationStatus',u.verificationStatus,'exceptionAt',now_at);
end;
$$;
revoke all on function public.admin_accept_cleaner_kyc_exception(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.admin_accept_cleaner_kyc_exception(uuid,uuid,text,text) to service_role;

create or replace function public.admin_revoke_cleaner_kyc_exception(
  p_actor_id uuid,p_cleaner_id uuid,p_reason text,p_idempotency_key text
) returns jsonb language plpgsql security definer set search_path=public as $$
declare u public.users; prior public.adminAuditEvents; accepted public.adminAuditEvents; now_at timestamptz:=now();
begin
  if coalesce(length(trim(p_reason)),0)<4 or coalesce(length(trim(p_reason)),0)>500 then raise exception 'A meaningful reason is required'; end if;
  if coalesce(length(trim(p_idempotency_key)),0)<16 then raise exception 'A valid idempotency key is required'; end if;
  select * into u from public.users where id=p_cleaner_id for update;
  if not found or u.role<>'CLEANER' then raise exception 'Select an individual cleaner account'; end if;
  select * into prior from public.adminAuditEvents where id=p_idempotency_key;
  if found then
    if prior.action<>'revoke_cleaner_kyc_exception' or prior.actorId<>p_actor_id or prior.targetId<>p_cleaner_id::text then
      raise exception 'Idempotency key is already bound to another admin action';
    end if;
    return jsonb_build_object('ok',true,'replayed',true,'auditId',prior.id);
  end if;
  if u.verificationStatus='VERIFIED' then raise exception 'Genuine identity verification must remain recorded'; end if;
  if u.cleanerKycExceptionAt is null then raise exception 'This cleaner has no active onboarding exception'; end if;
  select * into accepted from public.adminAuditEvents where action='accept_cleaner_kyc_exception' and targetId=p_cleaner_id::text order by createdAt desc limit 1;
  update public.users set cleanerKycExceptionAt=null,updatedAt=now_at where id=p_cleaner_id;
  insert into public.adminAuditEvents(id,action,actorId,targetId,reason,createdAt,immutable,data)
    values(p_idempotency_key,'revoke_cleaner_kyc_exception',p_actor_id,p_cleaner_id::text,trim(p_reason),now_at,true,
      jsonb_build_object('paymentId',accepted.data->>'paymentId','paymentReference',accepted.data->>'paymentReference',
        'priorOnboardingState','ACCEPTED_BY_ADMIN_ID_OPTIONAL','newOnboardingState','ID_VERIFICATION_REQUIRED',
        'priorVerificationStatus',u.verificationStatus,'newVerificationStatus',u.verificationStatus));
  return jsonb_build_object('ok',true,'replayed',false,'auditId',p_idempotency_key);
end;
$$;
revoke all on function public.admin_revoke_cleaner_kyc_exception(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.admin_revoke_cleaner_kyc_exception(uuid,uuid,text,text) to service_role;

-- Do not let a client write the exception facts through its normal profile update.
create or replace function public.protect_user_financial_fields() returns trigger language plpgsql security definer set search_path=public
as $$
begin
  if auth.uid() is not null then
    new.email:=old.email; new.phone:=old.phone; new.balance:=old.balance; new.earningsBalance:=old.earningsBalance;
    new.commissionBalance:=old.commissionBalance; new.commissionOwed:=old.commissionOwed;
    new.verificationStatus:=old.verificationStatus; new.verificationLevel:=old.verificationLevel;
    new.isSuspended:=old.isSuspended; new.isBanned:=old.isBanned; new.role:=old.role;
    new.accountType:=old.accountType; new.organizationId:=old.organizationId;
    new.hasAgreedToTerms:=old.hasAgreedToTerms; new.cleanerAgreementAccepted:=old.cleanerAgreementAccepted;
    new.cleanerOnboardingComplete:=old.cleanerOnboardingComplete; new.jobsCompleted:=old.jobsCompleted;
    new.ratingAverage:=old.ratingAverage; new.ratingCount:=old.ratingCount; new.responseTimeAverage:=old.responseTimeAverage;
    new.walletRestricted:=old.walletRestricted; new.locationPoint:=old.locationPoint; new.locationUpdatedAt:=old.locationUpdatedAt;
    new.accountDeletedAt:=old.accountDeletedAt; new.createdAt:=old.createdAt;
    if old.role<>'CLEANER' or (old.verificationStatus<>'VERIFIED' and old.cleanerKycExceptionAt is null) or not old.cleanerAgreementAccepted then new.status:=old.status; end if;
  end if;
  if coalesce(auth.role(),'')<>'service_role' then new.cleanerKycExceptionAt:=old.cleanerKycExceptionAt; end if;
  new.updatedAt:=now(); return new;
end;
$$;
