import assert from 'node:assert/strict';
import { reconcileConfirmedWalletTopup } from './admin_paynow_topup.ts';

const payment = { reference: 'wallet-fixture', amount: '2.00' };
const paid = { reference: payment.reference, amount: 2, status: 'Paid' };

Deno.test('exact confirmed payment uses the existing credit path', async () => {
  const calls: unknown[][] = [];
  const result = await reconcileConfirmedWalletTopup(payment, paid, async (...args) => {
    calls.push(args);
    return { status: 'PAID' };
  });
  assert.deepEqual(calls, [['wallet-fixture','Paid',2]]);
  assert.deepEqual(result, {status:'PAID',applied:true});
});

Deno.test('pending or cancelled payments never apply wallet credit', async () => {
  for (const status of ['Sent','Cancelled','Refunded','Awaiting Delivery']) {
    const result = await reconcileConfirmedWalletTopup(payment, { ...paid, status }, async () => {
      assert.fail('Unpaid result must not reach wallet credit');
    });
    assert.deepEqual(result, { status:status.toUpperCase(),applied:false });
  }
});

Deno.test('a mismatched reference or amount fails before credit', async () => {
  for (const value of [{ ...paid, reference:'wallet-other' },{ ...paid, amount:2.05 }]) {
    await assert.rejects(reconcileConfirmedWalletTopup(payment, value, async () => {
      assert.fail('Wrong payment must not reach wallet credit');
    }), /different payment reference or amount/);
  }
});

Deno.test('does not report applied when reconciliation did not persist Paid', async () => {
  await assert.rejects(reconcileConfirmedWalletTopup(payment, paid, async () => ({status:'IGNORED'})), /could not apply/);
});
