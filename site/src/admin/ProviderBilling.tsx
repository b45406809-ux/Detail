import { useEffect, useState, type FormEvent } from 'react';
import { adminCall } from './api';

type Bill = {
  id?: string; provider: string; key_label: string; paid_on: string | null;
  due_on: string; amount: number; currency: string; recipients: string[]; archived: boolean; paid: boolean;
};
type Reminder = { billing_id: string; due_on: string; recipient: string; sent_at: string | null; last_error: string | null };
type Snapshot = { captured_date: string; provider_meters: Record<string, Record<string, unknown>> };
type BillingData = { records: Bill[]; reminders: Reminder[]; usage: Snapshot[] };
const blank: Bill = { provider: '', key_label: '', paid_on: null, due_on: '', amount: 0, currency: 'USD', recipients: [], archived: false, paid: false };

export function ProviderBilling() {
  const [data, setData] = useState<BillingData>();
  const [edit, setEdit] = useState<Bill>(blank);
  const [recipients, setRecipients] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = () => adminCall<BillingData>('adminProviderBilling').then(setData);
  useEffect(() => { void load().catch(error => setError(error.message)); }, []);
  const select = (bill: Bill) => { setEdit(bill); setRecipients(bill.recipients.join(', ')); };
  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await adminCall('adminSaveProviderBilling', { ...edit, recipients: recipients.split(',').map(email => email.trim()).filter(Boolean) });
      await load();
      select(blank);
    } catch (error) {
      setError((error as Error).message);
    } finally { setBusy(false); }
  }
  const dateParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const today = ['year', 'month', 'day'].map(part => dateParts.find(value => value.type === part)?.value).join('-');
  const upcoming = (data?.records ?? []).filter(bill => !bill.archived && bill.due_on >= today && !bill.paid);
  const currencies = [...new Set(upcoming.map(bill => bill.currency))];
  const meters = [
    { key: 'resend', field: 'emails', label: 'Resend email records' },
    { key: 'mapbox', field: 'geocodingRequests', label: 'Mapbox geocoding requests' },
    { key: 'posthog', field: 'eventCount', label: 'PostHog events' },
    { key: 'cloudflareR2', field: 'storageBytes', label: 'Cloudflare R2 storage bytes' },
  ];
  return <section>
    <h1>API billing</h1>
    {error && <p role="alert" className="inline-error">{error}</p>}
    <article className="panel">
      <h2>{edit.id ? 'Edit provider' : 'Add provider'}</h2>
      <form className="fields" onSubmit={save}>
        <label>Provider<input required maxLength={100} value={edit.provider} onChange={e => setEdit({ ...edit, provider: e.target.value })}/></label>
        <label>Key label<input maxLength={100} value={edit.key_label} onChange={e => setEdit({ ...edit, key_label: e.target.value })}/></label>
        <label>Last paid<input type="date" value={edit.paid_on ?? ''} onChange={e => setEdit({ ...edit, paid_on: e.target.value || null })}/></label>
        <label>Next due<input type="date" required value={edit.due_on} onChange={e => setEdit({ ...edit, due_on: e.target.value, paid: false })}/></label>
        <label>Amount<input type="number" required min="0" step=".01" value={edit.amount} onChange={e => setEdit({ ...edit, amount: Number(e.target.value) })}/></label>
        <label>Currency<input required pattern="[A-Za-z]{3}" value={edit.currency} onChange={e => setEdit({ ...edit, currency: e.target.value })}/></label>
        <label>Reminder emails, separated by commas<input required value={recipients} onChange={e => setRecipients(e.target.value)}/></label>
        <label><input type="checkbox" checked={edit.paid} onChange={e => setEdit({ ...edit, paid: e.target.checked })}/> This bill is paid</label>
        {edit.id && <label><input type="checkbox" checked={edit.archived} onChange={e => setEdit({ ...edit, archived: e.target.checked })}/> Archive provider</label>}
        <div><button disabled={busy}>Save provider</button> {edit.id && <button type="button" onClick={() => select(blank)}>Cancel</button>}</div>
      </form>
    </article>
    <article className="panel"><h2>Providers</h2>
      {!data ? <p>Loading providers…</p> : data.records.length === 0 ? <p>No providers added.</p> : data.records.map(bill => <div className="row" key={bill.id}>
        <div><b>{bill.provider}</b> {bill.key_label} · {bill.currency} {bill.amount} · Due {bill.due_on}{bill.archived ? ' · Archived' : bill.paid ? ' · Paid' : ''}
          {data.reminders.filter(item => item.billing_id === bill.id && item.due_on === bill.due_on).map(item =>
            <p key={item.recipient}>{item.recipient} · {item.sent_at ? 'Reminder sent' : item.last_error || 'Reminder pending'}</p>)}
        </div><button onClick={() => select(bill)}>Edit</button>
      </div>)}
    </article>
    <article className="panel"><h2>Upcoming payments</h2>
      {currencies.length === 0 && <p>No upcoming unpaid payments.</p>}
      {currencies.map(currency => {
        const bills = upcoming.filter(bill => bill.currency === currency);
        const max = Math.max(1, ...bills.map(bill => bill.amount));
        return <div key={currency}><h3>{currency}</h3>{bills.map(bill => <div className="row" key={bill.id}>
          <span>{bill.provider} · {bill.due_on}</span><meter aria-label={bill.provider} value={bill.amount} max={max}/><b>{bill.amount}</b>
        </div>)}</div>;
      })}
    </article>
    <article className="panel"><h2>Provider usage over the last 30 days</h2>
      {meters.map(({ key, field, label }) => {
        const points = [...(data?.usage ?? [])].reverse().flatMap(snapshot => {
          const meter = snapshot.provider_meters?.[key], value = meter?.[field];
          return meter?.status === 'measured' && typeof value === 'number' ? [{ day: snapshot.captured_date, value }] : [];
        });
        const max = Math.max(1, ...points.map(point => point.value));
        return <div key={key}><h3>{label}</h3>{points.length === 0 ? <p>Usage unavailable.</p> :
          <div className="provider-usage-chart" aria-label={label}>{points.map(point =>
            <meter key={point.day} title={`${point.day} · ${point.value}`} aria-label={point.day} value={point.value} max={max}/>)}</div>}</div>;
      })}
    </article>
  </section>;
}
