import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanerVerificationPresentation, needsCleanerVerificationTopUp } from '../utils/cleanerVerification.ts';

const paidException = {
  verificationStatus: 'NOT_STARTED',
  cleanerKycExceptionAt: '2026-12-14T00:00:00.000Z',
  cleanerVerificationFeePaidAt: '2026-12-14T00:00:00.000Z',
  commissionBalance: 1,
};

test('the cleaner registration entry shows optional paid verification without a verified badge or top-up', () => {
  const ui = cleanerVerificationPresentation(paidException, null);
  assert.equal(ui.title, 'Accepted by admin · ID verification optional');
  assert.equal(ui.button, 'Finish (optional)');
  assert.equal(ui.action, 'continue');
  assert.equal(ui.identityVerified, false);
  assert.equal(needsCleanerVerificationTopUp(paidException), false);
});

test('a provider-resumable session continues from the same registration action', () => {
  for (const state of ['NOT_STARTED', 'IN_PROGRESS']) {
    const ui = cleanerVerificationPresentation(paidException, state);
    assert.equal(ui.action, 'continue');
    assert.equal(ui.identityVerified, false);
  }
});

test('submitted checks refresh status while an unavailable or failed check goes to support', () => {
  const review = cleanerVerificationPresentation(paidException, 'UNDER_REVIEW');
  assert.equal(review.button, 'Check status');
  assert.equal(review.action, 'check_status');
  for (const state of ['ACTION_REQUIRED', 'EXPIRED', 'UNAVAILABLE']) {
    const ui = cleanerVerificationPresentation(paidException, state);
    assert.equal(ui.action, 'contact_support');
    assert.equal(ui.exceptionActive, false);
  }
  assert.equal(cleanerVerificationPresentation({ ...paidException, verificationStatus: 'REJECTED' }, null).action, 'contact_support');
});

test('only genuine provider verification renders the identity-verified state', () => {
  const ui = cleanerVerificationPresentation({ ...paidException, verificationStatus: 'VERIFIED' }, null);
  assert.equal(ui.title, 'Identity verified');
  assert.equal(ui.identityVerified, true);
  assert.equal(ui.exceptionActive, false);
  assert.equal(ui.button, null);
});

test('ordinary cleaner onboarding still starts the required verification and fee flow', () => {
  const profile = { verificationStatus: 'NOT_STARTED', commissionBalance: 0 };
  const ui = cleanerVerificationPresentation(profile, null);
  assert.equal(ui.action, 'start');
  assert.equal(ui.button, 'Start');
  assert.equal(needsCleanerVerificationTopUp(profile), true);
});
