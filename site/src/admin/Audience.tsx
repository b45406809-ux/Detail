import React, { useEffect, useState } from 'react';
import { adminCall } from './api';

type Point = { day: string; active: number; ios: number; android: number; signups: number };
type Audience = {
  asOf: string;
  totalUsers: number; customers: number; cleaners: number;
  signupsToday: number; signups7d: number;
  activeToday: number; active7d: number; active30d: number;
  activeTodayByPlatform: Record<string, number>;
  usersByPlatform30d: Record<string, number>;
  series: Point[];
  downloads: { day: string; store: string; downloads: number }[];
  downloadsTotal: Record<string, number>;
  trackingSince: string | null;
};

const PLATFORMS = [
  { key: 'ios', label: 'iPhone', color: '#9c87ff' },
  { key: 'android', label: 'Android', color: '#34d399' },
  { key: 'web', label: 'Web', color: '#6b6b80' },
];
const n = (value: unknown) => Number(value ?? 0).toLocaleString();
const shortDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

function PlatformBar({ counts, title }: { counts: Record<string, number>; title: string }) {
  const total = PLATFORMS.reduce((sum, p) => sum + Number(counts[p.key] ?? 0), 0);
  return <div className="platform-split">
    <div className="platform-split-head"><b>{title}</b><span>{n(total)} users</span></div>
    <div className="platform-bar" role="img" aria-label={PLATFORMS.map(p => `${p.label} ${counts[p.key] ?? 0}`).join(', ')}>
      {total === 0 ? <div className="platform-bar-empty" /> : PLATFORMS.map(p => Number(counts[p.key] ?? 0) > 0 &&
        <div key={p.key} style={{ width: `${(Number(counts[p.key]) / total) * 100}%`, background: p.color }} />)}
    </div>
    <div className="platform-legend">{PLATFORMS.map(p => <span key={p.key}><i style={{ background: p.color }} />{p.label} {n(counts[p.key])}{total ? ` · ${Math.round(Number(counts[p.key] ?? 0) / total * 100)}%` : ''}</span>)}</div>
  </div>;
}

/** Daily active users, signups, totals and iPhone/Android split for the admin overview. */
export function AudiencePanel() {
  const [data, setData] = useState<Audience>();
  const [error, setError] = useState('');
  const load = () => { setError(''); adminCall<Audience>('adminAudienceStats').then(setData).catch(e => setError(e.message)); };
  useEffect(load, []);
  if (error) return <article className="panel"><div className="panel-title"><h2>Users and activity</h2><button onClick={load}>Retry</button></div><p className="inline-error">{error}</p></article>;
  if (!data) return <article className="panel"><h2>Users and activity</h2><p className="muted">Loading…</p></article>;
  const max = Math.max(1, ...data.series.map(p => Math.max(p.active, p.signups)));
  const tiles = [
    { label: 'Active today', value: data.activeToday, hint: 'Opened the app today' },
    { label: 'Signed up today', value: data.signupsToday, hint: `${n(data.signups7d)} in the last 7 days` },
    { label: 'Total users', value: data.totalUsers, hint: `${n(data.customers)} customers · ${n(data.cleaners)} cleaners` },
    { label: 'Active last 7 days', value: data.active7d, hint: `${n(data.active30d)} in the last 30 days` },
  ];
  const iosDownloads = data.downloadsTotal?.app_store, playDownloads = data.downloadsTotal?.google_play;
  return <article className="panel audience-panel">
    <div className="panel-title"><h2>Users and activity</h2><button onClick={load}>Refresh</button></div>
    <div className="metric-grid">{tiles.map(tile => <article className="metric" key={tile.label}><span>{tile.label}</span><strong>{n(tile.value)}</strong><small className="muted">{tile.hint}</small></article>)}</div>
    <div className="platform-grid">
      <PlatformBar title="Active today by phone" counts={data.activeTodayByPlatform} />
      <PlatformBar title="Active users by phone · last 30 days" counts={data.usersByPlatform30d} />
    </div>
    <h3>Daily active users and signups · last 14 days</h3>
    <div className="chart audience-chart" role="img" aria-label="Daily active users and signups for the last 14 days">
      {data.series.map(point => <div className="bar-slot" key={point.day} title={`${shortDay(point.day)}: ${point.active} active (${point.ios} iPhone, ${point.android} Android) · ${point.signups} signups`}>
        <div className="bar-pair">
          <div className="bar" style={{ height: `${Math.max(2, point.active / max * 100)}%` }} />
          <div className="bar bar-secondary" style={{ height: `${Math.max(2, point.signups / max * 100)}%` }} />
        </div>
        <small>{shortDay(point.day)}</small>
      </div>)}
    </div>
    <div className="platform-legend"><span><i style={{ background: '#9c87ff' }} />Active users</span><span><i style={{ background: '#f59e0b' }} />Signups</span></div>
    <h3>Store downloads</h3>
    {iosDownloads || playDownloads
      ? <div className="rows"><div className="row"><b>App Store (iPhone)</b><span>{n(iosDownloads)} downloads</span></div><div className="row"><b>Google Play (Android)</b><span>{n(playDownloads)} downloads</span></div></div>
      : <p className="muted">Download counts are not connected yet. Until then, see App Store Connect → Analytics and Play Console → Statistics.</p>}
    <p className="muted">Excludes test and App Review accounts. Activity counts users who opened the app (any signed-in action){data.trackingSince ? `, recorded since ${shortDay(data.trackingSince)}` : ''}. Phone type comes from the app itself. Days run on Harare time.</p>
  </article>;
}
