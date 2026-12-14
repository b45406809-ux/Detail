import type { UserProfile } from '../types';

/** Registration needs $1 for verification and $1 in prepaid commission credit. */
export function needsCleanerVerificationTopUp(profile: UserProfile | null | undefined): boolean {
  if (!profile) return true;
  if (profile.cleanerVerificationFeePaidAt || profile.verificationStatus === 'VERIFIED') return false;
  return Number(profile.commissionBalance ?? 0) < 2.00;
}

export type CleanerVerificationAction = 'none' | 'start' | 'continue' | 'check_status' | 'contact_support';

/** Shared registration-screen presentation for the distinct Didit and admin-exception states. */
export function cleanerVerificationPresentation(
  profile: Pick<UserProfile, 'verificationStatus' | 'cleanerKycExceptionAt'> | null | undefined,
  providerState: string | null | undefined,
): { title: string; detail: string; button: string | null; action: CleanerVerificationAction; identityVerified: boolean; exceptionActive: boolean } {
  const status = profile?.verificationStatus ?? 'NOT_STARTED';
  const state = providerState ?? null;
  const identityVerified = status === 'VERIFIED';
  const hold = status === 'REJECTED' || ['ACTION_REQUIRED', 'EXPIRED', 'UNAVAILABLE'].includes(state ?? '');
  const underReview = state === 'UNDER_REVIEW';
  const exceptionActive = !!profile?.cleanerKycExceptionAt && !identityVerified && !hold;

  if (identityVerified) return { title: 'Identity verified', detail: 'Identity verified by Didit.', button: null, action: 'none', identityVerified, exceptionActive: false };
  if (hold) return { title: 'Verification needs attention', detail: 'You cannot accept jobs until the identity hold is resolved. Contact support to correct details or appeal.', button: 'Contact support', action: 'contact_support', identityVerified, exceptionActive: false };
  if (underReview) return { title: 'Under review', detail: 'Your submitted identity check is being reviewed. You can refresh its status. The onboarding exception remains separate from this Didit status.', button: 'Check status', action: 'check_status', identityVerified, exceptionActive };
  if (exceptionActive && !state) return { title: 'Accepted by admin · ID verification optional', detail: 'Your cleaner onboarding exception is active. You may complete the existing paid identity check at any time; no second fee is charged.', button: 'Finish (optional)', action: 'continue', identityVerified, exceptionActive };
  if (state === 'IN_PROGRESS' || state === 'NOT_STARTED') return { title: 'Verification in progress', detail: 'Your check is not submitted yet. Continue the existing verification session to finish.', button: 'Continue verification', action: 'continue', identityVerified, exceptionActive };
  if (state === 'CHECKING') return { title: 'Checking verification', detail: 'Checking the status of your existing identity check.', button: 'Checking…', action: 'check_status', identityVerified, exceptionActive };
  if (status === 'PENDING') return { title: 'Verification pending', detail: 'Your verification status is not available yet. Check the existing session or contact support if it cannot be resumed.', button: 'Continue verification', action: 'continue', identityVerified, exceptionActive };
  return { title: 'Identity verification', detail: 'Cleaner registration requires $2.00: $1.00 for the identity check and $1.00 remaining as minimum commission credit, covering up to $10 of bookings.', button: 'Start', action: 'start', identityVerified, exceptionActive };
}
