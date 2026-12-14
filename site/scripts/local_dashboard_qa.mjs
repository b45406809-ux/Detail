import { chromium } from 'playwright';

const baseUrl = process.env.LOCAL_DASHBOARD_URL || 'http://localhost:4173';
const supabaseUrl = process.env.SUPABASE_TEST_URL?.replace(/\/+$/, '');
const anonKey = process.env.SUPABASE_TEST_ANON_KEY;
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const elevatedEmail = process.env.QA_ADMIN_ELEVATED_EMAIL;
const elevatedPassword = process.env.QA_ADMIN_ELEVATED_PASSWORD;
const restrictedEmail = process.env.QA_ADMIN_BOOKINGS_ONLY_EMAIL;
const restrictedPassword = process.env.QA_ADMIN_BOOKINGS_ONLY_PASSWORD;
const runId = (process.env.QA_RUN_ID || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 48);
if (!supabaseUrl || !anonKey || !serviceKey || !elevatedEmail || !elevatedPassword || !restrictedEmail || !restrictedPassword || !runId) {
  throw new Error('Local dashboard QA requires the isolated Supabase fixture pool.');
}
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(supabaseUrl)) {
  throw new Error('Synthetic dashboard QA is restricted to a local Supabase fixture pool.');
}

async function rest(table, query) {
  const response = await fetch(`${supabaseUrl}/rest/v1/${table}?${query}`, {
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` },
  });
  if (!response.ok) throw new Error(`Local dashboard persistence check failed (HTTP ${response.status}).`);
  return response.json();
}

async function restWrite(table, method, body, query = '') {
  const response = await fetch(`${supabaseUrl}/rest/v1/${table}${query ? `?${query}` : ''}`, {
    method,
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json', prefer: 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Local synthetic fixture write failed (HTTP ${response.status}).`);
  return response.json().catch(() => []);
}

async function rpc(name, body) {
  const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Local synthetic settlement RPC failed (HTTP ${response.status}).`);
  return response.json();
}

async function runCleanerKycExceptionSmoke(page) {
  const idTag = crypto.randomUUID().replaceAll('-', '').slice(0, 18);
  const email = `kyc-exception-${runId}-${idTag}@example.invalid`;
  let cleanerId;
  let auditId;
  try {
    const createResponse = await fetch(`${supabaseUrl}/auth/v1/admin/users`, {
      method: 'POST',
      headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: `Detail-QA-${idTag}-9x!`, email_confirm: true, user_metadata: { displayName: 'Synthetic Cleaner QA' } }),
    });
    if (!createResponse.ok) throw new Error(`Synthetic cleaner account creation failed (HTTP ${createResponse.status}).`);
    cleanerId = (await createResponse.json()).id;
    if (!cleanerId) throw new Error('Synthetic cleaner account did not return an ID.');
    await restWrite('users', 'PATCH', {
      role: 'CLEANER', verificationstatus: 'NOT_STARTED', cleaneronboardingcomplete: false,
      cleaneragreementaccepted: false, balance: 0, commissionbalance: 0,
      photourl: `detail-media/profile-photos/${cleanerId}/avatar.jpg`, cleanerselfieat: new Date().toISOString(),
    }, `id=eq.${cleanerId}`);
    const paymentId = `qa_kyc_${idTag}`;
    await restWrite('payments', 'POST', {
      id: paymentId, customerid: cleanerId, provider: 'PAYNOW', reference: `qa-kyc-ref-${idTag}`,
      amount: 2, currency: 'USD', status: 'PENDING', data: { type: 'wallet_topup', purpose: 'VERIFICATION', channel: 'ECOCASH' },
    });
    const settlement = await rpc('apply_paynow_status', { p_reference: `qa-kyc-ref-${idTag}`, p_status: 'Paid', p_amount: 2 });
    if (settlement?.status !== 'PAID') throw new Error('Synthetic Paynow settlement did not credit the registration payment.');

    await page.goto(`${baseUrl}/admin/cleaners/${cleanerId}`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: 'Synthetic Cleaner QA', exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    await page.getByRole('button', { name: 'Didit KYC', exact: true }).click();
    const dialogs = [];
    page.on('dialog', async dialog => {
      dialogs.push(dialog.type());
      await (dialog.type() === 'prompt' ? dialog.accept('Synthetic QA: paid cleaner exception behavior.') : dialog.accept());
    });
    await page.getByRole('button', { name: 'Skip KYC', exact: true }).click();
    await page.getByText('Accepted by admin · ID verification optional', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    page.removeAllListeners('dialog');
    if (dialogs.join(',') !== 'prompt,confirm') throw new Error('Skip KYC did not require a reason and a confirmation.');

    const profiles = await rest('users', new URLSearchParams({ select: 'verificationstatus,cleanerkycexceptionat,balance,commissionbalance,cleanerverificationfeepaidat', id: `eq.${cleanerId}` }).toString());
    const feeRows = await rest('wallettransactions', new URLSearchParams({ select: 'id,type,amount,status,idempotencykey', userid: `eq.${cleanerId}`, idempotencykey: `eq.cleaner_kyc_fee_${cleanerId}` }).toString());
    const audits = await rest('adminauditevents', new URLSearchParams({ select: 'id,actorid,targetid,reason,createdat,data', action: 'eq.accept_cleaner_kyc_exception', targetid: `eq.${cleanerId}` }).toString());
    if (profiles[0]?.verificationstatus !== 'NOT_STARTED' || !profiles[0]?.cleanerkycexceptionat || Number(profiles[0]?.balance) !== 1 || Number(profiles[0]?.commissionbalance) !== 1) {
      throw new Error('Synthetic dashboard action changed KYC status or failed to preserve the remaining commission credit.');
    }
    if (feeRows.length !== 1 || feeRows[0].type !== 'DEBIT' || Number(feeRows[0].amount) !== 1 || feeRows[0].status !== 'COMPLETED') {
      throw new Error('Synthetic dashboard action did not settle exactly one verification fee.');
    }
    if (audits.length !== 1 || !audits[0].actorid || audits[0].targetid !== cleanerId || !audits[0].reason || audits[0].data?.paymentReference !== `qa-kyc-ref-${idTag}` || audits[0].data?.identityVerified !== false) {
      throw new Error('Synthetic dashboard exception audit is incomplete or does not distinguish identity verification.');
    }
    auditId = audits[0].id;
    console.log('PASS synthetic cleaner KYC exception dashboard: reason/confirmation, settled fee, distinct Didit state and audit');
    return cleanerId;
  } finally {
    if (auditId) await restWrite('adminauditevents', 'DELETE', {}, `id=eq.${auditId}`).catch(() => undefined);
    else if (cleanerId) {
      const remaining = await rest('adminauditevents', new URLSearchParams({ select: 'id', action: 'eq.accept_cleaner_kyc_exception', targetid: `eq.${cleanerId}` }).toString()).catch(() => []);
      for (const row of remaining) await restWrite('adminauditevents', 'DELETE', {}, `id=eq.${row.id}`).catch(() => undefined);
    }
    if (cleanerId) await fetch(`${supabaseUrl}/auth/v1/admin/users/${cleanerId}`, { method: 'DELETE', headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}` } }).catch(() => undefined);
  }
}

