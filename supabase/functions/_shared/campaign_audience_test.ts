import { resolveCampaignAudience, type CampaignPerson } from './campaign_audience.ts';

Deno.test('campaign audience combines registered and waitlist records without expansion', () => {
  const people:CampaignPerson[]=[
    {id:'app-no-waitlist',source:'REGISTERED',role:'CUSTOMER',preferences:{IN_APP:true}},
    {id:'waitlist-only',source:'WAITLIST',role:'CUSTOMER',email:'wait@example.test',preferences:{EMAIL:true}},
    {id:'both-records',source:'REGISTERED',role:'CLEANER',preferences:{IN_APP:true}},
    {id:'both-waitlist',source:'WAITLIST',role:'CLEANER',email:'both@example.test',preferences:{EMAIL:false}},
    {id:'admin-user',source:'REGISTERED',role:'ADMIN',preferences:{IN_APP:true}},
  ];
  const result=resolveCampaignAudience(people,{sources:'BOTH',role:'ALL',activity:'ALL'},['IN_APP','EMAIL']);
  if(result.eligible.IN_APP!==2)throw new Error(`Expected 2 registered inbox users, got ${result.eligible.IN_APP}`);
  if(result.eligible.EMAIL!==1)throw new Error(`Expected only opted-in waitlist email, got ${result.eligible.EMAIL}`);
});

Deno.test('campaign audience applies consent, device, role, activity, unknown and suspended filters', () => {
  const people:CampaignPerson[]=[
    {id:'no-token',source:'REGISTERED',role:'CLEANER',lastSeenAt:'2026-12-13T00:00:00Z',preferences:{PUSH:true,IN_APP:true}},
    {id:'suspended',source:'REGISTERED',role:'CLEANER',lastSeenAt:'2026-12-13T00:00:00Z',suspended:true,preferences:{IN_APP:true}},
    {id:'unknown',source:'REGISTERED',role:'CUSTOMER',lastSeenAt:null,preferences:{IN_APP:true}},
    {id:'old',source:'REGISTERED',role:'CUSTOMER',lastSeenAt:'2026-10-01T00:00:00Z',preferences:{IN_APP:true}},
    {id:'not-consented',source:'REGISTERED',role:'CUSTOMER',lastSeenAt:'2026-12-13T00:00:00Z',preferences:{IN_APP:false}},
  ];
  const result=resolveCampaignAudience(people,{sources:'REGISTERED',role:'CUSTOMER',activity:'INACTIVE',inactiveDays:30},['IN_APP'],Date.parse('2026-12-14T00:00:00Z'));
  if(result.eligible.IN_APP!==1||result.filtered.IN_APP!==0)throw new Error('Inactive customers were not correctly filtered to the one consented inbox recipient.');
  const active=resolveCampaignAudience(people,{sources:'REGISTERED',role:'CLEANER',activity:'ACTIVE',inactiveDays:30},['PUSH','IN_APP'],Date.parse('2026-12-14T00:00:00Z'));
  if(active.eligible.PUSH!==0||active.eligible.IN_APP!==1)throw new Error('Push token requirement or inbox eligibility is incorrect.');
});

Deno.test('empty and role-filtered campaign audiences remain empty',()=>{
  const result=resolveCampaignAudience([],{sources:'BOTH',role:'CUSTOMER',activity:'ALL'},['IN_APP','EMAIL']);
  if(Object.values(result.eligible).some(Boolean))throw new Error('An empty audience expanded.');
});
