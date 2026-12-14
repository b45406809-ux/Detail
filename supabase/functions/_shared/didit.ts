export type DiditVerificationState = 'VERIFIED' | 'NOT_STARTED' | 'IN_PROGRESS' | 'UNDER_REVIEW' | 'ACTION_REQUIRED' | 'EXPIRED' | 'UNAVAILABLE';

const normalizeStatus = (value: unknown) => typeof value === 'string'
  ? value.trim().toLowerCase().replaceAll('_', ' ').replaceAll('-', ' ')
  : '';

export function diditVerificationState(value: unknown): DiditVerificationState | null {
  const status = normalizeStatus(value);
  if (['approved', 'verified', 'complete', 'completed'].includes(status)) return 'VERIFIED';
  if (['not started', 'created'].includes(status)) return 'NOT_STARTED';
  if (['in progress', 'not finished', 'resubmitted'].includes(status)) return 'IN_PROGRESS';
  if (['pending', 'in review', 'review', 'reviewing', 'processing'].includes(status)) return 'UNDER_REVIEW';
  if (['declined', 'rejected', 'failed'].includes(status)) return 'ACTION_REQUIRED';
  if (['expired', 'abandoned', 'cancelled', 'canceled'].includes(status)) return 'EXPIRED';
  return null;
}

export function isDiditVerificationResumable(value: unknown): boolean {
  const state = diditVerificationState(value);
  return state === 'NOT_STARTED' || state === 'IN_PROGRESS';
}

export function isDiditVerificationPending(value: unknown): boolean {
  const state = diditVerificationState(value);
  return state === 'NOT_STARTED' || state === 'IN_PROGRESS' || state === 'UNDER_REVIEW';
}