async function signIn(page, email, password) {
  await page.goto(`${baseUrl}/admin`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Admin sign in', exact: true }).waitFor({ state: 'visible' });
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  try {
    await page.getByRole('heading', { name: 'Overview', exact: true }).waitFor({ state: 'visible', timeout: 20000 });
  } catch {
    const message = await page.locator('main').innerText().catch(() => 'No dashboard content rendered.');
    const redacted = message.replace(/\S+@\S+/g, '[email]').replace(/\b\d{6,}\b/g, '[redacted number]').slice(0, 500);
    throw new Error(`Admin sign-in did not reach Overview. Visible page: ${redacted}. API failures: ${apiFailures.join(' | ') || 'none captured'}`);
  }
}

const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const runtimeErrors = [];
const apiFailures = [];
let campaignPreviewRequest;
let campaignSendAttempted = false;
page.on('pageerror', error => runtimeErrors.push(error.message));
await page.route('**/functions/v1/marketplace-api', async route => {
  const request = route.request();
  let body;
  try { body = JSON.parse(request.postData() || '{}'); } catch { return route.continue(); }
  if (body.name === 'adminPreviewOmnichannelCampaign') {
    campaignPreviewRequest = body.data;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ counts: { IN_APP: 2 }, eligible: { IN_APP: 2 }, filtered: { IN_APP: 3 }, activityAvailable: true, unknownActivityCount: 1, suspendedCount: 1, asOf: '2026-12-14T00:00:00.000Z' }) });
  }
  if (body.name === 'adminSendOmnichannelCampaign') {
    campaignSendAttempted = true;
    return route.abort();
  }
  return route.continue();
});
page.on('response', async response => {
  if (!response.url().includes('/functions/v1/marketplace-api') || response.status() < 400) return;
  const body = (await response.text().catch(() => '')).replace(/\S+@\S+/g, '[email]').replace(/\b\d{6,}\b/g, '[redacted number]').slice(0, 300);
  apiFailures.push(`HTTP ${response.status()} ${body}`);
});

