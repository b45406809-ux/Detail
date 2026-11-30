import React, { useState } from 'react';
import { mutateAdmin } from './api';

/** Plain-English names for support case types. */
export const CASE_TYPE_LABELS: Record<string, string> = {
  COMPLETION_DISPUTE: 'Job completion dispute',
  LATE_DIRECT_CANCELLATION: 'Late cancellation',
  USER_CONTENT_REPORT: 'Reported chat message',
  SAFETY: 'Safety report',
  PAYMENT: 'Payment issue',
  GENERAL: 'General support',
};
export const caseTypeLabel = (type?: string) => CASE_TYPE_LABELS[String(type ?? '').toUpperCase()] ?? String(type ?? 'General support').replaceAll('_', ' ').toLowerCase().replace(/^./, c => c.toUpperCase());

type Choice = { value: string; title: string; detail: string };
const DECISIONS: Record<string, { field: 'settlementDecision' | 'cancellationDecision'; question: string; choices: Choice[] }> = {
  COMPLETION_DISPUTE: {
    field: 'settlementDecision',
    question: 'What should happen to the cleaner’s earnings?',
    choices: [
      { value: 'RELEASE_EARNINGS', title: 'The job was done: release earnings', detail: 'The booking counts as completed. The cleaner is paid and Detail’s commission is taken.' },
      { value: 'HOLD_FOR_REFUND', title: 'Hold earnings for a refund', detail: 'Nothing is released. Use this when the customer should get money back.' },
    ],
  },
  LATE_DIRECT_CANCELLATION: {
    field: 'cancellationDecision',
    question: 'What should happen to the booking?',
    choices: [
      { value: 'HONOR_CANCELLATION', title: 'Accept the cancellation', detail: 'The booking is cancelled for both people.' },
      { value: 'KEEP_BOOKING_OPEN', title: 'Keep the booking open', detail: 'The booking continues as planned.' },
    ],
  },
};

const QUICK_REASONS: Record<string, string[]> = {
  COMPLETION_DISPUTE: ['Photos show the job was completed', 'Customer confirmed the job was done', 'Cleaner did not complete the job', 'Customer and cleaner agreed a partial refund'],
  LATE_DIRECT_CANCELLATION: ['Valid emergency, cancellation accepted', 'Both people agreed to cancel', 'Cancellation too late, booking kept'],
  USER_CONTENT_REPORT: ['Message reviewed, no rule broken', 'Message broke the rules, user warned', 'Account suspended for abuse'],
  GENERAL: ['Question answered', 'Issue fixed', 'Duplicate of another case', 'No reply from the reporter'],
};

/** Resolve a support case with clear choices instead of typed codes. */
export function SupportResolveForm({ supportCase, onDone, onCancel }: { supportCase: any; onDone: () => void; onCancel: () => void }) {
  const type = String(supportCase?.data?.type ?? 'GENERAL').toUpperCase();
  const decision = DECISIONS[type];
  const [choice, setChoice] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reasonOk = reason.trim().length >= 4;
  const ready = reasonOk && (!decision || !!choice);
  const submit = async () => {
    if (!ready) return;
    setBusy(true); setError('');
    try {
      await mutateAdmin('resolve_case', {
        module: 'support', targetId: supportCase.id, reason: reason.trim(), resolution: reason.trim(),
        idempotencyKey: crypto.randomUUID(), ...(decision ? { [decision.field]: choice } : {}),
      });
      onDone();
    } catch (e: any) {
      setError(e?.message || 'The case could not be resolved. Try again.');
    } finally { setBusy(false); }
  };
  return <div className="resolve-form">
    <h3>Resolve this case</h3>
    {decision && <fieldset>
      <legend>{decision.question}</legend>
      {decision.choices.map(c => <label key={c.value} className={`resolve-choice ${choice === c.value ? 'selected' : ''}`}>
        <input type="radio" name="resolve-decision" value={c.value} checked={choice === c.value} onChange={() => setChoice(c.value)} />
        <span><b>{c.title}</b><small>{c.detail}</small></span>
      </label>)}
    </fieldset>}
    <label className="resolve-reason">
      <span>Reason <small>(kept in the audit log; both people are told their case was reviewed)</small></span>
      <div className="quick-reasons">{(QUICK_REASONS[type] ?? QUICK_REASONS.GENERAL).map(q => <button type="button" key={q} onClick={() => setReason(q)} className={reason === q ? 'active' : ''}>{q}</button>)}</div>
      <textarea value={reason} onChange={e => setReason(e.target.value)} placeholder="What did you decide, and why? e.g. Photos show all rooms were cleaned." maxLength={2000} />
      {!reasonOk && reason.length > 0 && <small className="inline-error">Write at least 4 characters.</small>}
    </label>
    {error && <p className="inline-error">{error}</p>}
    <div className="resolve-actions">
      <button type="button" onClick={onCancel} disabled={busy}>Cancel</button>
      <button type="button" className="primary" onClick={submit} disabled={!ready || busy}>{busy ? 'Resolving…' : 'Resolve case'}</button>
    </div>
    {decision && !choice && <p className="muted">Choose an outcome above to continue.</p>}
  </div>;
}
