import { strictEqual as assertEquals } from 'node:assert/strict';
import { walletTopupPollMode } from './customer_paynow_recheck.ts';

Deno.test('manual check can recover unconfirmed payments after local cancel or expiry', () => {
  for (const status of ['APP_CANCELLED', 'EXPIRED']) {
    assertEquals(walletTopupPollMode('PENDING', status, false), 'none');
    assertEquals(walletTopupPollMode('PENDING', status, true), 'confirm-paid');
  }
});

Deno.test('manual check never reopens provider-terminal payments', () => {
  for (const status of ['PAID', 'FAILED', 'CANCELLED', 'REFUNDED']) {
    assertEquals(walletTopupPollMode(status, status, false), 'none');
    assertEquals(walletTopupPollMode(status, status, true), 'none');
  }
});

Deno.test('existing background refresh remains available for open attempts', () => {
  assertEquals(walletTopupPollMode('PENDING', 'PENDING', false), 'refresh');
  assertEquals(walletTopupPollMode('INITIATING', 'INITIATING', true), 'confirm-paid');
});
