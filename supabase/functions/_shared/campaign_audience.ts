export type CampaignPerson = { id:string; source:'REGISTERED'|'WAITLIST'; role:'CUSTOMER'|'CLEANER'|string; lastSeenAt?:string|null; suspended?:boolean; deleted?:boolean; preferences?:Partial<Record<'EMAIL'|'PUSH'|'IN_APP'|'SMS'|'WHATSAPP',boolean>>; email?:string|null; phone?:string|null; pushTokens?:string[] };
export type CampaignAudienceFilters = { sources?:'REGISTERED'|'WAITLIST'|'BOTH'; role?:'ALL'|'CUSTOMER'|'CLEANER'; activity?:'ALL'|'ACTIVE'|'INACTIVE'|'LAST_SEEN_MORE_THAN'; inactiveDays?:number };
const validPhone=(phone?:string|null)=>Boolean(phone&&/^\+[1-9][0-9]{7,14}$/.test(phone));
export function resolveCampaignAudience(people:CampaignPerson[],filters:CampaignAudienceFilters,channels:string[],now=Date.now()) {
  const eligible:Record<string,Set<string>>={},filtered:Record<string,number>={}; let unknownActivity=0;
  const days=Math.max(1,Math.min(3650,filters.inactiveDays??30)),cutoff=now-days*86400000;
  const audience=people.filter(person=>{
    if(filters.sources==='REGISTERED'&&person.source!=='REGISTERED'||filters.sources==='WAITLIST'&&person.source!=='WAITLIST')return false;
    if(person.source==='REGISTERED'&&!['CUSTOMER','CLEANER'].includes(person.role))return false;
    if(person.source==='WAITLIST'&&!['CUSTOMER','CLEANER'].includes(person.role.toUpperCase().replace(/S$/,'')))return false;
    if(filters.role&&filters.role!=='ALL'&&person.role!==filters.role)return false;
    if(person.source==='REGISTERED'&&(person.suspended||person.deleted))return false;
    if(person.source==='WAITLIST'&&filters.activity&&filters.activity!=='ALL')return false;
    if(person.source==='REGISTERED'&&filters.activity&&filters.activity!=='ALL'){
      const seen=person.lastSeenAt?Date.parse(person.lastSeenAt):NaN;
      if(!Number.isFinite(seen)){unknownActivity++;return false;}
      if(filters.activity==='ACTIVE'&&seen<cutoff)return false;
      if(['INACTIVE','LAST_SEEN_MORE_THAN'].includes(filters.activity)&&seen>=cutoff)return false;
    }
    return true;
  });
  for(const channel of channels){const set=eligible[channel]=new Set<string>();let candidates=0;
    for(const person of audience){
      if(person.source==='WAITLIST'&&channel!=='EMAIL')continue;
      candidates++;
      const opted=person.source==='WAITLIST'?channel==='EMAIL'&&person.preferences?.EMAIL===true:person.preferences?.[channel as keyof CampaignPerson['preferences'] ]===true;
      const destination=channel==='IN_APP'?person.id:channel==='PUSH'?person.pushTokens?.[0]:channel==='EMAIL'?person.email:person.phone;
      const available=channel==='PUSH'?Boolean(person.pushTokens?.length):channel==='IN_APP'?true:channel==='EMAIL'?Boolean(person.email?.trim()):validPhone(person.phone);
      if(opted&&available&&destination)set.add(destination);
    }
    filtered[channel]=Math.max(0,candidates-set.size);
  }
  return {eligible:Object.fromEntries(Object.entries(eligible).map(([key,value])=>[key,value.size])),filtered,unknownActivity};
}
