type TrackedTopup = { reference: string; amount: number | string };
type PaynowResult = { reference?: unknown; amount?: unknown; status?: unknown };

/** A provider reply may credit only the exact tracked top-up, for its original amount. */
export async function reconcileConfirmedWalletTopup(
  payment: TrackedTopup,
  result: PaynowResult,
  apply: (reference: string, status: 'Paid', amount: number) => Promise<{ status?: string }>,
): Promise<{ status: string; applied: boolean }> {
  const amount = Number(result.amount);
  const expectedAmount = Number(payment.amount);
  if (!payment.reference || result.reference !== payment.reference ||
      !Number.isFinite(amount) || amount <= 0 || amount !== expectedAmount) {
    throw new Error('Paynow returned a different payment reference or amount. No wallet credit was applied.');
  }
  const reportedStatus = typeof result.status === 'string' ? result.status.trim().toUpperCase() : '';
  const status = reportedStatus === 'CANCELED' ? 'CANCELLED' : reportedStatus;
  if (!status || !['CREATED','SENT','PENDING','PAID','AWAITING DELIVERY','DELIVERED','CANCELLED','FAILED','DISPUTED','REFUNDED'].includes(status)) {
    throw new Error('Paynow returned an unrecognized status. No wallet credit was applied.');
  }
  if (status !== 'PAID') return { status, applied: false };
  const saved = await apply(payment.reference, 'Paid', amount);
  if (saved?.status !== 'PAID') throw new Error('Detail could not apply the confirmed payment. Review reconciliation before retrying.');
  return { status: 'PAID', applied: true };
}
