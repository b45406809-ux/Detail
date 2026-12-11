begin;
select plan(6);

insert into public.provider_billing(id, provider, key_label, due_on, amount, currency, recipients, paid, archived)
select id::uuid, provider, 'test label', (now() at time zone 'Africa/Harare')::date + offset_days,
  10, 'USD', array['finance@detail.invalid'], paid, archived
from (values
  ('0f452b11-9818-4a80-93f1-bde31b88d910','three days',3,false,false),
  ('0f452b11-9818-4a80-93f1-bde31b88d911','late entry',1,false,false),
  ('0f452b11-9818-4a80-93f1-bde31b88d912','four days',4,false,false),
  ('0f452b11-9818-4a80-93f1-bde31b88d913','paid early',2,true,false),
  ('0f452b11-9818-4a80-93f1-bde31b88d914','archived',3,false,true),
  ('0f452b11-9818-4a80-93f1-bde31b88d915','overdue',-1,false,false)
) fixtures(id,provider,offset_days,paid,archived);

select results_eq(
  $$select provider from public.claim_provider_billing_reminders() order by provider$$,
  $$values ('late entry'::text),('three days'::text)$$,
  'only unpaid, unarchived bills in the reminder window are claimed'
);
select is((select count(*) from public.claim_provider_billing_reminders()), 0::bigint, 'a second worker cannot claim leased reminders');

update public.provider_billing_reminders set next_attempt=now()-interval '1 minute';
update public.provider_billing_reminders set sent_at=now() where billing_id='0f452b11-9818-4a80-93f1-bde31b88d910';
select results_eq(
  $$select provider from public.claim_provider_billing_reminders()$$,
  $$values ('late entry'::text)$$,
  'failed sends retry while sent reminders remain deduplicated'
);
select is((select attempts from public.provider_billing_reminders where billing_id='0f452b11-9818-4a80-93f1-bde31b88d911'),2,'retry increments attempts');
select ok(not has_table_privilege('authenticated','public.provider_billing','select'),'billing metadata is not available to normal users');
select ok(not has_function_privilege('authenticated','public.claim_provider_billing_reminders()','execute'),'normal users cannot claim reminders');

select * from finish();
rollback;
