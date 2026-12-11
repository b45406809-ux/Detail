create table public.provider_billing (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (length(trim(provider)) between 1 and 100),
  key_label text not null check (length(key_label) <= 100),
  paid_on date,
  paid boolean not null default false,
  due_on date not null,
  amount numeric(12,2) not null check (amount >= 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  recipients text[] not null check (cardinality(recipients) between 1 and 10),
  archived boolean not null default false
);
create table public.provider_billing_reminders (
  billing_id uuid references public.provider_billing(id) on delete cascade,
  due_on date not null,
  recipient text not null,
  sent_at timestamptz,
  attempts integer not null default 0,
  next_attempt timestamptz not null default now(),
  last_error text,
  primary key (billing_id,due_on,recipient)
);
alter table public.provider_billing enable row level security;
alter table public.provider_billing_reminders enable row level security;
revoke all on public.provider_billing, public.provider_billing_reminders from public, anon, authenticated;
grant select, insert, update on public.provider_billing, public.provider_billing_reminders to service_role;

create function public.claim_provider_billing_reminders()
returns table(billing_id uuid, due_on date, recipient text, provider text, amount numeric, currency text)
language sql set search_path = public as $$
  with eligible as (
    select b.id, b.due_on, r.email
    from provider_billing b cross join lateral unnest(b.recipients) r(email)
    where not b.archived and not b.paid
      and b.due_on between (now() at time zone 'Africa/Harare')::date
        and (now() at time zone 'Africa/Harare')::date + 3
      and not exists (
        select 1 from provider_billing_reminders h
        where h.billing_id=b.id and h.due_on=b.due_on and h.recipient=r.email
          and (h.sent_at is not null or h.next_attempt>now())
      )
    order by b.due_on,b.id,r.email limit 30
  ), claimed as (
    insert into provider_billing_reminders as h(billing_id,due_on,recipient,attempts,next_attempt)
    select id,eligible.due_on,email,1,now()+interval '15 minutes' from eligible
    on conflict on constraint provider_billing_reminders_pkey do update
      set attempts=h.attempts+1,next_attempt=now()+interval '15 minutes'
      where h.sent_at is null and h.next_attempt<=now()
    returning h.billing_id,h.due_on,h.recipient
  )
  select c.billing_id,c.due_on,c.recipient,b.provider,b.amount,b.currency
  from claimed c join provider_billing b on b.id=c.billing_id;
$$;
revoke all on function public.claim_provider_billing_reminders() from public, anon, authenticated;
grant execute on function public.claim_provider_billing_reminders() to service_role;
