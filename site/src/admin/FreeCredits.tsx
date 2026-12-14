import {useEffect,useRef,useState} from 'react';
import {adminCall} from './api';

type Campaign = { id:string; name:string; audience:string; timing:string; amount:number; max_claims:number; granted:number; starts_at:string; ends_at:string; ended_at:string|null };
const dollars = (n:number) => new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(n);
const audiences = {new:'New cleaners',registered:'Already registered cleaners',specific:'Specific users',all:'All eligible cleaners'};

export function FreeCredits() {
  const [campaigns,setCampaigns]=useState<Campaign[]>([]);
  const [name,setName]=useState('');
  const [audience,setAudience]=useState<keyof typeof audiences>('new');
  const [timing,setTiming]=useState('before');
  const [amount,setAmount]=useState('2.00');
  const [days,setDays]=useState('30');
  const [cap,setCap]=useState('100');
  const [targets,setTargets]=useState('');
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');
  const [loaded,setLoaded]=useState(false);
  const attempt=useRef<{input:string;id:string}|null>(null);
  const load=async()=>{
    const r=await adminCall<{campaigns:Campaign[]}>('adminListCleanerCreditCampaigns');
    setCampaigns(r.campaigns);
    setLoaded(true);
  };
  useEffect(()=>{void load().catch(e=>setError(e instanceof Error?e.message:'Could not load campaigns.'));},[]);
  const submit=async(e:React.FormEvent)=>{
    e.preventDefault();
    if(busy)return;
    const payload={name,audience,timing,amount:Number(amount),days:Number(days),maxClaims:Number(cap),
      targets:audience==='specific'?[...new Set(targets.split(/[\s,]+/).filter(Boolean))]:[]};
    const key=JSON.stringify(payload);
    const previous=attempt.current;
    const id=previous?.input===key?previous.id:crypto.randomUUID();
    if(!window.confirm(`Start this campaign now? It can grant at most ${payload.maxClaims} credits totalling ${dollars(payload.amount*payload.maxClaims)}. Existing eligible cleaners may receive credit immediately.`))return;
    attempt.current={id,input:key};
    setBusy(true);setError('');setNotice('');
    try{
      const r=await adminCall<{granted:number}>('adminCreateCleanerCreditCampaign',{...payload,id});
      setNotice(`Campaign started. ${r.granted} one-time credits issued immediately.`);
      setName('');attempt.current=null;
      await load();
    }catch(e){setError(e instanceof Error?e.message:'Could not confirm campaign. Retry without changing the form to avoid a duplicate.');}
    finally{setBusy(false);}
  };
  const end=async(c:Campaign)=>{
    if(busy||!window.confirm(`Stop new grants for "${c.name}"? Credits already issued will remain.`))return;
    setBusy(true);setError('');setNotice('');
    try{await adminCall('adminEndCleanerCreditCampaign',{id:c.id});setNotice('Future grants stopped. Issued credit is unchanged.');await load();}
    catch(e){setError(e instanceof Error?e.message:'Could not end the campaign.');}
    finally{setBusy(false);}
  };
  return <section aria-labelledby="free-credits-heading">
    <h1 id="free-credits-heading">Free Credits</h1>
    <p>Give one-time, non-withdrawable cleaner commission credit. Campaign duration limits when new credits are issued, not when issued credit expires.</p>
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    <form className="panel" onSubmit={submit}>
      <h2>New credit campaign</h2>
      <fieldset disabled={busy||!loaded}>
        <label>Campaign name <input required maxLength={100} value={name} onChange={e=>setName(e.target.value)}/></label>
        <label>Audience <select value={audience} onChange={e=>{
          const next=e.target.value as keyof typeof audiences;
          setAudience(next);if(next==='registered')setTiming('after');
        }}>{Object.entries(audiences).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
        <label>When to grant <select value={timing} onChange={e=>setTiming(e.target.value)}>
          <option value="before" disabled={audience==='registered'}>Before registration (offset the $2)</option>
          <option value="after">After registration (normal $2 payment first for new cleaners)</option>
        </select></label>
        {audience==='specific'&&<label>Detail user IDs (comma or line separated) <textarea required value={targets} onChange={e=>setTargets(e.target.value)}/></label>}
        <label>Credit per cleaner (USD) <input required type="number" min="0.01" max="1000" step="0.01" value={amount} onChange={e=>setAmount(e.target.value)}/></label>
        <label>Campaign duration (days) <input required type="number" min="1" max="365" step="1" value={days} onChange={e=>setDays(e.target.value)}/></label>
        <label>Maximum one-time credits <input required type="number" min="1" max="5000" step="1" value={cap} onChange={e=>setCap(e.target.value)}/></label>
        <p>Maximum campaign credit: <strong>{dollars(Number(amount)*Number(cap))}</strong>.</p>
        <button type="submit">Start campaign</button>
      </fieldset>
    </form>
    <section className="panel" aria-label="Credit campaign history">
      <h2>Campaigns</h2>
      {!campaigns.length&&<p>{loaded?'No campaigns yet.':'Loading campaigns…'}</p>}
      {campaigns.map(c=>{
        const closed=!!c.ended_at||new Date(c.ends_at).getTime()<=Date.now();
        const status=closed?(c.ended_at?'Ended':'Expired'):c.granted>=c.max_claims?'Grant limit reached':'Active';
        return <article key={c.id}>
          <h3>{c.name}</h3><p>{status} · {audiences[c.audience as keyof typeof audiences]} · {c.timing==='before'?'Before':'After'} registration</p>
          <p>{c.granted} of {c.max_claims} grants at {dollars(c.amount)} each. Ends {new Date(c.ends_at).toLocaleString()}.</p>
          {!closed&&<button type="button" disabled={busy} onClick={()=>void end(c)}>Stop new grants</button>}
        </article>;
      })}
    </section>
  </section>;
}
