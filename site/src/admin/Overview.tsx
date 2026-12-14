import React, { useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { adminCall, getOverview } from './api';
import type { OverviewData } from './types';
import { AudiencePanel } from './Audience';

const money = (value: number, currency: string) => new Intl.NumberFormat('en-ZW', { style: 'currency', currency }).format(value / 100);

function DatabaseUsage() {
  const [usage, setUsage] = useState<{asOf:string; databaseBytes:number; chatTableBytes:number; fileStorageBytes:number; fileCount:number; activeUsers30d:number; messages30d:number; providerActivity?:Record<string,any>; providerMeters?:Record<string,any>; source?:string}>();
  const [error, setError] = useState('');
  const load = async (force=false) => {
    const key='detail:usage-snapshot:v1';
    if(!force){try{const cached=JSON.parse(sessionStorage.getItem(key)||'null');if(cached&&Date.now()-Date.parse(cached.asOf)<24*60*60*1000){setUsage(cached);return;}}catch{}}
    try{const fresh=await adminCall<any>('adminUsage');setUsage(fresh);sessionStorage.setItem(key,JSON.stringify(fresh));setError('');}
    catch{setError('Usage could not be read. Check Supabase Usage and Reports.');}
  };
  useEffect(() => { void load(); }, []);
  const r2=usage?.providerMeters?.cloudflareR2;
  const smsPop=usage?.providerMeters?.smspop;
  const posthog=usage?.providerMeters?.posthog;
  const resend=usage?.providerMeters?.resend;
  const mapbox=usage?.providerMeters?.mapbox;
  const activity=usage?.providerActivity;
  const rows=usage?[{name:'Database',value:usage.databaseBytes,limit:500_000_000,unit:'MB',divisor:1_000_000},{name:'Supabase file storage',value:usage.fileStorageBytes,limit:1_073_741_824,unit:'MB',divisor:1_000_000},{name:'Monthly active users (sign-in estimate)',value:usage.activeUsers30d,limit:50_000,unit:'users',divisor:1},{name:'Chat messages (30d; database rows)',value:usage.messages30d,limit:null,unit:'messages',divisor:1},...(r2?.status==='measured'?[{name:'Cloudflare R2 storage (account-wide)',value:r2.storageBytes,limit:r2.freeStorageBytes,unit:'GB',divisor:1_000_000_000}]:[]),...(mapbox?.status==='measured'?[{name:'Mapbox map monthly active users',value:Number(mapbox.mapUsers)||0,limit:Number(mapbox.quotas?.mapUsers)||25_000,unit:'users',divisor:1},{name:'Mapbox autocomplete requests',value:Number(mapbox.geocodingRequests)||0,limit:Number(mapbox.quotas?.geocodingRequests)||100_000,unit:'requests',divisor:1},{name:'Mapbox Directions requests',value:Number(mapbox.directionsRequests)||0,limit:Number(mapbox.quotas?.directionsRequests)||100_000,unit:'requests',divisor:1}]:[])] : [];
  const alerts=rows.filter(row=>row.limit&&Math.floor(row.value/row.limit*10)>=1);
  return <article className="panel"><div className="panel-title"><h2>Usage monitoring</h2><button onClick={()=>void load(true)}>Refresh usage</button></div>
    {alerts.map(row=><p className="alert-count" role="alert" key={row.name}><AlertTriangle size={14}/>{row.name} has reached {(Math.floor(row.value/row.limit!*10)*10)}% of its configured monitoring reference.</p>)}
    {error?<p className="inline-error">{error}</p>:!usage?<p className="muted">Loading usage…</p>:<><div className="rows">{rows.map(row=><div className="row" key={row.name}><b>{row.name}</b><span>{(row.value/row.divisor).toLocaleString(undefined,{maximumFractionDigits:1})} {row.unit}{row.limit?` / ${(row.limit/row.divisor).toLocaleString()} (${(row.value/row.limit*100).toFixed(1)}%)`:' · usage reported without a fixed monitoring limit'}</span></div>)}</div><p className="muted">Chat table and indexes: {(usage.chatTableBytes/1_000_000).toFixed(1)} MB. Active users are estimated from sign-in timestamps. {usage.source === 'daily snapshot' ? 'Daily snapshot' : 'Live fallback'}: {new Date(usage.asOf).toLocaleString()}.</p></>}
    <h3>Provider meters</h3><div className="rows">
      {usage?.providerMeters?.supabaseApiRequests?.status==='measured' ? <div className="row"><b>Supabase API requests · last 24h</b><span>{Object.entries(usage.providerMeters.supabaseApiRequests.counts??{}).map(([name,value])=>`${name}: ${Number(value).toLocaleString()}`).join(' · ')} · telemetry only, not a billing meter</span></div> : <div className="row"><b>Supabase API requests</b><span>{usage?.providerMeters?.supabaseApiRequests?.note ?? 'Not measured yet; daily Management API telemetry is not connected.'}</span></div>}
      {usage?.providerMeters?.twilio?.status==='measured' ? <div className="row"><b>Twilio SMS · previous month</b><span>{(usage.providerMeters.twilio.records??[]).map((record:any)=>`${record.category}: ${record.count.toLocaleString()} ${record.countUnit ?? 'units'} · $${record.price.toFixed(2)}`).join(' · ') || 'No SMS usage records reported'}</span></div> : <div className="row"><b>Twilio SMS</b><span>{usage?.providerMeters?.twilio?.note ?? 'Not measured yet; daily provider snapshot has not run.'}</span></div>}
      {usage?.providerMeters?.twilioVoice?.status==='measured' ? <div className="row"><b>Twilio Voice · previous month</b><span>{(usage.providerMeters.twilioVoice.records??[]).map((record:any)=>`${record.category}: ${record.count.toLocaleString()} ${record.countUnit ?? 'calls'} · ${record.usage.toLocaleString()} ${record.usageUnit ?? 'units'} · $${record.price.toFixed(2)}`).join(' · ') || 'No voice/call usage records reported'}{usage.providerMeters.twilioVoice.note ? ` · ${usage.providerMeters.twilioVoice.note}` : ''}</span></div> : <div className="row"><b>Twilio Voice</b><span>{usage?.providerMeters?.twilioVoice?.note ?? 'Not measured yet; daily provider snapshot has not run.'}</span></div>}
      {smsPop?.status==='measured' ? <div className="row"><b>SMSPoP · last 30 days</b><span>{smsPop.campaigns.toLocaleString()} campaigns · {smsPop.sent.toLocaleString()} accepted recipients · {smsPop.delivered.toLocaleString()} delivered · {smsPop.undelivered.toLocaleString()} undelivered · {smsPop.failed.toLocaleString()} failed. {smsPop.truncated ? 'History capped at 1,500 campaigns.' : ''} Report counts are not SMS credit totals.</span></div> : <div className="row"><b>SMSPoP</b><span>{smsPop?.note ?? 'Not measured yet; set SMSPOP_API_KEY or SMSPOP_API_TOKEN as a protected reporting secret.'}</span></div>}
      {mapbox?.status==='measured' ? <div className="row"><b>Mapbox · current month (app-side meter)</b><span>{Number(mapbox.mapUsers).toLocaleString()} map users · {Number(mapbox.geocodingRequests).toLocaleString()} autocomplete requests · {Number(mapbox.directionsRequests).toLocaleString()} directions requests. At published rates: ${Number(mapbox.grossCostUsd).toFixed(2)} gross with no free allowances; about ${Number(mapbox.estimatedOverageUsd).toFixed(2)} after the published monthly free allowances. Estimate only, not a Mapbox invoice.</span></div> : <div className="row"><b>Mapbox</b><span>{mapbox?.note ?? 'Not measured yet; daily snapshot has not run.'}</span></div>}
      {r2?.status==='measured' ? <div className="row"><b>Cloudflare R2</b><span>{(r2.storageBytes/1_000_000_000).toLocaleString(undefined,{maximumFractionDigits:2})} GB stored across the account · {Number(r2.objectCount).toLocaleString()} published objects · 10 GB storage reference; request operations are not exposed by this endpoint.</span></div> : <div className="row"><b>Cloudflare R2</b><span>{r2?.note ?? 'R2 usage is not connected to the account usage API.'}</span></div>}
      {posthog?.status==='measured' ? <div className="row"><b>PostHog · last 30 days</b><span>{Number(posthog.eventCount).toLocaleString()} events. Usage telemetry only; confirm billable events and plan quota in PostHog billing.</span></div> : <div className="row"><b>PostHog</b><span>{posthog?.note ?? 'Not measured; configure a protected POSTHOG_PERSONAL_API_KEY with query:read access and POSTHOG_PROJECT_ID.'}</span></div>}
      {resend?.status==='measured' ? <div className="row"><b>Resend · last 30 days</b><span>{Number(resend.emails).toLocaleString()} email log records. {resend.truncated ? 'History capped at 2,000 emails. ' : ''}Telemetry only; confirm billed recipients and plan quota in Resend billing.</span></div> : <div className="row"><b>Resend</b><span>{resend?.note ?? 'Not measured yet; set a protected RESEND_API_KEY with read access.'}</span></div>}
      <div className="row"><b>Didit · last 30 days</b><span>{activity ? `${Number(activity.diditSessionRecords30d).toLocaleString()} KYC session records updated. A user’s retried session can replace the previous row; this is a lower-bound estimate, not Didit billing.` : 'App-side KYC activity is unavailable.'} No identity checks are triggered by monitoring.</span></div>
      <div className="row"><b>Paynow · last 30 days</b><span>{activity ? `${Number(activity.paynowTransactions30d).toLocaleString()} payment records · $${Number(activity.paynowAmount30d).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})} recorded transaction amount. This is app telemetry, not Paynow fees or invoice data.` : 'App-side payment activity is unavailable.'}</span></div>
      <div className="row"><b>Turnstile · last 30 days</b><span>{activity ? `${Number(activity.turnstileVerifiedWaitlistSubmissions30d).toLocaleString()} successful waitlist submissions after Turnstile verification. Failed challenges are not retained in the app database.` : 'Verified waitlist-submission count is unavailable.'}</span></div>
      <div className="row"><b>Firebase / Expo push · last 30 days</b><span>{activity ? `${Number(activity.expoPush30d?.attempts).toLocaleString()} push attempts · ${Number(activity.expoPush30d?.accepted).toLocaleString()} accepted by Expo · ${Number(activity.expoPush30d?.delivered).toLocaleString()} marked delivered · ${Number(activity.expoPush30d?.failed).toLocaleString()} failed. App telemetry; not Firebase billing.` : 'App-side push activity is unavailable.'} No push messages are generated by monitoring.</span></div>
      <div className="row"><b>Google sign-in · last 30 days</b><span>{activity ? `${Number(activity.googleActiveAccounts30d).toLocaleString()} active accounts linked to Google. Account count, not sign-in events.` : 'Google-linked active-account count is unavailable.'}</span></div>
      <div className="row"><b>Apple sign-in · last 30 days</b><span>{activity ? `${Number(activity.appleActiveAccounts30d).toLocaleString()} active accounts linked to Apple. Account count, not sign-in events.` : 'Apple-linked active-account count is unavailable.'}</span></div>
    </div><p className="muted">App-side activity helps spot trends but does not replace provider invoices or quota reporting. Usage is read when you open or manually refresh this page. Provider reports refresh twice daily.</p>
    <nav className="provider-dashboard-links" aria-label="Provider dashboards">
      <a href="https://supabase.com/dashboard" target="_blank" rel="noreferrer">Supabase ↗</a>
      <a href="https://console.mapbox.com/account/" target="_blank" rel="noreferrer">Mapbox usage ↗</a>
      <a href="https://console.twilio.com/us1/monitor/usage" target="_blank" rel="noreferrer">Twilio usage ↗</a>
      <a href="https://resend.com/overview" target="_blank" rel="noreferrer">Resend ↗</a>
      <a href="https://us.posthog.com/settings/project" target="_blank" rel="noreferrer">PostHog ↗</a>
      <a href="https://dash.cloudflare.com/" target="_blank" rel="noreferrer">Cloudflare ↗</a>
      <a href="https://business.didit.me/" target="_blank" rel="noreferrer">Didit ↗</a>
      <a href="https://www.paynow.co.zw/" target="_blank" rel="noreferrer">Paynow ↗</a>
    </nav>
  </article>;
}

export function Overview({ navigate, canViewUsage }: { navigate: (route: string, id?: string) => void; canViewUsage: boolean }) {
  const [period, setPeriod] = useState<'7d' | '30d' | '12m'>('30d');
  const [retryKey, setRetryKey] = useState(0);
  const [data, setData] = useState<OverviewData>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => { setLoading(true); setError(''); getOverview(period).then(setData).catch(e => setError(e.message)).finally(() => setLoading(false)); }, [period, retryKey]);
  if (loading) return <div className="admin-state">Loading timestamped operational metrics…</div>;
  if (error || !data) return <div className="admin-state error">Metrics unavailable: {error}<button onClick={() => setRetryKey(key => key + 1)}>Retry</button></div>;
  const max = Math.max(...data.revenue.map(p => p.amount), 1);
  const orderedMetrics = [...data.metrics].sort((a, b) => Number(b.label === 'Platform revenue') - Number(a.label === 'Platform revenue'));
  return <section>
    <header className="module-header"><div><h1>Overview</h1><p>Operational day: <b>{data.timezone}</b> · Currency: <b>{data.currency}</b> · Updated {new Date(data.asOf).toLocaleString()}</p></div><button className="overview-refresh" type="button" onClick={() => setRetryKey(key => key + 1)} aria-label="Refresh overview metrics"><RefreshCw size={16}/> Refresh</button></header>
    <div className="metric-grid overview-metrics">{orderedMetrics.map(metric => <article className={`metric ${metric.label === 'Platform revenue' ? 'metric-lead' : ''}`} key={metric.label}><span>{metric.label}</span>{metric.error ? <strong className="error">Unavailable</strong> : <strong>{metric.format === 'money' ? money(metric.value, data.currency) : metric.value.toLocaleString()}</strong>}</article>)}</div>
    <AudiencePanel/>
    {canViewUsage && <DatabaseUsage/>}
    <article className="panel"><div className="panel-title"><div><h2>Platform revenue</h2><p className="muted">{period === '12m' ? 'Last 12 months' : `Last ${period.replace('d',' days')}`} · ${data.currency}</p></div><div aria-label="Revenue period">{(['7d','30d','12m'] as const).map(p => <button type="button" className={period === p ? 'active' : ''} aria-pressed={period === p} onClick={() => setPeriod(p)} key={p}>{p}</button>)}</div></div><div className="chart" role="img" aria-label={`Revenue for ${period}`}>{data.revenue.map(point => <div className="bar-slot" key={point.label} title={`${point.label}: ${money(point.amount, data.currency)}`}><strong className="bar-value">{money(point.amount, data.currency)}</strong><div className="bar" style={{height: `${Math.max(3, point.amount / max * 100)}%`}}/><small>{point.label}</small></div>)}</div></article>
    <article className="panel"><div className="panel-title"><h2>Jobs needing attention</h2><span className="alert-count"><AlertTriangle size={14}/>{data.attention.length}</span></div>{data.attention.length === 0 ? <p className="muted">No active operational alerts.</p> : <div className="rows">{data.attention.map(a => <button className="row" key={a.id} onClick={() => navigate(a.caseId ? 'support' : 'bookings', a.caseId || a.bookingId)}><b>{a.rule}</b><span>{a.ageMinutes}m · Open →</span></button>)}</div>}</article>
  </section>;
}
