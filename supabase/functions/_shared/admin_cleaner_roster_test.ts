import assert from 'node:assert/strict';
import { createClient } from 'npm:@supabase/supabase-js@2.80.0';
import { scopeAdminCleanerRoster } from './admin_cleaner_roster.ts';

const enrollment = '(cleaneragreementaccepted.is.true,role.eq.CLEANER)';

async function requestParams(view: string) {
  let url: URL | undefined;
  const client = createClient('https://example.invalid', 'synthetic-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: async (input) => {
      url = new URL(input instanceof Request ? input.url : String(input));
      return Response.json([]);
    } },
  });
  const query = client.from('users').select('id').order('createdat', { ascending: false }).limit(26);
  scopeAdminCleanerRoster(query, view);
  query.or('email.ilike.%example%,displayname.ilike.%example%');
  query.or('createdat.lt.2026-12-01,and(createdat.eq.2026-12-01,id.lt.123)');
  const { error } = await query;
  assert.equal(error, null);
  assert.ok(url);
  return url.searchParams;
}

Deno.test('enrolled cleaners do not need to be in Cleaner mode, and roster filters compose', async () => {
  const params = await requestParams('');
  assert.equal(params.get('accountdeletedat'), 'is.null');
  assert.equal(params.get('role'), null);
  assert.equal(params.get('limit'), '26');
  assert.deepEqual(params.getAll('or'), [
    enrollment,
    '(email.ilike.%example%,displayname.ilike.%example%)',
    '(createdat.lt.2026-12-01,and(createdat.eq.2026-12-01,id.lt.123))',
  ]);
});

Deno.test('applicants have submitted onboarding but have not accepted the agreement', async () => {
  const params = await requestParams('APPLICANTS');
  assert.equal(params.get('accountdeletedat'), 'is.null');
  assert.equal(params.get('cleaneronboardingcomplete'), 'eq.true');
  assert.equal(params.get('cleaneragreementaccepted'), 'is.false');
  assert.equal(params.get('role'), 'neq.CLEANER');
  assert.ok(!params.getAll('or').includes(enrollment));
});

Deno.test('available now excludes offline, unverified, disabled, and deleted accounts', async () => {
  const params = await requestParams('AVAILABLE_NOW');
  for (const [field, value] of Object.entries({
    role: 'eq.CLEANER', status: 'eq.AVAILABLE', verificationstatus: 'eq.VERIFIED',
    issuspended: 'eq.false', isbanned: 'eq.false', accountdeletedat: 'is.null',
  })) assert.equal(params.get(field), value);
  assert.ok(!params.getAll('or').includes(enrollment));
});
