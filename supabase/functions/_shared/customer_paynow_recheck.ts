// Local cancellation/expiry stops automatic polling, but does not cancel an
// EcoCash prompt at Paynow. Only a deliberate check may revisit that attempt.
export function walletTopupPollMode(rawStatus: string, visibleStatus: string, explicit: boolean) {
  if (['PAID', 'FAILED', 'CANCELLED', 'REFUNDED'].includes(rawStatus)) return 'none';
  if (explicit && ['PENDING', 'INITIATING'].includes(rawStatus)) return 'confirm-paid';
  if (['PAID', 'FAILED', 'CANCELLED', 'APP_CANCELLED', 'EXPIRED', 'REFUNDED'].includes(visibleStatus)) return 'none';
  return explicit ? 'none' : 'refresh';
}
