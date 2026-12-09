type RosterQuery = {
  or(filters: string): unknown;
  eq(column: string, value: string | boolean): unknown;
  is(column: string, value: boolean | null): unknown;
  neq(column: string, value: string): unknown;
};

/** Admin roster only. Enrollment persists when an account switches to Customer mode. */
export function scopeAdminCleanerRoster(query: RosterQuery, view: string): void {
  query.is('accountdeletedat', null);
  if (view === 'APPLICANTS') {
    query.eq('cleaneronboardingcomplete', true);
    query.is('cleaneragreementaccepted', false);
    query.neq('role', 'CLEANER');
  } else if (view === 'AVAILABLE_NOW') {
    query.eq('role', 'CLEANER');
    query.eq('status', 'AVAILABLE');
    query.eq('verificationstatus', 'VERIFIED');
    query.eq('issuspended', false);
    query.eq('isbanned', false);
  } else {
    // Preserve visibility of legacy cleaner-role accounts without the enrollment flag.
    query.or('cleaneragreementaccepted.is.true,role.eq.CLEANER');
  }
}
