/** Version of the "what your organization can see" text. Bump it when that text changes. */
export const ORG_SHARING_CONSENT_VERSION = 1;

export const AVAILABILITY_LABEL: Record<string, string> = {
  AVAILABLE: 'Online',
  BUSY: 'On a job',
  OFFLINE: 'Offline',
};

export const JOB_STATUS_LABEL: Record<string, string> = {
  ASSIGNED: 'Booked',
  EN_ROUTE: 'On the way',
  IN_PROGRESS: 'Cleaning',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

export const ORG_EMPTY_TEAM = 'No cleaners yet. Invite your first cleaner from the Organization screen.';
export const ORG_FOOTER_NOTE = "Customers pay cleaners directly. Amounts are from completed jobs in Detail. Detail's commission is 10% of each completed job.";

export function money(value: unknown): string {
  return value === null || value === undefined ? '—' : `$${Number(value).toFixed(2)}`;
}