try {
  await signIn(page, elevatedEmail, elevatedPassword);
  console.log('PASS local admin sign-in and Overview');

  const routes = [
    ['Overview', 'Overview'], ['Bookings', 'Bookings'], ['Customers', 'Customers'],
    ['Cleaners', 'Cleaners / Staff'], ['Payments / Refunds', 'Payments / Refunds'],
    ['Products', 'After-sales Products'], ['Analytics', 'Analytics'], ['Support Cases', 'Support Cases'],
    ['Waitlist', 'Waitlist'], ['Campaigns', 'Campaigns'], ['Blog & GEO', 'Blog & GEO'],
    ['Admins & Security', 'Admins & Security'], ['Settings', 'Settings'],
  ];
  for (const [label, heading] of routes) {
    await page.locator('aside nav button').filter({ hasText: label }).click();
    await page.getByRole('heading', { name: heading, exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    if (label === 'Bookings') {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: heading, exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    }
    const errors = await page.locator('.inline-error, .admin-state.error').count();
    if (errors) throw new Error(`The local ${label} module showed an API error.`);
    if (label === 'Campaigns') {
      await page.getByLabel('Sources').selectOption('REGISTERED');
      await page.getByRole('button', { name: 'Preview eligible audience', exact: true }).click();
      await page.getByText(/IN_APP: 2 eligible · 3 filtered/).waitFor({ state: 'visible', timeout: 10000 });
      if (campaignPreviewRequest?.filters?.sources !== 'REGISTERED' || campaignPreviewRequest?.channels?.join(',') !== 'IN_APP') {
        throw new Error('Registered-user campaign preview did not request the selected in-app audience.');
      }
      if (campaignSendAttempted) throw new Error('Campaign QA attempted to dispatch a campaign.');
      console.log('PASS registered-user in-app campaign preview (synthetic count; no dispatch)');
    }
    console.log(`PASS local dashboard module ${label}`);
  }

  await page.getByRole('button',{name:'Free Credits',exact:true}).click();
  await page.getByRole('heading',{name:'Free Credits',exact:true}).waitFor();
  const campaignName = `Free credit QA ${runId}`;
  await page.getByLabel('Campaign name').fill(campaignName);
  await page.getByLabel('Maximum one-time credits').fill('1');
  page.once('dialog',dialog=>dialog.accept());
  await page.getByRole('button',{name:'Start campaign',exact:true}).click();
  const campaign = page.getByRole('article').filter({hasText:campaignName});
  await campaign.getByText(/0 of 1 grants/).waitFor({timeout:15000});
  page.once('dialog',dialog=>dialog.accept());
  await campaign.getByRole('button',{name:'Stop new grants'}).click();
  await campaign.getByText(/^Ended/).waitFor({timeout:15000});
  console.log('PASS synthetic Free Credits campaign creation, zero immediate grants, and stopping future grants');

  const syntheticCleanerId = await runCleanerKycExceptionSmoke(page);

  await page.locator('aside nav button').filter({ hasText: 'Admins & Security' }).click();
  const inviteEmail = `detail-qa-invite-${runId}@example.invalid`;
  await page.getByLabel('Invite email').fill(inviteEmail);
  await page.getByRole('button', { name: 'Create invite link' }).click();
  await page.getByText('It expires in seven days and is restricted to the entered email.').waitFor({ state: 'visible', timeout: 10000 });
  let inviteRows = await rest('admininvites', new URLSearchParams({ select: 'id,email,status,permissions', email: `eq.${inviteEmail}` }).toString());
  if (inviteRows.length !== 1 || inviteRows[0].status !== 'PENDING') throw new Error('Invite creation did not persist a pending invitation.');
  const inviteId = inviteRows[0].id;
  const inviteRow = page.locator('tr').filter({ hasText: inviteEmail });
  page.once('dialog', dialog => dialog.accept());
  await inviteRow.getByRole('button', { name: 'Cancel invite' }).click();
  for (let attempt = 0; attempt < 12; attempt++) {
    inviteRows = await rest('admininvites', new URLSearchParams({ select: 'id,status', id: `eq.${inviteId}` }).toString());
    if (inviteRows[0]?.status === 'REVOKED') break;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (inviteRows[0]?.status !== 'REVOKED') throw new Error('Invite cancellation did not persist a revoked status.');
  const audit = await rest('adminauditevents', new URLSearchParams({ select: 'id,action,targetid', targetid: `eq.${inviteId}` }).toString());
  if (!audit.some(event => event.action === 'admin_invite_revoked')) throw new Error('Invite cancellation did not persist an audit event.');
  console.log('PASS invite creation, cancellation and persisted audit event');

  await page.locator('aside footer button').filter({ hasText: 'Sign out' }).click();
  await page.getByRole('heading', { name: 'Admin sign in', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
  await signIn(page, restrictedEmail, restrictedPassword);
  await page.goto(`${baseUrl}/admin/admins`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: 'Overview', exact: true }).waitFor({ state: 'visible', timeout: 10000 });
  if (await page.locator('aside nav button').filter({ hasText: 'Admins & Security' }).count()) {
    throw new Error('Bookings-only administrator can see the Admins & Security module.');
  }

  if (await page.getByRole('button',{name:'Free Credits',exact:true}).count()) {
    throw new Error('Bookings-only administrator can see Free Credits.');
  }

  const session = await page.evaluate(() => Object.entries(localStorage)
    .filter(([key]) => key.includes('auth-token'))
    .map(([, value]) => { try { return JSON.parse(value); } catch { return null; } })
    .find(value => value?.access_token));
  if (!session?.access_token) throw new Error('Restricted fixture administrator session was not restored in the browser.');
  const denied = await fetch(`${supabaseUrl}/functions/v1/marketplace-api`, {
    method: 'POST',
    headers: { apikey: anonKey, authorization: `Bearer ${session.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'createAdminInvite', data: { email: `detail-qa-denied-${runId}@example.invalid`, permissions: [] } }),
  });
  const deniedBody = await denied.json().catch(() => ({}));
  if (denied.status !== 403 || !String(deniedBody.error ?? '').toLowerCase().includes('permission')) {
    throw new Error('Bookings-only administrator was not rejected from the invite action.');
  }
  const exceptionDenied = await fetch(`${supabaseUrl}/functions/v1/marketplace-api`, {
    method: 'POST',
    headers: { apikey: anonKey, authorization: `Bearer ${session.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'adminMutation', data: { action: 'accept_cleaner_kyc_exception', targetId: syntheticCleanerId, reason: 'Synthetic unauthorized admin test', idempotencyKey: crypto.randomUUID() } }),
  });
  const exceptionDeniedBody = await exceptionDenied.json().catch(() => ({}));
  if (exceptionDenied.status !== 403 || !String(exceptionDeniedBody.error ?? '').toLowerCase().includes('permission')) {
    throw new Error('A bookings-only administrator was not rejected from the cleaner KYC exception action.');
  }
  console.log('PASS restricted administrator cannot apply a cleaner KYC exception');
  const unauthorizedRows = await rest('admininvites', new URLSearchParams({ select: 'id', email: `eq.detail-qa-denied-${runId}@example.invalid` }).toString());
  if (unauthorizedRows.length) throw new Error('Denied invite action left a partial backend record.');
  console.log('PASS restricted admin route and invite action denial; no partial record');

  if (runtimeErrors.length) throw new Error(`Browser runtime errors: ${runtimeErrors.slice(0, 3).join(' | ')}`);
  console.log('LOCAL_DASHBOARD_QA_PASSED');
} finally {
  await browser.close();
}
