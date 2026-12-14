import { walletTopupPollMode } from '../_shared/customer_paynow_recheck.ts';
import { createClient, type SupabaseClient, type User } from 'npm:@supabase/supabase-js@2.80.0';
import { Paynow } from 'npm:paynow@2.2.2';
import { initiatePaynowMobile } from '../_shared/paynow_mobile.ts';
import { pollPaynowStatus } from '../_shared/paynow_poll.ts';
import { paynowFetch } from '../_shared/paynow_relay.ts';
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command } from 'npm:@aws-sdk/client-s3@3.840.0';
import { getSignedUrl } from 'npm:@aws-sdk/s3-request-presigner@3.840.0';
import { hasRecentSupabaseAuthentication } from '../_shared/session_auth.ts';
import { adminStepUpFailure } from '../_shared/admin_step_up.ts';
import { scopeAdminCleanerRoster } from '../_shared/admin_cleaner_roster.ts';
import { reconcileConfirmedWalletTopup } from '../_shared/admin_paynow_topup.ts';
import { trustedEdgeIp } from '../_shared/trusted_edge_ip.ts';
import { isValidScheduledBookingTime } from '../_shared/booking_schedule.ts';
import { isPaymentGateClosed } from '../_shared/payment_gate.ts';
import { cleanerLocationIsFresh } from '../_shared/cleaner_location.ts';
import { toCleanerBookingSummary } from '../_shared/cleaner_booking_summary.ts';
import { voiceCallLimitSeconds } from '../_shared/twilio_voice.ts';
import { diditVerificationState } from '../_shared/didit.ts';
import { existingVerificationResult } from '../_shared/cleaner_verification_resume.ts';

const url = Deno.env.get('SUPABASE_URL') ?? '';
const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
if (!url || !anonKey || !serviceKey) throw new Error('Supabase function environment is incomplete.');

const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
const authClient = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
function r2Client() {
  const account=Deno.env.get('CLOUDFLARE_ACCOUNT_ID')??'';
  const accessKeyId=Deno.env.get('CLOUDFLARE_R2_ACCESS_KEY_ID')??'';
  const secretAccessKey=Deno.env.get('CLOUDFLARE_R2_SECRET_ACCESS_KEY')??'';
  if(!account||!accessKeyId||!secretAccessKey)fail(503,'Private media storage is not configured.');
  return new S3Client({region:'auto',endpoint:`https://${account}.r2.cloudflarestorage.com`,credentials:{accessKeyId,secretAccessKey}});
}
const r2Bucket=()=>Deno.env.get('CLOUDFLARE_R2_BUCKET')||'detail-media';
const allowedOrigins = new Set([
  'https://detail.co.zw', 'https://www.detail.co.zw', 'https://dashboard.detail.co.zw',
  'https://blog.detail.co.zw',
  'https://detailapp.co.zw', 'https://www.detailapp.co.zw', 'https://dashboard.detailapp.co.zw',
  'https://blog.detailapp.co.zw',
  'http://localhost:5173', 'http://localhost:8081',
]);

type Json = Record<string, any>;
class ApiError extends Error { constructor(public status: number, message: string) { super(message); } }
const reply = (body: unknown, status = 200, origin: string | null = null) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': origin ?? '*', 'access-control-allow-headers': 'authorization, x-client-info, apikey, content-type', 'access-control-allow-methods': 'POST, OPTIONS', 'vary': 'Origin' },
});
function fail(status: number, message: string): never { throw new ApiError(status, message); }
function cleanerIdentityAccess(profile: Json): boolean {
  if (profile?.verificationstatus === 'VERIFIED') return true;
  return profile?.cleanerkycexceptionat != null && profile?.verificationstatus !== 'REJECTED' &&
    !profile?.issuspended && !profile?.isbanned && !profile?.accountdeletedat && !profile?.walletrestricted;
}
async function signedMediaUrl(value: unknown, expiresInSeconds = 3600): Promise<string | null> {
  if (typeof value !== 'string' || !value) return null;
  if (!value.startsWith('detail-media/')) return value;
  const path = value.slice('detail-media/'.length);
  if (!path || path.includes('..') || path.startsWith('/')) return null;
  try {
    const s3 = r2Client();
    await s3.send(new HeadObjectCommand({ Bucket: r2Bucket(), Key: path }));
    return await getSignedUrl(s3, new GetObjectCommand({ Bucket: r2Bucket(), Key: path }), { expiresIn: expiresInSeconds });
  } catch {
    const { data, error } = await admin.storage.from('detail-media').createSignedUrl(path, expiresInSeconds);
    if (error) throw error;
    return data.signedUrl;
  }
}
async function listAccountBookings(actor: string): Promise<Array<{ id: string }>> {
  const bookings: Array<{ id: string }> = [];
  let after: string | undefined;
  while (true) {
    const query = admin.from('jobs').select('id').or(`customerid.eq.${actor},cleanerid.eq.${actor}`)
      .order('id').limit(500);
    const { data, error } = await (after ? query.gt('id', after) : query);
    if (error) throw error;
    if (!data.length) return bookings;
    bookings.push(...data);
    after = data[data.length - 1].id;
  }
}

async function removeAccountMedia(prefixes: string[]) {
  const r2 = r2Client();
  const bucket = r2Bucket();
  const legacyStorage = admin.storage.from('detail-media');

  async function removeLegacyFolder(folder: string) {
    let offset = 0;
    const paths: string[] = [];
    while (true) {
      const { data, error } = await legacyStorage.list(folder, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
      if (error) throw error;
      if (!data.length) break;
      for (const item of data) {
        const path = `${folder}/${item.name}`;
        if (item.id) paths.push(path);
        else await removeLegacyFolder(path);
      }
      offset += data.length;
    }
    for (let index = 0; index < paths.length; index += 100) {
      const { error } = await legacyStorage.remove(paths.slice(index, index + 100));
      if (error) throw error;
    }
  }

  try {
    for (const prefix of prefixes) {
      // Re-list the first page after each batch so retries can start at the same prefix.
      while (true) {
        const { Contents = [] } = await r2.send(new ListObjectsV2Command({
          Bucket: bucket, Prefix: `${prefix}/`, MaxKeys: 1000,
        }));
        if (!Contents.length) break;
        const objects = Contents.map(({ Key }) => {
          if (!Key?.startsWith(`${prefix}/`)) throw new Error('Unexpected account media key.');
          return { Key };
        });
        const result = await r2.send(new DeleteObjectsCommand({
          Bucket: bucket, Delete: { Objects: objects, Quiet: true },
        }));
        if (result.Errors?.length) throw new Error('R2 did not delete all requested media.');
      }
      await removeLegacyFolder(prefix);
    }
  } finally {
    r2.destroy();
  }
}

const cleanerSelfiePath = (userId: string) => `detail-media/profile-photos/${userId}/avatar.jpg`;
const hasCleanerSelfie = (profile: Json, userId: string) => profile.photourl === cleanerSelfiePath(userId) && !!profile.cleanerselfieat;
async function cleanerBookingSummary(job: Json, includePhotos = false) {
  const summary = toCleanerBookingSummary(job);
  if (!includePhotos || typeof job.customerid !== 'string' || !Array.isArray(job.photos)) return summary;

  // Open-job photos are private. Sign them only after the caller has passed
  // the cleaner and open-booking checks in getCleanerBookingPreview.
  const prefix = `detail-media/job-photos/${job.customerid}/`;
  const paths = job.photos.slice(0, 6).filter((value: unknown): value is string =>
    typeof value === 'string' && value.startsWith(prefix) && /^[A-Za-z0-9._-]+$/.test(value.slice(prefix.length))
  );
  summary.photos = (await Promise.all(paths.map((path: string) => signedMediaUrl(path, 900).catch(() => null))))
    .filter((value): value is string => !!value);
  return summary;
}

const text = (value: unknown, max = 500) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const secret = (primary: string, alias: string) => Deno.env.get(primary) || Deno.env.get(alias) || '';
const round2 = (value: number) => Math.round(value * 100) / 100;
const hash = async (value: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))).map(v => v.toString(16).padStart(2, '0')).join('');
const requireKey = (value: unknown) => { const key = text(value, 160).replace(/[^A-Za-z0-9_-]/g, '-'); if (!/^[A-Za-z0-9_-]{8,160}$/.test(key)) fail(400, 'A valid idempotency key is required.'); return key; };
async function assertPaymentsAvailable() {
  const [{ data: beta, error: betaError }, { data: operations, error: operationsError }] = await Promise.all([
    admin.from('configuration').select('value').eq('key', 'beta').maybeSingle(),
    admin.from('configuration').select('value').eq('key', 'operations').maybeSingle(),
  ]);
  if (betaError) throw betaError;
  if (operationsError) throw operationsError;
  if (isPaymentGateClosed(beta?.value, operations?.value)) fail(503, 'PAYMENTS_DISABLED');
  return operations?.value ?? {};
}
const MAX_REQUEST_BYTES=1024*1024;
async function readBoundedJson(request:Request):Promise<unknown>{
  const declared=request.headers.get('content-length');
  if(declared&&Number.isFinite(Number(declared))&&Number(declared)>MAX_REQUEST_BYTES)fail(413,'Request body is too large.');
  const reader=request.body?.getReader();if(!reader)fail(400,'A JSON request body is required.');
  const chunks:Uint8Array[]=[];let total=0;
  try{
    while(true){
      const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;if(total>MAX_REQUEST_BYTES){await reader.cancel();fail(413,'Request body is too large.');}
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  const bytes=new Uint8Array(total);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
  catch{fail(400,'Request body must be valid JSON.');}
}
async function enforceRateLimit(request: Request, actor: string, action: string, max: number, windowSeconds: number) {
  // Never trust x-real-ip or x-forwarded-for: callers can supply both. The
  // Cloudflare edge overwrites cf-connecting-ip; actor limits remain primary.
  const identities = [`actor:${actor}`];
  const trustedIp = trustedEdgeIp(request);
  if (trustedIp) identities.push(`edge-ip:${trustedIp}`);
  for (const identity of identities) {
    const key = await hash(`${action}:${identity}`);
    const { data, error } = await admin.rpc('consume_rate_limit', {
      p_key: key,
      p_max: identity.startsWith('edge-ip:') ? max * 10 : max,
      p_window_seconds: windowSeconds,
    });
    if (error) { console.error('rate-limit check failed', error.message); fail(503, 'This action is temporarily unavailable. Try again shortly.'); }
    if (data !== true) fail(429, 'Too many attempts. Please wait before trying again.');
  }
}
function tokenClaims(request:Request):Json{
  const token=(request.headers.get('authorization')??'').replace(/^Bearer /,'');
  try{const part=token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/');return JSON.parse(atob(part.padEnd(Math.ceil(part.length/4)*4,'=')));}catch{return {};}
}
async function requireRecentAdminAuth(uid:string){
  const {data,error}=await admin.auth.admin.getUserById(uid);
  if(error)throw error;
  const failure=adminStepUpFailure(data.user?.last_sign_in_at);
  if(failure==='recent_auth_required')fail(403,'Sign in again before this sensitive administrator action.');
}
async function getUser(request: Request): Promise<User> {
  const bearer = request.headers.get('authorization') ?? '';
  const token = bearer.startsWith('Bearer ') ? bearer.slice(7) : '';
  if (!token) fail(401, 'Sign in required.');
  const { data, error } = await authClient.auth.getUser(token);
  if (error || !data.user) throw new ApiError(401, 'Sign in required.');
  return data.user;
}
/** Which phone the request came from: the app's own header when present, else the user agent
 *  (iOS apps send CFNetwork/Darwin, Android apps send okhttp, browsers send Mozilla). */
function requestPlatform(request: Request): 'ios'|'android'|'web'|'unknown' {
  const declared = (request.headers.get('x-detail-platform') ?? '').toLowerCase();
  if (declared === 'ios' || declared === 'android' || declared === 'web') return declared;
  const agent = request.headers.get('user-agent') ?? '';
  if (/CFNetwork|Darwin|iPhone|iPad|iOS/i.test(agent) && !/Mozilla/i.test(agent)) return 'ios';
  if (/okhttp|Dalvik|Android/i.test(agent) && !/Mozilla/i.test(agent)) return 'android';
  if (/Mozilla/i.test(agent)) return /iPhone|iPad/i.test(agent) ? 'ios' : /Android/i.test(agent) ? 'android' : 'web';
  return 'unknown';
}
const harareDay = (at = Date.now()) => new Date(at + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
const activitySeen = new Map<string, number>();
/** Daily active users: one row per user, day and platform. Throttled per worker; never blocks a request. */
function trackActivity(userId: string, request: Request) {
  const platform = requestPlatform(request), day = harareDay(), key = `${userId}|${day}|${platform}`, now = Date.now();
  if ((activitySeen.get(key) ?? 0) > now - 15 * 60 * 1000) return;
  activitySeen.set(key, now);
  if (activitySeen.size > 5000) activitySeen.clear();
  const appVersion = text(request.headers.get('x-detail-app-version'), 20) || null;
  const write = admin.from('user_daily_activity').upsert({ userid: userId, day, platform, appversion: appVersion, lastseen: new Date(now).toISOString() }, { onConflict: 'userid,day,platform' })
    .then(({ error }) => { if (error) console.warn('activity tracking skipped', error.message); });
  (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime?.waitUntil?.(Promise.resolve(write));
}
/** App Review accounts form a closed pair: they only ever match each other, never real users. */
async function reviewAccountIds(): Promise<Set<string>> {
  const {data,error}=await admin.from('users').select('id').eq('isreviewaccount',true).limit(20);
  if(error)throw error;
  return new Set((data??[]).map((row:Json)=>String(row.id)));
}

async function userRow(uid: string) {
  const { data, error } = await admin.from('users').select('*').eq('id', uid).maybeSingle();
  if (error) throw error;
  if (!data) fail(404, 'Profile not found.');
  return data as Json;
}
async function requireActiveMarketplaceAccount(uid: string) {
  const profile = await userRow(uid);
  if (profile.isbanned || profile.issuspended || profile.accountdeletedat) {
    fail(403, 'This account cannot start new marketplace activity. Contact support for help with existing bookings.');
  }
  return profile;
}
async function adminRole(uid: string) {
  const { data, error } = await admin.from('adminroles').select('*').eq('userid', uid).maybeSingle();
  if (error) throw error;
  if (!data) fail(403, 'Verified administrator role required.');
  return data as Json;
}
async function requireAdmin(uid: string, permission?: string, elevated = false) {
  const role = await adminRole(uid);
  if (elevated && role.elevated !== true) fail(403, 'Elevated administrator permission required.');
  if (permission && role.elevated !== true && !(role.permissions ?? []).includes(permission)) fail(403, `Permission ${permission} is required.`);
  return role;
}
async function listDiditSessions(apiKey:string,userId:string):Promise<{sessions:Json[];hasMore:boolean}>{
  const endpoint=new URL('https://verification.didit.me/v3/sessions/');endpoint.searchParams.set('vendor_data',userId);endpoint.searchParams.set('limit','100');
  const response=await fetch(endpoint,{headers:{'x-api-key':apiKey},signal:AbortSignal.timeout(12000)});
  const payload=await response.json().catch(()=>null);
  if(!response.ok||!payload||!Array.isArray(payload.results))throw new ApiError(503,`Didit sessions could not be loaded (HTTP ${response.status}).`);
  const sessions=payload.results.filter((item:Json)=>item.vendor_data===userId&&typeof item.session_id==='string');
  return {sessions,hasMore:typeof payload.next==='string'};
}
async function getDiditDecision(apiKey:string,sessionId:string):Promise<Json>{
  const response=await fetch(`https://verification.didit.me/v3/session/${encodeURIComponent(sessionId)}/decision/?include=events,resubmissions`,{headers:{'x-api-key':apiKey},signal:AbortSignal.timeout(12000)});
  const decision=await response.json().catch(()=>null);
  if(!response.ok||!decision||decision.session_id!==sessionId||typeof decision.status!=='string')throw new ApiError(503,`Didit session details could not be loaded (HTTP ${response.status}).`);
  return decision as Json;
}
async function getDiditVendorUser(apiKey:string,userId:string):Promise<Json|null>{
  const response=await fetch(`https://verification.didit.me/v3/users/${encodeURIComponent(userId)}/`,{headers:{'x-api-key':apiKey},signal:AbortSignal.timeout(12000)});
  if(response.status===404)return null;
  const user=await response.json().catch(()=>null);
  if(!response.ok||!user||user.vendor_data!==userId)throw new ApiError(503,`Didit user data could not be loaded (HTTP ${response.status}).`);
  return user as Json;
}
async function getDiditNetworks(apiKey:string,organizationId:string,applicationId:string,diditUserId:string):Promise<Json[]>{
  const response=await fetch(`https://verification.didit.me/v3/organization/${encodeURIComponent(organizationId)}/application/${encodeURIComponent(applicationId)}/users/${encodeURIComponent(diditUserId)}/networks/`,{headers:{'x-api-key':apiKey},signal:AbortSignal.timeout(12000)});
  const payload=await response.json().catch(()=>null);
  if(!response.ok||!payload||!Array.isArray(payload.results))throw new ApiError(503,`Didit network matches could not be loaded (HTTP ${response.status}).`);
  return payload.results as Json[];
}
function isSpecialty(category: unknown) {
  return category === 'LAUNDRY' || category === 'CARPET';
}
function supportsSpecialty(profile: Json, job: Json) {
  return !isSpecialty(job.category) || ((profile.servicecategories ?? []).includes(job.category)
    && (profile.transport_options?.[job.category] ?? []).includes(job.checklist?.transport));
}
function validProfileName(value: unknown) {
  const name = typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/gu,' ') : '';
  return name.length >= 2 && name.length <= 120
    && /^[\p{L}\p{M}]+(?:[ .'’\-][\p{L}\p{M}]+)*\.?$/u.test(name)
    && !['thug','test','testing','anonymous','unknown','user','admin','guest','nobody','asdf','fuck','shit'].includes(name.toLowerCase());
}
async function notify(userId: string, payload: Json) {
  const supportCaseId=text(payload.supportCaseId,100);
  const storedData={...(payload.data&&typeof payload.data==='object'?payload.data:{}),...(supportCaseId?{supportCaseId}:{})};
  const {data:result,error}=await admin.rpc('create_notification_outbox',{
    p_user_id:userId,p_title:text(payload.title,160),p_body:text(payload.body,1000),p_type:text(payload.type,50)||'SYSTEM',
    p_job_id:text(payload.jobId,80)||null,p_data:storedData,
  });
  if(error){console.error('notification and delivery enqueue failed',error.message);return;}
  if(result?.hasDeliveries)await dispatchDeliveriesNow();
}

/** Run the durable outbox immediately for low-latency booking and safety alerts. The scheduled worker remains the retry path. */
async function dispatchDeliveriesNow() {
  {
    const schedulerSecret=Deno.env.get('DELIVERY_SCHEDULER_SECRET')||Deno.env.get('CRON_SECRET')||'';
    if(schedulerSecret){
      try{const dispatched=await fetch(`${url}/functions/v1/delivery-worker`,{method:'POST',headers:{'x-scheduler-secret':schedulerSecret,'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(5000)});if(!dispatched.ok)console.warn('Immediate notification dispatch deferred to scheduler',dispatched.status);}
      catch(error){console.warn('Immediate notification dispatch deferred to scheduler',String(error));}
    }
  }
}
async function emailSupport(subject: string, message: string) {
  const apiKey=secret('RESEND_API_KEY','EXPO_RESEND_API_KEY');if(!apiKey)return;
  try{const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{authorization:`Bearer ${apiKey}`,'content-type':'application/json'},body:JSON.stringify({from:'Detail Alerts <hello@detailapp.co.zw>',to:['support@detailapp.co.zw'],subject:subject.slice(0,180),text:message.slice(0,5000)})});if(!response.ok)console.error('support alert email failed',response.status,await response.text());}
  catch(error){console.error('support alert email could not be delivered',String(error));}
}
function decodeAppleJwtPart(value:string):Json{
  const normalized=value.replace(/-/g,'+').replace(/_/g,'/');
  return JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length/4)*4,'=')));
}
async function revokeAppleAuthorizationCode(code:string,expectedSubject:string):Promise<boolean>{
  const clientId=Deno.env.get('APPLE_CLIENT_ID')||'zw.co.detailapp.mobile';
  const clientSecret=Deno.env.get('APPLE_CLIENT_SECRET')||'';
  if(!code||!clientSecret||!expectedSubject)return false;
  const tokenResponse=await fetch('https://appleid.apple.com/auth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:clientId,client_secret:clientSecret,code,grant_type:'authorization_code'}),signal:AbortSignal.timeout(12000)});
  const tokenPayload=await tokenResponse.json().catch(()=>null);
  if(!tokenResponse.ok||typeof tokenPayload?.id_token!=='string')return false;
  const parts=String(tokenPayload.id_token).split('.');if(parts.length!==3)return false;
  let header:Json,claims:Json,signature:ArrayBuffer;
  try{header=decodeAppleJwtPart(parts[0]);claims=decodeAppleJwtPart(parts[1]);const signatureBytes=Uint8Array.from(atob(parts[2].replace(/-/g,'+').replace(/_/g,'/').padEnd(Math.ceil(parts[2].length/4)*4,'=')),c=>c.charCodeAt(0));signature=signatureBytes.buffer as ArrayBuffer;}catch{return false;}
  if(header.alg!=='RS256'||claims.iss!=='https://appleid.apple.com'||claims.aud!==clientId||claims.sub!==expectedSubject||Number(claims.exp)<=Math.floor(Date.now()/1000))return false;
  const keysResponse=await fetch('https://appleid.apple.com/auth/keys',{signal:AbortSignal.timeout(12000)});
  const keysPayload=await keysResponse.json().catch(()=>null);
  const jwk=(keysPayload?.keys??[]).find((key:Json)=>key.kid===header.kid&&key.kty==='RSA');
  if(!keysResponse.ok||!jwk)return false;
  const publicKey=await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
  const signedContent=new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  if(!await crypto.subtle.verify('RSASSA-PKCS1-v1_5',publicKey,signature,signedContent))return false;
  const token=typeof tokenPayload.refresh_token==='string'?tokenPayload.refresh_token:tokenPayload.access_token;
  const tokenType=typeof tokenPayload.refresh_token==='string'?'refresh_token':'access_token';
  if(!token)return false;
  const revokeResponse=await fetch('https://appleid.apple.com/auth/revoke',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:clientId,client_secret:clientSecret,token,token_type_hint:tokenType}),signal:AbortSignal.timeout(12000)});
  return revokeResponse.ok;
}
function paynowClient() {
  const id = Deno.env.get('PAYNOW_INTEGRATION_ID');
  const key = Deno.env.get('PAYNOW_INTEGRATION_KEY');
  if (!id || !key) fail(503, 'Paynow is not configured.');
  const client = new Paynow(id, key);
  client.resultUrl = `${url}/functions/v1/paynow-webhook`;
  client.returnUrl = Deno.env.get('PAYNOW_RETURN_URL') || `${url}/functions/v1/paynow-return`;
  return client;
}
function trustedPaynowUrl(raw: string) {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' || !['paynow.co.zw', 'www.paynow.co.zw'].includes(parsed.hostname)) fail(502, 'Paynow returned an untrusted checkout URL.');
  return parsed.toString();
}
async function applyPaynowStatus(reference: string, status: string, amount: string | number) {
  const eventPayload=JSON.stringify({reference,status,amount:Number(amount)});
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(eventPayload)));
  const eventId=Array.from(digest).map(value=>value.toString(16).padStart(2,'0')).join('');
  const { data, error } = await admin.rpc('apply_paynow_provider_poll', {
    p_event_id:eventId,p_reference:reference,p_status:status,p_amount:Number(amount),
  });
  if (error) throw error;
  if (data?.status==='FAILED') throw new Error('Paynow status could not be reconciled. Refresh again to retry.');
  if (!data?.replayed && data?.cleanerId && data.status === 'ESCROWED') await notify(data.cleanerId, { type: 'PAYMENT_ESCROWED', title: 'Booking funded with BuySafe', body: 'Paynow is holding the customer payment. You can now start the booking.', jobId: data.jobId });
  return data as Json;
}

async function dispatch(name: string, input: Json, request: Request, user: User | null) {
  const uid = user?.id;
  const authed = (): string => { if (!uid) fail(401, 'Sign in required.'); return uid; };
  switch (name) {
    case 'confirmCleanerProfileSelfie': {
      const actor=authed();
      const expectedPath=cleanerSelfiePath(actor);
      const {data:profile,error:profileError}=await admin.from('users').select('id,photourl').eq('id',actor).maybeSingle();
      if(profileError)throw profileError;
      if(!profile||profile.photourl!==expectedPath)fail(409,'Take and save your profile selfie before continuing.');
      const {data:updated,error}=await admin.from('users').update({cleanerselfieat:new Date().toISOString()}).eq('id',actor).eq('photourl',expectedPath).select('id').maybeSingle();
      if(error)throw error;
      if(!updated)fail(409,'Your selfie could not be confirmed. Retake it and try again.');
      return {success:true};
    }
    case 'mediaUploadUrl': {
      const actor=authed(); await requireActiveMarketplaceAccount(actor);
      const path=text(input.path,500),type=text(input.contentType,80).toLowerCase(),size=Number(input.size);
      const parts=path.split('/'),folder=parts[0];
      const allowedTypes=folder==='chat-audio'?['audio/mp4']:['image/jpeg','image/png','image/webp','image/heic'];
      if(!/^[a-z0-9-]+(?:\/[A-Za-z0-9._-]+){2,3}$/.test(path)||!allowedTypes.includes(type)||!Number.isFinite(size)||size<=0||size>15*1024*1024)fail(400,'Invalid media upload.');
      if(folder==='chat-audio'&&!/^chat-audio\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[A-Za-z0-9._-]+\.m4a$/i.test(path))fail(400,'Invalid voice note upload.');
      if(['profile-photos','job-photos','verification','cleaner-portfolio'].includes(folder)&&parts[1]!==actor)fail(403,'You cannot upload to another account folder.');
      if(folder==='profile-photos'&&path!==`profile-photos/${actor}/avatar.jpg`)fail(400,'Use the profile photo slot for your profile picture.');
      if(['job-completion','chat-photos','chat-audio','support-evidence'].includes(folder)){
        const {data:job,error}=await admin.from('jobs').select('customerid,cleanerid').eq('id',parts[1]).maybeSingle();
        if(error)throw error;if(!job||![job.customerid,job.cleanerid].includes(actor)||!path.includes(`/${actor}/`))fail(403,'You cannot upload media for this booking.');
        if(folder==='chat-photos'||folder==='chat-audio'){
          const otherUserId=job.customerid===actor?job.cleanerid:job.customerid;
          if(!otherUserId)fail(403,'This booking has no chat partner yet.');
          const [blockedByActor,blockedByOther]=await Promise.all([
            admin.from('userblocks').select('blockerid').eq('blockerid',actor).eq('blockeduserid',otherUserId).maybeSingle(),
            admin.from('userblocks').select('blockerid').eq('blockerid',otherUserId).eq('blockeduserid',actor).maybeSingle(),
          ]);
          if(blockedByActor.error)throw blockedByActor.error;if(blockedByOther.error)throw blockedByOther.error;
          if(blockedByActor.data||blockedByOther.data)fail(403,'Chat media is unavailable in this conversation.');
        }
      }
      if(!['profile-photos','job-photos','verification','cleaner-portfolio','job-completion','chat-photos','chat-audio','support-evidence'].includes(folder))fail(400,'Unsupported media type.');
      const command=new PutObjectCommand({Bucket:r2Bucket(),Key:path,ContentType:type,ContentLength:size});
      return {url:await getSignedUrl(r2Client(),command,{expiresIn:300}),path:`detail-media/${path}`,expiresIn:300};
    }
    case 'mediaReadUrl': {
      const actor=authed(),path=text(input.path,500).replace(/^detail-media\//,'');
      if(path.includes('..')||path.startsWith('/'))fail(400,'Invalid media path.');
      const parts=path.split('/'),folder=parts[0];let allowed=false,expiresIn=3600;
      if(['profile-photos','verification','cleaner-portfolio'].includes(folder)){
        allowed=parts[1]===actor;
        if(folder==='profile-photos'&&!allowed){const {data:profile}=await admin.from('users').select('verificationstatus,role,cleanerkycexceptionat,issuspended,isbanned,accountdeletedat,walletrestricted').eq('id',parts[1]).maybeSingle();allowed=!!profile&&cleanerIdentityAccess(profile)&&profile.role==='CLEANER';}
        if(folder==='cleaner-portfolio'&&!allowed){const {data:profile}=await admin.from('users').select('verificationstatus,role,cleanerkycexceptionat,issuspended,isbanned,accountdeletedat,walletrestricted').eq('id',parts[1]).maybeSingle();allowed=!!profile&&cleanerIdentityAccess(profile)&&profile.role==='CLEANER';}
        if(folder==='profile-photos'&&!allowed&&/^[0-9a-f-]{36}$/i.test(parts[1]??'')){
          // Booking participants can see each other's profile photo (chat avatars).
          const {data:shared,error:sharedError}=await admin.from('jobs').select('id').or(`and(customerid.eq.${actor},cleanerid.eq.${parts[1]}),and(customerid.eq.${parts[1]},cleanerid.eq.${actor})`).limit(1);
          if(sharedError)throw sharedError;allowed=(shared?.length??0)>0;
        }
      }
      if(['job-photos','job-completion','chat-photos','chat-audio','support-evidence'].includes(folder)){
        if(folder==='chat-photos'||folder==='chat-audio'){
          const {data:message,error:messageError}=await admin.from('messages').select('jobid,createdat').eq('imageurl',`detail-media/${path}`).gte('createdat',new Date(Date.now()-24*60*60*1000).toISOString()).maybeSingle();
          if(messageError)throw messageError;
          if(!message)fail(410,'This chat media has expired or is unavailable.');
          const {data:job,error:jobError}=await admin.from('jobs').select('customerid,cleanerid').eq('id',message.jobid).maybeSingle();
          if(jobError)throw jobError;
          allowed=!!job&&[job.customerid,job.cleanerid].includes(actor);
          const remaining=Math.floor((Date.parse(message.createdat)+24*60*60*1000-Date.now())/1000);
          if(remaining<=0)fail(410,'This chat media has expired or is unavailable.');
          expiresIn=Math.min(3600,remaining);
        }
        const jobId=folder==='job-photos'?text(input.jobId,80):parts[1];
        if(folder!=='chat-photos'&&folder!=='chat-audio'){
          const {data:job,error}=await admin.from('jobs').select('customerid,cleanerid,photos').eq('id',jobId).maybeSingle();if(error)throw error;
          allowed=!!job&&[job.customerid,job.cleanerid].includes(actor);
          if(folder==='job-photos')allowed=allowed&&Array.isArray(job?.photos)&&job.photos.includes(`detail-media/${path}`);
          if(folder==='support-evidence')allowed=allowed&&parts[2]===actor;
          // Completion photos are evidence for both participants: the customer reviews them before confirming.
          if(folder==='job-completion')allowed=allowed&&[job?.customerid,job?.cleanerid].includes(actor);
        }
      }
      if(!allowed)fail(403,'You cannot view this private media.');
      const s3=r2Client();
      try{await s3.send(new HeadObjectCommand({Bucket:r2Bucket(),Key:path}));return {url:await getSignedUrl(s3,new GetObjectCommand({Bucket:r2Bucket(),Key:path}),{expiresIn}),expiresIn};}
      catch{
        const {data,error}=await admin.storage.from('detail-media').createSignedUrl(path,expiresIn);
        if(error)throw error;return {url:data.signedUrl,expiresIn};
      }
    }
    case 'mediaDelete': {
      const actor=authed(),path=text(input.path,500).replace(/^detail-media\//,'');
      const parts=path.split('/');
      if(path.includes('..')||parts.length<3||parts[1]!==actor||!['support-evidence','verification'].includes(parts[0]))fail(403,'You cannot remove this private media.');
      await r2Client().send(new DeleteObjectCommand({Bucket:r2Bucket(),Key:path}));
      const {error}=await admin.storage.from('detail-media').remove([path]);if(error)console.warn('legacy media cleanup failed',error.message);
      return {success:true};
    }
    case 'blogPublicList': {
      const slug = text(input.slug, 100);
      if (slug) {
        const { data, error } = await admin.from('blogposts').select('id,slug,title,excerpt,content,keywords,status,publishedat,updatedat').eq('slug', slug).eq('status', 'PUBLISHED').maybeSingle();
        if (error) throw error;
        if (!data) fail(404, 'Article not found.');
        return { post: { id:data.id, slug:data.slug, title:data.title, excerpt:data.excerpt, content:data.content, keywords:data.keywords, publishedAt:data.publishedat, updatedAt:data.updatedat } };
      }
      const page = Math.max(1, Math.min(10000, Number(input.page) || 1));
      const pageSize = Math.max(1, Math.min(24, Number(input.limit) || 6));
      const { data, count, error } = await admin.from('blogposts').select('id,slug,title,excerpt,keywords,publishedat,updatedat', { count:'exact' }).eq('status','PUBLISHED').order('publishedat',{ascending:false}).range((page-1)*pageSize, page*pageSize-1);
      if (error) throw error;
      const total = count ?? 0;
      return { posts:(data??[]).map((p:Json)=>({id:p.id,slug:p.slug,title:p.title,excerpt:p.excerpt,keywords:p.keywords,publishedAt:p.publishedat,updatedAt:p.updatedat})), page, pageSize, total, totalPages:Math.ceil(total/pageSize) };
    }
    case 'blogList': {
      const actor=authed(); await requireAdmin(actor,'marketing.read');
      const {data,error}=await admin.from('blogposts').select('*').order('updatedat',{ascending:false}); if(error)throw error;
      return {posts:(data??[]).map((p:Json)=>({id:p.id,slug:p.slug,title:p.title,excerpt:p.excerpt,content:p.content,keywords:p.keywords,status:p.status,publishedAt:p.publishedat,updatedAt:p.updatedat}))};
    }
    case 'blogSave': {
      const actor=authed(); await requireAdmin(actor,'marketing.send');
      const title=text(input.title,180).trim(), slug=text(input.slug,90).toLowerCase().trim(), excerpt=text(input.excerpt,300).trim(), content=text(input.content,30000), keywords=text(input.keywords,500), status=input.status==='PUBLISHED'?'PUBLISHED':'DRAFT';
      if(!title||!slug||!excerpt||!content||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug))fail(400,'Enter a valid title, URL slug, excerpt and article.');
      const id=text(input.id,80)||crypto.randomUUID(), now=new Date().toISOString();
      const {data,error}=await admin.from('blogposts').upsert({id,slug,title,excerpt,content,keywords,status,publishedat:status==='PUBLISHED'?(input.publishedAt||now):null,updatedat:now,createdby:actor},{onConflict:'id'}).select('*').single();
      if(error){if(error.code==='23505')fail(409,'That URL slug is already in use.');throw error;}
      await admin.from('adminauditevents').upsert({id:`blog_save_${id}_${Date.now()}`,action:'blog_article_saved',actorid:actor,targetid:id,reason:`${status}: ${title}`,data:{slug,status},immutable:true});
      return {post:{id:data.id,slug:data.slug,title:data.title,excerpt:data.excerpt,content:data.content,keywords:data.keywords,status:data.status,publishedAt:data.publishedat,updatedAt:data.updatedat}};
    }
    case 'blogDelete': {
      const actor=authed(); await requireAdmin(actor,'marketing.send');
      const id=text(input.id,80); if(!id)fail(400,'Article id is required.');
      const {data,error}=await admin.from('blogposts').select('title,slug').eq('id',id).maybeSingle(); if(error)throw error; if(!data)fail(404,'Article not found.');
      const deleted=await admin.from('blogposts').delete().eq('id',id); if(deleted.error)throw deleted.error;
      await admin.from('adminauditevents').upsert({id:`blog_delete_${id}_${Date.now()}`,action:'blog_article_deleted',actorid:actor,targetid:id,reason:`Deleted ${data.title}`,data:{slug:data.slug},immutable:true});
      return {success:true};
    }
    case 'getBetaConfig': {
      const [{data:beta,error:betaError},{data:operations,error:operationsError}]=await Promise.all([
        admin.from('configuration').select('value').eq('key','beta').maybeSingle(),
        admin.from('configuration').select('value').eq('key','operations').maybeSingle(),
      ]);
      if(betaError)throw betaError;if(operationsError)throw operationsError;
      const settings=beta?.value??{},switches=operations?.value?.switches??{};
      const maintenanceMode=settings.maintenanceMode===true||switches.maintenance===true;
      const disableNewBookings=settings.disableNewBookings===true||switches.bookingCreation===true;
      return {
        suppliesFeeUsd:10,contactUrl:'https://wa.me/',...settings,
        bookingEnabled:settings.bookingEnabled===true&&!maintenanceMode&&!disableNewBookings,
        instantBookingEnabled:settings.instantBookingEnabled===true,
        waitlistEnabled:settings.waitlistEnabled!==false,
        maintenanceMode,
        disableNewBookings,
        disablePayments:settings.disablePayments===true||switches.payments===true,
        paynowConfigured:Boolean(Deno.env.get('PAYNOW_INTEGRATION_ID')&&Deno.env.get('PAYNOW_INTEGRATION_KEY')),
      };
    }
    case 'registerPushDevice': {
      const actor=authed(),token=text(input.token,200);await requireActiveMarketplaceAccount(actor);
      if(!/^(Exponent|Expo)PushToken\[[A-Za-z0-9_-]+\]$/.test(token))fail(400,'Invalid device notification token.');
      await enforceRateLimit(request,actor,'push_device_register',30,3600);
      const {error}=await admin.rpc('register_push_device',{p_user_id:actor,p_expo_push_token:token});if(error)throw error;
      return {success:true};
    }
    case 'unregisterPushDevice': {
      const actor=authed(),token=text(input.token,200);
      if(!/^(Exponent|Expo)PushToken\[[A-Za-z0-9_-]+\]$/.test(token))fail(400,'Invalid device notification token.');
      const {error}=await admin.rpc('unregister_push_device',{p_user_id:actor,p_expo_push_token:token});if(error)throw error;
      return {success:true};
    }
    case 'cleanerRegistrationCredit': {
      const actor = authed();
      const claim = input.claim === true;
      await enforceRateLimit(request, actor, claim ? 'cleaner_credit_claim' : 'cleaner_credit_quote', 20, 300);
      if (claim) {
        const profile = await requireActiveMarketplaceAccount(actor);
        if (!user?.email_confirmed_at || !user?.phone_confirmed_at || !hasCleanerSelfie(profile, actor)) {
          fail(409, 'Confirm your email and phone and take your cleaner profile selfie before claiming the offer.');
        }
      }
      const { data, error } = await admin.rpc('cleaner_registration_credit', {p_user: actor, p_claim: claim});
      if (error) throw error;
      return data;
    }
    case 'startCleanerIdentityVerification': {
      const actor = authed();
      await enforceRateLimit(request, actor, 'didit_session', 5, 3600);
      if (input.consent !== true) fail(400, 'Consent to the Didit privacy notice is required.');
      if (input.feeConsent !== true || input.feeAmount !== 1) fail(400, 'Update Detail and agree to the one-time $1.00 identity verification fee before continuing.');
      const apiKey = secret('DIDIT_API_KEY','DIDIT_KYC_SECRET_KEY'); const workflow = Deno.env.get('DIDIT_WORKFLOW_ID');
      if (!apiKey || !workflow) fail(503, 'Identity verification is not configured.');
      const profile = await userRow(actor);
      if (profile.verificationstatus === 'VERIFIED') fail(409, 'Your identity is already verified.');
      const { data: existing } = await admin.from('privatekyc').select('*').eq('userid', actor).maybeSingle();
      if (existing?.sessionid) {
        let decisionResponse: Response;
        try { decisionResponse = await fetch(`https://verification.didit.me/v3/session/${encodeURIComponent(existing.sessionid)}/decision/`, { headers: { 'x-api-key': apiKey } }); }
        catch { return { state: 'UNAVAILABLE', status: 'UNAVAILABLE', recovery: 'Contact Detail support to resume your existing verification.' }; }
        const decision = await decisionResponse.json().catch(() => null);
        const outcome=existingVerificationResult({actor,owner:actor,sessionId:existing.sessionid,sessionUrl:existing.sessionurl,providerSessionId:decision?.session_id,vendorData:decision?.vendor_data,status:decision?.status,providerOk:decisionResponse.ok});
        if (outcome.action==='SUPPORT') return { state: 'UNAVAILABLE', status: 'UNAVAILABLE', recovery: 'We could not safely confirm this verification session. Contact Detail support.' };
        const now = new Date().toISOString();
        await admin.from('privatekyc').update({ status: decision.status, updatedat: now }).eq('userid', actor);
        if (outcome.state === 'VERIFIED') await admin.from('users').update({ verificationstatus: 'VERIFIED', verificationlevel: 2, updatedat: now }).eq('id', actor);
        else if (outcome.state === 'ACTION_REQUIRED') await admin.from('users').update({ verificationstatus: 'REJECTED', updatedat: now }).eq('id', actor);
        else if (!['VERIFIED','REJECTED'].includes(String(profile.verificationstatus))) await admin.from('users').update({ verificationstatus: 'PENDING', updatedat: now }).eq('id', actor);
        if (outcome.action==='RESUME') return { sessionUrl: outcome.sessionUrl, state: outcome.state, status: decision.status, reuseExisting: true };
        if (outcome.action==='WAIT') return { state: outcome.state, status: decision.status, recovery: outcome.state === 'EXPIRED' || outcome.state === 'ACTION_REQUIRED' ? 'Contact Detail support if you need help correcting or restarting your check.' : undefined };
      }
      const verificationFeeBalance = Number(profile.commissionbalance ?? 0);
      if (!profile.cleanerverificationfeepaidat && verificationFeeBalance < 2.00) {
        fail(402, 'Fund the remaining cleaner registration amount in your Detail wallet before starting verification.');
      }
      const { data: feeReceipt, error: feeError } = await admin.rpc('charge_cleaner_verification_fee', { p_user_id: actor });
      if (feeError) {
        const message = String(feeError.message ?? 'Could not charge the verification fee.');
        fail(message.includes('Add $2.00') ? 402 : 409, message);
      }
      const refundFeeOnLaunchFailure = async () => {
        if (feeReceipt?.alreadyPaid !== true) await admin.rpc('refund_failed_cleaner_verification_fee', { p_user_id: actor });
      };
      let response: Response;
      try {
        response = await fetch('https://verification.didit.me/v3/session/', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': apiKey }, body: JSON.stringify({ workflow_id: workflow, vendor_data: actor }) });
      } catch {
        await refundFeeOnLaunchFailure();
        fail(503, 'Could not reach Didit. The verification fee was returned to your wallet; try again later.');
      }
      const body = await response.json().catch(() => ({}));
      const sessionUrl = body.session_url ?? body.url;
      let valid = false; try { const parsed = new URL(sessionUrl); valid = parsed.protocol === 'https:' && (parsed.hostname === 'didit.me' || parsed.hostname.endsWith('.didit.me')); } catch { /* invalid provider URL */ }
      if (!response.ok || !body.session_id || !valid) {
        await refundFeeOnLaunchFailure();
        fail(503, 'Could not start identity verification. The verification fee was returned to your wallet; try again later.');
      }
      const now = new Date().toISOString();
      const { error: kycError } = await admin.from('privatekyc').upsert({ userid: actor, provider: 'didit', sessionid: body.session_id, sessionurl: sessionUrl, status: 'Pending', consentedat: now, updatedat: now });
      const { error: profileError } = await admin.from('users').update({ verificationstatus: 'PENDING', updatedat: now }).eq('id', actor);
      if (kycError || profileError) {
        await refundFeeOnLaunchFailure();
        fail(503, 'Could not save the Didit session. The verification fee was returned to your wallet; try again later.');
      }
      return { sessionUrl, status: 'Pending' };
    }
    case 'refreshCleanerIdentityVerification': {
      const actor = authed(); await enforceRateLimit(request,actor,'didit_status_refresh',10,3600); const key = secret('DIDIT_API_KEY','DIDIT_KYC_SECRET_KEY');
      if (!key) fail(503, 'Identity verification is not configured.');
      const { data: kyc } = await admin.from('privatekyc').select('*').eq('userid', actor).maybeSingle();
      if (!kyc?.sessionid) fail(409, 'Start identity verification first.');
      let response:Response;
      try { response=await fetch(`https://verification.didit.me/v3/session/${encodeURIComponent(kyc.sessionid)}/decision/`,{headers:{'x-api-key':key}}); }
      catch { fail(503,'Could not check verification yet.'); }
      const decision=await response.json().catch(()=>null);
      if(!response.ok||!decision||decision.session_id!==kyc.sessionid||(decision.vendor_data!=null&&decision.vendor_data!==actor)||typeof decision.status!=='string')fail(503,'Could not safely check your existing verification. Contact Detail support if this continues.');
      const state=diditVerificationState(decision.status);
      if(!state)fail(503,'Verification returned an unrecognized status. Contact Detail support for help.');
      const profile=await userRow(actor);
      const status=state==='VERIFIED'?'VERIFIED':state==='ACTION_REQUIRED'?'REJECTED':['VERIFIED','REJECTED'].includes(String(profile.verificationstatus))?profile.verificationstatus:'PENDING';
      const now = new Date().toISOString();
      const {error:userError}=await admin.from('users').update({verificationstatus:status,verificationlevel:status==='VERIFIED'?2:1,updatedat:now}).eq('id',actor);
      if(userError)throw userError;
      const {error:kycError}=await admin.from('privatekyc').update({status:decision.status,updatedat:now}).eq('userid',actor);
      if(kycError)throw kycError;
      return { status, state, recovery: state === 'EXPIRED' || state === 'ACTION_REQUIRED' ? 'Contact Detail support if you need help correcting or restarting your check.' : undefined };
    }
    case 'acceptCleanerAgreement': {
      const actor = authed();
      const profile = await userRow(actor);
      if (!hasCleanerSelfie(profile, actor)) fail(409, 'Take a front-camera selfie for your cleaner profile first. Customers will see this photo.');
      if (!user?.phone_confirmed_at || !user?.phone || String(profile.phone ?? '').replace(/\D/g, '') !== user.phone.replace(/\D/g, '')) fail(409, 'Verify your phone number before becoming a cleaner.');
      const { error } = await admin.rpc('accept_cleaner_agreement',{p_user_id:actor});
      if (error) throw error;
      return { ok: true };
    }
    case 'acceptCustomerAgreement': {
      const actor=authed();
      const {error}=await admin.rpc('accept_customer_agreement',{p_user_id:actor});
      if(error)throw error;
      return {ok:true,version:'customer-2026-10-23'};
    }
    case 'submitCleanerApplication': {
      const actor = authed(); const profile = await userRow(actor);
      if (!hasCleanerSelfie(profile, actor)) fail(409, 'Take a front-camera selfie for your cleaner profile before applying. Customers will see this photo.');
      if (!cleanerIdentityAccess(profile) || !user?.email_confirmed_at) fail(409, 'Verify your identity and email before applying.');
      const inputName = text(input.fullName, 120), phone = text(input.phone, 40), address = text(input.address, 250), area = text(input.serviceArea, 120);
      if (!user?.phone_confirmed_at || !user?.phone || phone.replace(/\D/g, '') !== user.phone.replace(/\D/g, '')) fail(409, 'Verify this phone number before applying as a cleaner.');
      const categories = Array.isArray(input.serviceCategories) ? [...new Set(input.serviceCategories.filter((x: unknown) => x === 'HOUSE' || x === 'CAR'))] : [];
      const acknowledgements = Array.isArray(input.sopAcknowledgements) ? input.sopAcknowledgements : [];
      const expectedSops = categories.map((service: string) => acknowledgements.some((ack: any) => ack?.service === service && ack?.version === '1.0' && ack?.acknowledged === true));
      if (Object.hasOwn(input, 'sopAcknowledgements') && profile.role !== 'CLEANER' && !profile.cleaneronboardingcomplete && (!categories.length || expectedSops.some((accepted: boolean) => !accepted))) fail(409, 'Review and acknowledge the selected service guide before submitting cleaner registration.');
      const radius = Number(input.serviceRadiusKm ?? 15), experience = Number(input.experienceYears ?? 0);
      if (!validProfileName(inputName) || phone.length < 7 || address.length < 5 || (area.length > 0 && area.length < 2) || !categories.length || !Number.isFinite(radius) || !Number.isFinite(experience) || radius < 1 || radius > 100 || experience < 0 || experience > 60) fail(400, 'Complete all cleaner application fields with valid values.');
      const metadata = profile.metadata && typeof profile.metadata === 'object' ? profile.metadata : {};
      const cleanerSopAcknowledgements = { ...(metadata.cleanerSopAcknowledgements ?? {}) };
      for (const ack of acknowledgements) if (ack?.acknowledged === true && categories.includes(ack.service) && ack.version === '1.0') cleanerSopAcknowledgements[ack.service] = { version: '1.0', acknowledgedAt: new Date().toISOString() };
      const profilePatch: Record<string, unknown> = { displayname: inputName, phone, address, servicearea: area, servicecategories: categories, serviceradiuskm: radius, experienceyears: experience, cleaneronboardingcomplete: true, updatedat: new Date().toISOString() };
      if (Object.hasOwn(input, 'sopAcknowledgements')) profilePatch.metadata = { ...metadata, cleanerSopAcknowledgements };
      const { error } = await admin.from('users').update(profilePatch).eq('id', actor);
      if (error) throw error;
      return { ok: true };
    }
    case 'setActiveRole': {
      const actor = authed(); const profile = await userRow(actor); const role = input.role;
      if (!['CUSTOMER','CLEANER'].includes(role)) fail(400, 'Invalid role.');
      if (profile.issuspended || profile.isbanned || profile.accountdeletedat) fail(403, 'This account cannot change marketplace roles. Contact support for help.');
      if (role === 'CLEANER' && (!user?.phone_confirmed_at || !user?.phone || String(profile.phone ?? '').replace(/\D/g, '') !== user.phone.replace(/\D/g, ''))) fail(409, 'Verify your phone number in cleaner registration before switching roles.');
      if (role === 'CLEANER' && (!cleanerIdentityAccess(profile) || !profile.cleaneragreementaccepted || !profile.cleaneronboardingcomplete || profile.issuspended || profile.isbanned)) fail(409, 'Complete cleaner verification and onboarding first.');
      if (role === 'CLEANER' && !hasCleanerSelfie(profile, actor)) fail(409, 'Take a front-camera selfie for your cleaner profile first. Customers will see this photo.');
      if (role === 'CUSTOMER' && profile.role === 'CLEANER') {
        const { count, error } = await admin.from('jobs').select('id', { count: 'exact', head: true }).eq('cleanerid', actor).in('status', ['ASSIGNED','EN_ROUTE','IN_PROGRESS']);
        if (error) throw error;
        if ((count ?? 0) > 0) fail(409, 'Finish or contact support about your active cleaner booking before changing roles.');
      }
      const patch: Json = { role, updatedat: new Date().toISOString() };
      if (role === 'CUSTOMER' && profile.role === 'CLEANER') {
        patch.status = 'OFFLINE';
        patch.location = {};
        patch.locationpoint = null;
        patch.locationupdatedat = null;
      } else if (role === 'CLEANER' && profile.role !== 'CLEANER') {
        // A newly enabled cleaner must explicitly opt in before any location is shared.
        patch.status = 'OFFLINE';
        patch.location = {};
        patch.locationpoint = null;
        patch.locationupdatedat = null;
      }
      const { error } = await admin.from('users').update(patch).eq('id', actor);
      if (error) throw error;
      return { ok: true };
    }
    case 'updateCleanerPresence': {
      const actor = authed(); const profile = await userRow(actor);
      if (!['AVAILABLE','OFFLINE'].includes(input.status) || profile.role !== 'CLEANER' || !cleanerIdentityAccess(profile) || !profile.cleaneragreementaccepted || profile.issuspended || profile.isbanned) fail(403, 'Only an approved cleaner can change availability.');
      if (!hasCleanerSelfie(profile, actor)) fail(409, 'Take a front-camera selfie for your cleaner profile before going online. Customers will see this photo.');
      if (input.status === 'AVAILABLE' && (!user?.phone_confirmed_at || !user?.phone || String(profile.phone ?? '').replace(/\D/g, '') !== user.phone.replace(/\D/g, ''))) fail(409, 'Verify your phone number in cleaner registration before going online.');
      if(input.status==='OFFLINE'){
        const {count,error}=await admin.from('jobs').select('id',{count:'exact',head:true}).eq('cleanerid',actor).in('status',['ASSIGNED','EN_ROUTE','IN_PROGRESS']);
        if(error)throw error;
        if((count??0)>0)fail(409,'Finish or contact support about your active booking before going offline.');
      } else {
        const locationAt=Date.parse(String(profile.locationupdatedat??''));
        if(!profile.locationpoint||!Number.isFinite(locationAt)||Date.now()-locationAt>2*60*1000)fail(409,'Share a fresh location before going online.');
        const {count,error}=await admin.from('jobs').select('id',{count:'exact',head:true}).eq('cleanerid',actor).in('status',['ASSIGNED','EN_ROUTE','IN_PROGRESS']);
        if(error)throw error;
        if((count??0)>0)fail(409,'You have an active booking and cannot take new requests yet.');
      }
      const patch: Json = { status: input.status, updatedat: new Date().toISOString() };
      if (input.status === 'OFFLINE') { patch.location = {}; patch.locationpoint = null; patch.locationupdatedat = null; }
      const { error } = await admin.from('users').update(patch).eq('id', actor);
      if (error) throw error;
      return { ok: true };
    }
    case 'updateCleanerLocation': {
      const actor = authed(); const profile = await userRow(actor); const lat = Number(input.lat), lng = Number(input.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat)>90 || Math.abs(lng)>180) fail(400,'Invalid coordinates.');
      if (profile.role !== 'CLEANER' || !cleanerIdentityAccess(profile) || !profile.cleaneragreementaccepted || profile.status !== 'AVAILABLE' || profile.issuspended || profile.isbanned) fail(403,'Only an approved online cleaner can share availability location.');
      if (!hasCleanerSelfie(profile, actor)) fail(409, 'Take a front-camera selfie for your cleaner profile before going online.');
      const point = `SRID=4326;POINT(${lng} ${lat})`;
      const updatedAt = new Date().toISOString();
      const { data: stillEligible, error } = await admin.from('users').update({ location: { lat, lng }, locationpoint: point, locationupdatedat: updatedAt, updatedat: updatedAt })
        .eq('id', actor).eq('role', 'CLEANER').eq('status', 'AVAILABLE')
        .or('verificationstatus.eq.VERIFIED,and(cleanerkycexceptionat.not.is.null,verificationstatus.neq.REJECTED)')
        .eq('cleaneragreementaccepted', true).eq('issuspended', false).eq('isbanned', false).is('accountdeletedat', null)
        .select('id').maybeSingle();
      if (error) throw error;
      if (!stillEligible) fail(409,'Your cleaner account is no longer online. Location sharing has stopped.');
      await admin.from('jobs').update({cleanerlocation:{lat,lng},cleanerlocationupdatedat:new Date().toISOString()}).eq('cleanerid',actor).in('status',['ASSIGNED','EN_ROUTE','IN_PROGRESS']);
      return { ok: true };
    }
    case 'prepareCleanerLocation': {
      const actor=authed(),profile=await userRow(actor),lat=Number(input.lat),lng=Number(input.lng);
      if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)fail(400,'Invalid coordinates.');
      if(profile.role!=='CLEANER'||!cleanerIdentityAccess(profile)||!profile.cleaneragreementaccepted||profile.issuspended||profile.isbanned||profile.accountdeletedat)fail(403,'Complete cleaner verification and onboarding before going online.');
      if(!hasCleanerSelfie(profile,actor))fail(409,'Take a front-camera selfie for your cleaner profile before going online. Customers will see this photo.');
      const point=`SRID=4326;POINT(${lng} ${lat})`;
      const {error}=await admin.from('users').update({location:{lat,lng},locationpoint:point,locationupdatedat:new Date().toISOString(),updatedat:new Date().toISOString()}).eq('id',actor);
      if(error)throw error;
      return {ok:true};
    }
    case 'updateActiveJobLocation': {
      const actor = authed(); const jobId = text(input.jobId, 80); const lat = Number(input.lat), lng = Number(input.lng);
      if (!jobId || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat)>90 || Math.abs(lng)>180) fail(400,'Invalid job location.');
      const { data: job } = await admin.from('jobs').select('*').eq('id',jobId).maybeSingle();
      if (!job || job.cleanerid !== actor || !['ASSIGNED','EN_ROUTE','IN_PROGRESS'].includes(job.status)) fail(403,'Only the assigned cleaner can share location during an active booking.');
      const { error } = await admin.from('jobs').update({ cleanerlocation: { lat, lng }, cleanerlocationupdatedat: new Date().toISOString() }).eq('id',jobId);
      if (error) throw error;
      return { ok: true };
    }
    case 'addCompletionPhoto': {
      const actor = authed(); const jobId = text(input.jobId, 80), path = text(input.url, 500);
      if (!path.startsWith(`detail-media/job-completion/${jobId}/${actor}/`)) fail(400,'A valid uploaded completion photo is required.');
      // Media uploads go to R2, so confirm the object exists there with a supported
      // image type and size before recording it on the booking.
      try {
        const head = await r2Client().send(new HeadObjectCommand({ Bucket: r2Bucket(), Key: path.slice('detail-media/'.length) }));
        const size = Number(head.ContentLength ?? 0), type = String(head.ContentType ?? '').toLowerCase();
        if (!(size > 0 && size <= 15 * 1024 * 1024) || !['image/jpeg','image/png','image/webp','image/heic'].includes(type)) fail(400, 'Completion photo must be a JPEG, PNG, WebP or HEIC image under 15 MB.');
      } catch (error) {
        if (error instanceof ApiError) throw error;
        fail(404, 'The uploaded photo could not be found. Please try again.');
      }
      const { error } = await admin.rpc('add_completion_photo', { p_job_id: jobId, p_cleaner_id: actor, p_path: path });
      if (error) throw error;
      return { ok: true };
    }
    case 'createFavoriteRebook': {
      const actor = authed();
      await requireActiveMarketplaceAccount(actor);
      const sourceJobId = text(input.sourceJobId, 80);
      const idempotencyKey = requireKey(input.idempotencyKey);
      if (!sourceJobId) fail(400, 'A completed booking is required to rebook.');
      await enforceRateLimit(request, actor, 'create_favorite_rebook', 4, 3600);

      const { data: sourceJob, error: sourceError } = await admin.from('jobs')
        .select('*').eq('id', sourceJobId).eq('customerId', actor).maybeSingle();
      if (sourceError) throw sourceError;
      if (!sourceJob || sourceJob.status !== 'COMPLETED' || !sourceJob.cleanerId) {
        fail(409, 'Only a completed job with an assigned cleaner can be rebooked.');
      }
      const targetPrice = Number(sourceJob.price);
      if (!Number.isFinite(targetPrice) || targetPrice <= 0 || targetPrice > 10000) {
        fail(409, 'This completed job does not have a confirmed price to reuse.');
      }
      const [{ data: cleaner, error: cleanerError }, { data: config, error: configError }, { data: operations, error: operationsError }] = await Promise.all([
        admin.from('users').select('id,displayName,role,verificationStatus,cleanerAgreementAccepted,isSuspended,isBanned,accountDeletedAt').eq('id', sourceJob.cleanerId).maybeSingle(),
        admin.from('configuration').select('value').eq('key', 'beta').maybeSingle(),
        admin.from('configuration').select('value').eq('key', 'operations').maybeSingle(),
      ]);
      if (cleanerError) throw cleanerError;
      if (configError) throw configError;
      if (operationsError) throw operationsError;
      if (!cleaner || cleaner.verificationStatus !== 'VERIFIED'
        || !cleaner.cleanerAgreementAccepted || cleaner.isSuspended || cleaner.isBanned || cleaner.accountDeletedAt) {
        fail(409, 'The previous cleaner is no longer eligible. Start a regular booking to find another cleaner.');
      }
      const switches = operations?.value?.switches ?? {};
      if (config?.value?.bookingEnabled !== true || config?.value?.maintenanceMode === true
        || config?.value?.disableNewBookings === true || switches.maintenance === true || switches.bookingCreation === true) {
        fail(503, 'Bookings are not open in this area yet. Please try again when booking is available.');
      }

      const previousData = sourceJob.data && typeof sourceJob.data === 'object' ? sourceJob.data : {};
      if (!['HOUSE', 'CAR'].includes(sourceJob.category) || !text(sourceJob.serviceType, 120)
        || !sourceJob.checklist || typeof sourceJob.checklist !== 'object'
        || !text(sourceJob.location?.address, 300)) {
        fail(409, 'This completed job no longer has enough details to rebook.');
      }
      const now = new Date();
      const booking = {
        ...previousData,
        customerId: actor,
        customerName: sourceJob.customerName,
        customerPhoto: sourceJob.customerPhoto,
        category: sourceJob.category,
        serviceType: sourceJob.serviceType,
        checklist: sourceJob.checklist,
        description: sourceJob.description ?? '',
        location: sourceJob.location,
        scheduledTime: 'ASAP',
        timePreference: 'ASAP',
        scheduledDateTime: now.toISOString(),
        bookingMode: 'SCHEDULED',
        status: 'PENDING',
        pricingStrategy: 'RECEIVE_BIDS',
        budget: targetPrice,
        biddingExpiresAt: new Date(now.getTime() + 30 * 60_000).toISOString(),
        reminderSent: false,
        photos: Array.isArray(sourceJob.photos) ? sourceJob.photos : [],
        suppliesRequired: sourceJob.suppliesRequired === true,
        suppliesFee: Number(sourceJob.suppliesFee) || 0,
        estimatedDuration: Number(sourceJob.estimatedDuration) || 120,
        isFavoriteRebook: true,
        preferredCleanerId: cleaner.id,
        previousJobId: sourceJob.id,
      };
      const { data: newJobId, error: createError } = await admin.rpc('create_booking', {
        p_actor_id: actor,
        p_idempotency_key: `rebook_${idempotencyKey}`,
        p_booking: booking,
      });
      if (createError) throw createError;
      const { error: markError } = await admin.from('jobs').update({ isFavoriteRebook: true })
        .eq('id', newJobId).eq('customerId', actor).eq('status', 'PENDING');
      if (markError) throw markError;
      const notificationHash = await hash(`favorite-rebook:${actor}:${idempotencyKey}`);
      const notificationId = `${notificationHash.slice(0, 8)}-${notificationHash.slice(8, 12)}-${notificationHash.slice(12, 16)}-${notificationHash.slice(16, 20)}-${notificationHash.slice(20, 32)}`;
      const { data: notification, error: notificationError } = await admin.rpc('create_notification_outbox_with_id', {
        p_notification_id: notificationId,
        p_user_id: cleaner.id,
        p_title: 'Rebooking request',
        p_body: `A customer would like to book you again for the same cleaning. Target budget: $${targetPrice.toFixed(2)}. Review the job and confirm your quote in Detail.`,
        p_type: 'NEW_SCHEDULED_JOB',
        p_job_id: newJobId,
        p_data: { isFavoriteRebook: true, previousJobId: sourceJob.id },
      });
      if (notificationError) throw notificationError;
      if (notification?.hasDeliveries) {
        const schedulerSecret = Deno.env.get('DELIVERY_SCHEDULER_SECRET') || Deno.env.get('CRON_SECRET') || '';
        if (schedulerSecret) {
          try {
            const dispatched = await fetch(`${url}/functions/v1/delivery-worker`, {
              method: 'POST',
              headers: { 'x-scheduler-secret': schedulerSecret, 'content-type': 'application/json' },
              body: '{}',
              signal: AbortSignal.timeout(5000),
            });
            if (!dispatched.ok) console.warn('Rebooking notification deferred to scheduler', dispatched.status);
          } catch (error) {
            console.warn('Rebooking notification deferred to scheduler', String(error));
          }
        }
      }
      return { success: true, jobId: newJobId, cleanerName: cleaner.displayName, targetPrice };
    }
    case 'saveSpecialtyServices': {
      const actor = authed(), profile = await userRow(actor);
      if(!cleanerIdentityAccess(profile)||!profile.cleaneronboardingcomplete) fail(403,'Complete cleaner registration first.');
      await requireActiveMarketplaceAccount(actor);
      const options: Record<string,string[]> = {};
      for (const category of ['LAUNDRY','CARPET']) {
        const values = input.options?.[category];
        options[category] = Array.isArray(values) ? ['ON_SITE','CLEANER','CUSTOMER'].filter(mode=>values.includes(mode)) : [];
      }
      const categories = [...(profile.servicecategories ?? []).filter((category:string)=>!isSpecialty(category)),
        ...Object.keys(options).filter(category=>options[category].length)];
      const {error} = await admin.from('users').update({servicecategories:categories,transport_options:options}).eq('id',actor);
      if(error)throw error;
      return {options};
    }
    case 'getSpecialtyServices': {
      const profile = await userRow(authed());
      return {options:profile.transport_options ?? {}};
    }
    case 'recordBookingHandoff': {
      const actor = authed(), jobId = text(input.jobId,80);
      await requireActiveMarketplaceAccount(actor);
      const {data,error} = await admin.rpc('record_booking_handoff',{p_job_id:jobId,p_cleaner:actor,p_step:input.step});
      if(error)throw error;
      if(data) {
        const {data:job} = await admin.from('jobs').select('customerid').eq('id',jobId).single();
        if(job) await notify(job.customerid,{type:'BOOKING_HANDOFF',title:'Booking handoff recorded',body:input.step==='received'?'Your items were received.':'Your items were returned.',jobId});
      }
      return {success:true};
    }
    case 'createBooking': {
      const actor = authed(); await requireActiveMarketplaceAccount(actor); const key = requireKey(input.idempotencyKey); let booking = input.booking ?? {};
      await enforceRateLimit(request, actor, 'create_booking', 8, 3600);
      const [{data:config,error:configError},{data:operations,error:operationsError}]=await Promise.all([admin.from('configuration').select('value').eq('key','beta').maybeSingle(),admin.from('configuration').select('value').eq('key','operations').maybeSingle()]);
      if(configError)throw configError;if(operationsError)throw operationsError;
      if(config?.value?.bookingEnabled!==true)fail(503,'Bookings are not open in this area yet.');
      if (config?.value?.maintenanceMode || config?.value?.disableNewBookings || operations?.value?.switches?.maintenance===true || operations?.value?.switches?.bookingCreation===true) fail(503,'BOOKINGS_DISABLED');
      const photos = Array.isArray(booking.photos) ? booking.photos.slice(0,6).map((x: unknown) => text(x,500)) : [];
      if (photos.some((path: string) => !path.startsWith(`detail-media/job-photos/${actor}/`))) fail(400,'Invalid booking photo path.');
      if (JSON.stringify(booking.checklist ?? {}).length > 20000 || !booking.checklist || typeof booking.checklist !== 'object') fail(400,'A valid cleaning checklist is required.');
      const budget = Number(booking.budget ?? 0); if (!Number.isFinite(budget) || budget < 0 || budget > 10000) fail(400,'Budget must be between 0 and 10000.');
      const bookingMode = ['INSTANT','SCHEDULED'].includes(String(booking.bookingMode).toUpperCase()) ? String(booking.bookingMode).toUpperCase() : 'SCHEDULED';
      if(bookingMode==='INSTANT'&&config?.value?.instantBookingEnabled!==true)
        fail(503,'Book Now is temporarily unavailable while service pricing and duration are finalized. Schedule a booking to receive cleaner quotes.');
      if (bookingMode==='SCHEDULED' && !isValidScheduledBookingTime(booking.timePreference, booking.scheduledDateTime)) {
        fail(400,'Choose a valid booking time. Custom bookings must be at least 30 minutes from now and within the next 180 days.');
      }
      const customer = await userRow(actor);
      if(!customer.isreviewaccount && !validProfileName(customer.displayname)) fail(409,'Update your real name in Profile before booking.');
      booking = {...booking,customerName:customer.displayname};
      if (isSpecialty(booking.category)) {
        if(config?.value?.specialtyServicesEnabled!==true) fail(409,'This service is not available yet.');
        if(bookingMode!=='SCHEDULED') fail(400,'Request quotes for this service.');
        const scope = booking.checklist;
        const quantity = Number(scope.quantity);
        if(scope.category!==booking.category || !Number.isInteger(quantity) || quantity<1 || quantity>100
          || !['ON_SITE','CLEANER','CUSTOMER'].includes(scope.transport)
          || (booking.category==='CARPET' && (!['Fitted carpet','Removable rug'].includes(scope.itemType)
          || !['Small','Medium','Large'].includes(scope.size) || !['Light','Normal','Heavy'].includes(scope.condition)
          || (scope.itemType==='Fitted carpet' && scope.transport!=='ON_SITE')))
          || (booking.category==='LAUNDRY' && (!Array.isArray(scope.tasks) || !scope.tasks.length
          || scope.tasks.some((task:unknown)=>!['Wash','Dry','Fold','Iron'].includes(String(task)))))) fail(400,'Complete the service details and choose a transport option.');
        booking={...booking,serviceType:booking.category==='LAUNDRY'?'Laundry':'Carpet Cleaning'};
      }
      const suppliesRequired = booking.suppliesRequired === true;
      const suppliesFee = 0;
      const prices: Record<string,number> = { BASIC_HOUSE:10,SPECIFIC_ROOM:15,STANDARD_HOUSE:35,DEEP_HOUSE:80,EXTERIOR_WASH:3,FULL_CAR:12,DEEP_DETAIL:65 };
      const basePrice=prices[text(booking.serviceId,40)];
      if(bookingMode==='INSTANT'&&!basePrice)fail(400,'Choose a supported fixed-price service for Book Now.');
      const serviceMode=booking.category==='CAR'?(booking.serviceMode==='VISIT_WASH'?'VISIT_WASH':'MOBILE'):'MOBILE';
      let washSite: Json|null=null;
      if(serviceMode==='VISIT_WASH') {
        if(bookingMode==='INSTANT')fail(400,'Visit a wash bookings currently use scheduled cleaner quotes.');
        const washSiteId=text(booking.washSiteId,80);
        if(!washSiteId)fail(400,'Choose a published car wash location.');
        const {data:siteRows,error:siteError}=await admin.rpc('get_car_wash_site',{p_id:washSiteId});
        if(siteError)throw siteError;const site=siteRows?.[0];if(!site||!site.enabled)fail(404,'That wash location is no longer available. Choose another location.');
        const {data:owner,error:ownerError}=await admin.from('users').select('id,photourl,cleanerselfieat,role,verificationstatus,cleaneragreementaccepted,cleaneronboardingcomplete,issuspended,isbanned,accountdeletedat,servicecategories').eq('id',site.cleaner_id).maybeSingle();
        if(ownerError)throw ownerError;
        if(!owner||owner.role!=='CLEANER'||!cleanerIdentityAccess(owner)||!owner.cleaneragreementaccepted||!owner.cleaneronboardingcomplete||owner.issuspended||owner.isbanned||owner.accountdeletedat||(owner.servicecategories??[]).indexOf('CAR')<0||!hasCleanerSelfie(owner,site.cleaner_id))fail(409,'That wash cannot accept bookings right now. Choose another location.');
        washSite={id:site.id,cleanerId:site.cleaner_id,name:site.name,address:site.address,lat:Number(site.lat),lng:Number(site.lng)};
        const arrivalMinutes=Math.round(Number(booking.customerArrivalMinutes));
        booking={...booking,customerArrivalMinutes:Number.isFinite(arrivalMinutes)&&arrivalMinutes>=5&&arrivalMinutes<=120?arrivalMinutes:30,serviceMode,washSiteId:site.id,washSiteCleanerId:site.cleaner_id,washSiteName:site.name,location:{lat:Number(site.lat),lng:Number(site.lng),address:site.address}};
      } else booking={...booking,serviceMode};
      const latitude=Number(booking.location?.lat),longitude=Number(booking.location?.lng);
      if(!Number.isFinite(latitude)||!Number.isFinite(longitude)||Math.abs(latitude)>90||Math.abs(longitude)>180||(latitude===0&&longitude===0))
        fail(400,'A mappable job location is required. Use the location button or enter a more specific address.');
      // Direct request to one chosen cleaner (tapped in Favorites or Find a cleaner). Only the server sets
      // the targeting fields; anything the client sent under these names is discarded first.
      const requestedCleanerId=text(booking.preferredCleanerId,80);
      booking={...booking};delete booking.isFavoriteRebook;delete booking.preferredCleanerId;delete booking.previousJobId;
      let directCleaner:Json|null=null;
      if(requestedCleanerId){
        if(bookingMode!=='SCHEDULED'||serviceMode==='VISIT_WASH')fail(400,'A request to a specific cleaner must be a quote request.');
        const {data:target,error:targetError}=await admin.from('users').select('id,displayname,photourl,cleanerselfieat,role,verificationstatus,cleaneragreementaccepted,cleaneronboardingcomplete,issuspended,isbanned,accountdeletedat,servicecategories,transport_options,isreviewaccount').eq('id',requestedCleanerId).maybeSingle();
        if(targetError)throw targetError;
        const {data:me,error:meError}=await admin.from('users').select('isreviewaccount').eq('id',actor).maybeSingle();
        if(meError)throw meError;
        const sameSandbox=(target?.isreviewaccount===true)===(me?.isreviewaccount===true);
        const categories:string[]=target?.servicecategories??[];
        if(!target||!sameSandbox||(target.id===actor&&me?.isreviewaccount!==true)||!cleanerIdentityAccess(target)||!target.cleaneragreementaccepted||!target.cleaneronboardingcomplete||target.issuspended||target.isbanned||target.accountdeletedat||!hasCleanerSelfie(target,String(target.id)))
          fail(409,'This cleaner cannot take requests right now. Choose another cleaner or request any nearby cleaner.');
        if(!supportsSpecialty(target,booking)||(categories.length&&!categories.includes(String(booking.category))))fail(409,`${target.displayname||'This cleaner'} does not offer ${String(booking.category).toLowerCase()} cleaning. Choose another service or cleaner.`);
        directCleaner=target;
        booking={...booking,isFavoriteRebook:true,preferredCleanerId:target.id,directRequest:true};
      }
      const { data: jobId, error } = await admin.rpc('create_booking', { p_actor_id: actor, p_idempotency_key: key, p_booking: { ...booking, bookingMode, suppliesRequired, suppliesFee, price:bookingMode==='INSTANT'?basePrice+suppliesFee:null, budget:bookingMode==='INSTANT'?basePrice+suppliesFee:booking.budget, photos } });
      if (error) throw error;
      if (bookingMode === 'INSTANT') {
        const { data: candidates, error: matchError } = await admin.rpc('search_instant_cleaners', { p_job_id: jobId, p_actor_id: actor, p_limit: 20 });
        if (matchError) throw matchError;
        const instantReviewIds = await reviewAccountIds(), instantAsReview = instantReviewIds.has(actor);
        const pairedCandidates = (candidates ?? []).filter((candidate: Json) => instantReviewIds.has(String(candidate.cleaner_id)) === instantAsReview);
        const cleanerIds = pairedCandidates.map((candidate: Json) => candidate.cleaner_id);
        const distances = pairedCandidates.map((candidate: Json) => Number(candidate.distance_meters)||0);
        const { error: offerError } = await admin.rpc('create_instant_offers', { p_job_id: jobId, p_actor_id: actor, p_cleaner_ids: cleanerIds, p_distances:distances, p_expires_at: new Date(Date.now()+3*60*1000).toISOString() });
        if (offerError) throw offerError;
        await Promise.all(cleanerIds.map((cleanerId: string) => notify(cleanerId, { type:'INSTANT_BOOKING_OFFER', title:'Nearby cleaning request', body:`A ${booking.serviceType || 'cleaning'} request is available nearby. Open Detail to respond.`, jobId })));
        return { success:true, jobId, matchedCleaners:cleanerIds.length };
      }
      if(serviceMode==='VISIT_WASH'&&washSite) {
        const cleanerId=String(washSite.cleanerId);
        await notify(cleanerId,{type:'NEW_SCHEDULED_JOB',title:'Car wash booking request',body:`A customer requested ${String(washSite.name)}. Review the vehicle and send a quote in Detail.`,jobId});
        return {success:true,jobId,notifiedCleaners:1};
      }
      if(directCleaner){
        // Only the chosen cleaner sees this booking (nearby_open_job_ids honours preferredCleanerId), and they are
        // alerted whether or not they are online right now.
        const {error:markError}=await admin.from('jobs').update({isfavoriterebook:true}).eq('id',jobId).eq('customerid',actor).eq('status','PENDING');
        if(markError)throw markError;
        await notify(String(directCleaner.id),{type:'NEW_SCHEDULED_JOB',title:'A customer requested you',body:`${String(booking.serviceType||'A cleaning')} request sent directly to you. Review the job and send your quote in Detail.`,jobId,data:{directRequest:true}});
        return {success:true,jobId,notifiedCleaners:1,directRequest:true};
      }
      const {data:scheduledNotices,error:noticeError}=await admin.rpc('notify_scheduled_job_cleaners',{p_job_id:jobId,p_customer_id:actor,p_limit:20});
      if(noticeError)throw noticeError;
      if(Number(scheduledNotices??0)>0)await dispatchDeliveriesNow();
      return { success: true, jobId, notifiedCleaners:Number(scheduledNotices??0) };
    }
    case 'refreshInstantMatching': {
      const actor=authed(),jobId=text(input.jobId,80);await requireActiveMarketplaceAccount(actor);await enforceRateLimit(request,actor,'instant_match_refresh',12,300);
      const {data:job,error:jobError}=await admin.from('jobs').select('id,category,bookingmode,status,matchexpiresat').eq('id',jobId).eq('customerid',actor).maybeSingle();
      if(jobError)throw jobError;if(!job||job.bookingmode!=='INSTANT'||job.status!=='PENDING')fail(409,'This instant request is no longer matching.');
      if(job.matchexpiresat&&Date.parse(job.matchexpiresat)<=Date.now())return {matchedCleaners:0,expired:true};
      const {data:existingBids,error:bidError}=await admin.from('bids').select('id').eq('jobid',jobId).in('status',['PENDING','COUNTERED','ACCEPTED']).limit(1);if(bidError)throw bidError;
      if(existingBids?.length)return {matchedCleaners:0,customerActionRequired:true};
      const {data:candidates,error}=await admin.rpc('search_instant_cleaners',{p_job_id:jobId,p_actor_id:actor,p_limit:20});if(error)throw error;
      const refreshReviewIds=await reviewAccountIds(),refreshAsReview=refreshReviewIds.has(actor);
      const pairedRefresh=(candidates??[]).filter((candidate:Json)=>refreshReviewIds.has(String(candidate.cleaner_id))===refreshAsReview);
      const candidateIds=pairedRefresh.map((candidate:Json)=>candidate.cleaner_id);
      if(!candidateIds.length)return {matchedCleaners:0,expired:false};
      const {data:activeOffers,error:offerReadError}=await admin.from('instantoffers').select('cleanerid').eq('jobid',jobId).eq('status','OFFERED').gt('expiresat',new Date().toISOString()).in('cleanerid',candidateIds);if(offerReadError)throw offerReadError;
      const alreadyOffered=new Set((activeOffers??[]).map(item=>item.cleanerid));
      const fresh=pairedRefresh.filter((candidate:Json)=>!alreadyOffered.has(candidate.cleaner_id));
      if(fresh.length){
        const matchingExpiry=Date.parse(job.matchexpiresat||'');
        const offerExpiry=Math.min(Date.now()+3*60*1000,Number.isFinite(matchingExpiry)?matchingExpiry:Date.now()+3*60*1000);
        const {error:createError}=await admin.rpc('create_instant_offers',{p_job_id:jobId,p_actor_id:actor,p_cleaner_ids:fresh.map((item:Json)=>item.cleaner_id),p_distances:fresh.map((item:Json)=>Number(item.distance_meters)||0),p_expires_at:new Date(offerExpiry).toISOString()});if(createError)throw createError;
        await Promise.all(fresh.map((item:Json)=>notify(item.cleaner_id,{type:'INSTANT_BOOKING_OFFER',title:'Nearby cleaning request',body:`A ${job.category==='CAR'?'car':'house'} cleaning request is available nearby. Open Detail to respond.`,jobId})));
      }
      return {matchedCleaners:fresh.length,expired:false};
    }
    case 'listInstantOffers': {
      const actor=authed();
      const {data:offers,error}=await admin.from('instantoffers').select('*').eq('cleanerid',actor).eq('status','OFFERED').gt('expiresat',new Date().toISOString()).order('createdat',{ascending:false}).limit(20);
      if(error)throw error;
      const rows=await Promise.all((offers??[]).map(async offer=>{
        const {data:job}=await admin.from('jobs').select('id,category,servicetype,price,budget,estimatedduration,suppliesrequired,suppliesfee,checklist').eq('id',offer.jobid).maybeSingle();
        return job?{offerId:offer.id,jobId:job.id,category:job.category,serviceType:job.servicetype,price:Number(job.price??job.budget??0),estimatedEarnings:Math.round(Number(job.price??job.budget??0)*0.9*100)/100,estimatedDuration:job.estimatedduration,suppliesRequired:job.suppliesrequired,suppliesFee:job.suppliesfee,distanceKm:offer.distancemeters===null?null:Math.round(offer.distancemeters/100)/10,expiresAt:offer.expiresat,checklist:job.checklist}:null;
      }));
      return {offers:rows.filter(Boolean)};
    }
    case 'transitionBooking': {
      const actor = authed(); const jobId = text(input.jobId,80); const state = text(input.newState,30); const key = requireKey(input.idempotencyKey);
      const { data: job } = await admin.from('jobs').select('*').eq('id',jobId).maybeSingle();
      if (!job) fail(404,'Booking not found.');
      if (!['EN_ROUTE','IN_PROGRESS'].includes(state) || job.cleanerid !== actor) fail(403,'Only the assigned cleaner can update this booking stage.');
      if(state==='IN_PROGRESS' && isSpecialty(job.category) && job.checklist?.transport!=='ON_SITE' && !job.data?.handoff?.received) fail(409,'Record receipt of the items before starting work.');
      if (job.paymentmethod === 'PAYNOW' && !['ESCROWED','DELIVERED','PAID'].includes(job.paymentstatus)) fail(409,'Wait for Paynow to confirm BuySafe is holding the booking payment.');
      const { data, error } = await admin.rpc('transition_booking', { p_job_id: jobId, p_actor_id: actor, p_new_status: state, p_idempotency_key: key, p_reason: text(input.reason,500) || null });
      if (error) throw error;
      const recipient = job.customerid;
      const atWash = job.data?.serviceMode === 'VISIT_WASH';
      if (recipient && recipient !== actor) await notify(recipient,{ type: state, title: state === 'EN_ROUTE' ? (atWash ? 'The car wash is ready for you' : 'Your cleaner is on the way') : (atWash ? 'Your car wash has started' : 'Your cleaning has started'), body: state === 'EN_ROUTE' ? (atWash ? `${job.data?.washSiteName || 'The car wash'} is expecting you. Open Detail for driving directions.` : 'Your cleaner is travelling to your booking. Open Detail to follow their progress.') : (atWash ? 'Your car is being washed.' : 'Your cleaner has started the job.'), jobId });
      return { success: true, state: data.status };
    }
    case 'respondInstantOffer': {
      const actor=authed(), offerId=text(input.offerId,80), accept=input.accept===true, key=requireKey(input.idempotencyKey);
      if (accept) await requireActiveMarketplaceAccount(actor);
      const {data,error}=await admin.rpc('respond_instant_offer',{p_offer_id:offerId,p_actor_id:actor,p_accept:accept,p_idempotency_key:key});
      if(error)throw error;
      if(data?.status==='CUSTOMER_ACTION_REQUIRED'&&data.customerId)await notify(data.customerId,{type:'INSTANT_BOOKING_ACCEPTED',title:'Cleaner accepted your request',body:'Review the fixed-price offer and choose your payment method to confirm the booking.',jobId:data.jobId});
      return data;
    }
    case 'markBookingArrived': {
      const actor=authed(),jobId=text(input.jobId,80),key=requireKey(input.idempotencyKey),latitude=Number(input.latitude),longitude=Number(input.longitude);
      if(!Number.isFinite(latitude)||!Number.isFinite(longitude)||Math.abs(latitude)>90||Math.abs(longitude)>180)fail(400,'A current location is required to record arrival.');
      const {data,error}=await admin.rpc('mark_booking_arrived',{p_job_id:jobId,p_actor_id:actor,p_idempotency_key:key,p_latitude:latitude,p_longitude:longitude});
      if(error)throw error;
      const {data:job}=await admin.from('jobs').select('customerid,data').eq('id',jobId).maybeSingle();
      const atWash=job?.data?.serviceMode==='VISIT_WASH';
      if(job?.customerid)await notify(job.customerid,{type:'CLEANER_ARRIVED',title:atWash?'You are checked in':'Your cleaner has arrived',body:atWash?'The car wash recorded your arrival.':'Your cleaner recorded arrival at the booking location.',jobId});
      return {success:true,arrivalAt:data};
    }
    case 'respondToCompletion': {
      const actor=authed(), jobId=text(input.jobId,80), response=text(input.response,20).toUpperCase(), reason=text(input.reason,1000);
      if(response==='DISPUTED'&&reason.length<5)fail(400,'Please describe the issue so support can review it.');
      const {data,error}=await admin.rpc('complete_booking_customer_response',{p_job_id:jobId,p_actor_id:actor,p_response:response,p_reason:reason});
      if(error)throw error;
      const {data:job}=await admin.from('jobs').select('cleanerid').eq('id',jobId).maybeSingle();
      if(job?.cleanerid)await notify(job.cleanerid,{type:response==='DISPUTED'?'COMPLETION_DISPUTED':'COMPLETION_CONFIRMED',title:response==='DISPUTED'?'Completion needs review':'Customer confirmed completion',body:response==='DISPUTED'?'The customer reported an issue. Detail support will review it.':'The customer confirmed your completed booking.',jobId});
      return data;
    }
    case 'cancelBooking': {
      const actor = authed(); const jobId = text(input.jobId,80); const reason = text(input.reason,500); const key = requireKey(input.idempotencyKey);
      if (!reason) fail(400,'A cancellation reason is required.');
      const { data: job } = await admin.from('jobs').select('*').eq('id',jobId).maybeSingle();
      if (!job || ![job.customerid,job.cleanerid].includes(actor)) fail(403,'Not a booking participant.');
      if(job.paymentmethod==='PAYNOW'&&['PENDING','ESCROWED','DELIVERED','PAID','DISPUTED'].includes(job.paymentstatus)){
        const caseId=`cancel_request_${key}`;
        const {error:caseError}=await admin.from('supportcases').upsert({id:caseId,jobid:jobId,customerid:job.customerid,cleanerid:job.cleanerid,reason:`Cancellation and Paynow refund review requested: ${reason}`,status:'OPEN',data:{type:'CANCELLATION_REQUEST',reporterId:actor,paymentStatus:job.paymentstatus}},{onConflict:'id'});if(caseError)throw caseError;
        await notify(job.customerid,{type:'CANCELLATION_REVIEW',title:'Cancellation review opened',body:'Support will review the Paynow BuySafe payment before cancelling the booking.',jobId});
        return {success:true,refund:{status:'REVIEW_REQUIRED',caseId}};
      }
      const { data, error } = await admin.rpc('cancel_booking',{p_job_id:jobId,p_actor_id:actor,p_reason:reason,p_idempotency_key:key});
      if (error) throw error;
      if(data?.status==='REVIEW_REQUIRED'){
        const other=actor===job.customerid?job.cleanerid:job.customerid;
        if(other)await notify(other,{type:'CANCELLATION_REVIEW',title:'Cancellation needs review',body:'A cancellation was requested after arrival or work began. Support will review it before closing the booking.',jobId});
      }
      return { success:true, refund:data };
    }
    case 'rescheduleBooking': {
      const actor=authed(),jobId=text(input.jobId,80),scheduledDateTime=text(input.scheduledDateTime,80),key=requireKey(input.idempotencyKey),nextAt=Date.parse(scheduledDateTime);
      if(!Number.isFinite(nextAt)||nextAt<Date.now()+2*60*60*1000||nextAt>Date.now()+180*24*60*60*1000)fail(400,'Choose a date at least two hours from now and within the next 180 days.');
      const {data:job,error}=await admin.from('jobs').select('*').eq('id',jobId).maybeSingle();if(error)throw error;
      if(!job||![job.customerid,job.cleanerid].includes(actor))fail(403,'Only a booking participant can reschedule.');
      if(!['PENDING','CONFIRMED','ASSIGNED'].includes(job.status)||Number.isFinite(Date.parse(job.scheduleddatetime??''))&&Date.parse(job.scheduleddatetime)<Date.now()+2*60*60*1000)fail(409,'This booking is too close to its start time or has already begun. Contact support for help.');
      const iso=new Date(nextAt).toISOString();const {data:proposal,error:proposalError}=await admin.rpc('propose_booking_reschedule',{p_job_id:jobId,p_actor_id:actor,p_scheduled_at:iso,p_idempotency_key:key});if(proposalError)throw proposalError;
      return {success:true,proposalId:proposal.id,proposedDateTime:proposal.proposedDateTime,expiresAt:proposal.expiresAt};
    }
    case 'respondRescheduleProposal': {
      const actor=authed(),jobId=text(input.jobId,80),key=requireKey(input.idempotencyKey);
      if(typeof input.accept!=='boolean')fail(400,'Choose whether to accept the proposed booking time.');
      const {data,error}=await admin.rpc('respond_booking_reschedule',{p_job_id:jobId,p_actor_id:actor,p_accept:input.accept,p_idempotency_key:key});
      if(error)throw error;
      return {success:true,...data};
    }
    case 'completeBooking': {
      const actor = authed(); const jobId = text(input.jobId,80); const key = requireKey(input.idempotencyKey);
      const { data: job } = await admin.from('jobs').select('*').eq('id',jobId).maybeSingle();
      if (!job || job.cleanerid !== actor) fail(403,'Only the assigned cleaner can complete this booking.');
      if (isSpecialty(job.category) && job.checklist?.transport!=='ON_SITE' && !job.data?.handoff?.returned) fail(409,'Record the return or collection before marking work complete.');
      if (!Array.isArray(job.completionphotos) || job.completionphotos.length < 1) fail(409,'Add at least one completion photo before submitting the finished booking.');
      const { error } = await admin.rpc('transition_booking',{p_job_id:jobId,p_actor_id:actor,p_new_status:'COMPLETED',p_idempotency_key:key,p_reason:null});
      if (error) throw error;
      await notify(job.customerid,{type:'COMPLETED',title:'Your cleaner has finished',body:'Check the completion photos, then confirm the work and rate your cleaner, or report a problem. Pay your cleaner the way you agreed.',jobId});
      return { success:true };
    }
    case 'submitBid': {
      const actor = authed(); const jobId = text(input.jobId,80); const bidPrice=round2(Number(input.bidPrice)); let eta=Number(input.estimatedArrival);
      await enforceRateLimit(request,actor,'submit_bid',20,3600);
      if (!jobId || !Number.isFinite(bidPrice) || bidPrice < 1 || bidPrice > 10000) fail(400,'A valid job and bid amount are required.');
      const [profileResult,jobResult] = await Promise.all([admin.from('users').select('*').eq('id',actor).single(),admin.from('jobs').select('*').eq('id',jobId).single()]);
      if (profileResult.error || jobResult.error) fail(404,'Job or cleaner not found.');
      const profile=profileResult.data, job=jobResult.data;
      if(!profile.isreviewaccount && !validProfileName(profile.displayname)) fail(409,'Update your real name in Profile before bidding.');
      if(!supportsSpecialty(profile,job)) fail(403,'Enable this service and transport option in your cleaner profile before bidding.');
      // Car-wash visit: the customer chose when they will arrive; the cleaner accepts that time.
      if (job.data?.serviceMode==='VISIT_WASH' && Number.isInteger(Number(job.data?.customerArrivalMinutes))) eta=Number(job.data.customerArrivalMinutes);
      if (!Number.isInteger(eta) || eta < 1 || eta > 120) fail(400,'Choose an arrival estimate between 1 and 120 minutes.');
      if (profile.role!=='CLEANER' || !cleanerIdentityAccess(profile) || !profile.cleaneragreementaccepted || !profile.cleaneronboardingcomplete || profile.issuspended || profile.isbanned || profile.accountdeletedat || Number(profile.balance)<0) fail(403,'Complete cleaner verification and resolve any outstanding commission before bidding.');
      if ((await reviewAccountIds()).has(String(job.customerid)) !== (profile.isreviewaccount===true)) fail(404,'This booking is no longer available.');
      if (String(job.data?.isFavoriteRebook)==='true' && job.data?.preferredCleanerId && job.data.preferredCleanerId!==actor) fail(404,'This booking was sent to another cleaner.');
      if (!hasCleanerSelfie(profile, actor)) fail(409,'Take a front-camera selfie for your cleaner profile before bidding. Customers will see this photo.');
      if (!user?.phone_confirmed_at || !user?.phone || String(profile.phone ?? '').replace(/\D/g, '') !== user.phone.replace(/\D/g, '')) fail(409, 'Verify your phone number in cleaner registration before bidding.');
      const commissionReserve = round2(bidPrice * 0.10);
      const commissionBalance = Math.max(0, Number(profile.commissionbalance) || 0);
      const commissionOwed = Math.max(0, Number(profile.commissionowed) || 0);
      const commissionShortfall = Math.max(0, commissionOwed, commissionOwed + commissionReserve - commissionBalance);
      if (commissionShortfall > 0) {
        const suggestedTopup = Math.max(1, round2(commissionShortfall));
        fail(402, `PREPAID_TOPUP_REQUIRED:${suggestedTopup.toFixed(2)}`);
      }
      const {data:operations}=await admin.from('configuration').select('value').eq('key','operations').maybeSingle();
      if(operations?.value?.switches?.maintenance===true||operations?.value?.switches?.bidAcceptance===true)fail(503,'Cleaner bidding is temporarily paused.');
      // Real accounts cannot quote on their own booking; a review (sandbox) account may, so one reviewer can test both sides.
      if (job.customerid===actor && profile.isreviewaccount!==true) fail(409,'You cannot quote on your own booking.');
      if (job.status!=='PENDING' || job.bookingmode==='INSTANT' || (job.biddingexpiresat && new Date(job.biddingexpiresat).getTime()<Date.now())) fail(409,'This booking is not accepting cleaner bids.');
      const { data, error } = await admin.rpc('submit_bid_secure',{p_job_id:jobId,p_cleaner_id:actor,p_bid_price:bidPrice,p_estimated_arrival:eta,p_message:text(input.message,500)});
      if(error?.message?.includes('active quote'))fail(409,'You already have an active quote for this booking.');
      if (error) throw error;
      await notify(job.customerid,{type:'NEW_BID',title:'New cleaner quote',body:`${profile.displayname || 'A cleaner'} sent a quote for your booking.`,jobId});
      return {success:true,bidId:data};
    }
    case 'rejectBid': {
      const actor=authed(),jobId=text(input.jobId,80),bidId=text(input.bidId,80);
      const {error}=await admin.rpc('reject_bid_secure',{p_job_id:jobId,p_bid_id:bidId,p_customer_id:actor});
      if(error) throw error; return {success:true};
    }
    case 'increaseJobBudget': {
      const actor=authed(); const jobId=text(input.jobId,80); const value=round2(Number(input.newBudget));
      await requireActiveMarketplaceAccount(actor);
      if(!Number.isFinite(value)||value<=0||value>10000)fail(400,'Enter a budget between 0 and 10000.');
      const {data:job}=await admin.from('jobs').select('customerid,status,budget').eq('id',jobId).maybeSingle();
      if(!job||job.customerid!==actor) fail(403,'Only the customer can change the budget.');
      if(job.status!=='PENDING'||value<=Number(job.budget||0)||value<=0) fail(409,'A higher budget can only be set while the booking is open.');
      const expires=new Date(Date.now()+30*60*1000).toISOString();
      const [a,b]=await Promise.all([admin.from('jobs').update({budget:value,biddingexpiresat:expires}).eq('id',jobId),admin.from('openjobs').update({budget:value,biddingexpiresat:expires}).eq('jobid',jobId)]);
      if(a.error)throw a.error; if(b.error)throw b.error; return {success:true};
    }
    case 'acceptBid': {
      const actor=authed(); const jobId=text(input.jobId,80), bidId=text(input.bidId,80), method=text(input.paymentMethod,20).toUpperCase(), key=requireKey(input.idempotencyKey);
      await requireActiveMarketplaceAccount(actor);
      await enforceRateLimit(request,actor,'accept_bid',10,3600);
      const {data:booking,error:bookingError}=await admin.from('jobs').select('customerid').eq('id',jobId).maybeSingle();
      if(bookingError)throw bookingError;
      if(!booking||booking.customerid!==actor)fail(403,'Only the customer can accept a quote.');
      const {data:operations,error:operationsError}=await admin.from('configuration').select('value').eq('key','operations').maybeSingle();
      if(operationsError)throw operationsError;
      if(operations?.value?.switches?.maintenance===true||operations?.value?.switches?.bidAcceptance===true)fail(503,'Booking acceptance is temporarily paused. Please try again later.');
      if(!['PAYNOW','WALLET','CASH','ECOCASH','INNBUCKS','DIRECT_OFFLINE'].includes(method))fail(400,'Unsupported payment method.');
      // Booking payments stay between customer and cleaner for now. Paynow is
      // used for commission-credit top-ups, not BuySafe/customer checkout.
      const acceptedMethod='DIRECT_OFFLINE';
      const {data,error}=await admin.rpc('accept_bid',{p_actor_id:actor,p_job_id:jobId,p_bid_id:bidId,p_payment_method:acceptedMethod,p_idempotency_key:key});
      if(error){
        const message=String(error.message??'');
        if(/profile selfie/i.test(message))fail(409,'The cleaner needs to update their profile selfie before you can accept this quote.');
        if(/commission balance is insufficient|prepaid commission is too low/i.test(message))fail(409,'The cleaner needs to top up their prepaid commission before you can accept this quote.');
        if(/pay any outstanding commission/i.test(message))fail(409,'This cleaner cannot accept another booking right now. Choose another quote or ask them to contact support.');
        if(/JOB_UNAVAILABLE|job is not available/i.test(message))fail(409,'This booking has already been accepted or is no longer available. Refresh the offers.');
        if(/BID_UNAVAILABLE|bid is not available/i.test(message))fail(409,'This quote is no longer available. Refresh the offers and choose another quote.');
        if(/OWN_QUOTE/.test(message))fail(409,'You cannot accept a quote from your own account. Use a separate customer account to test bookings.');
        if(/Cleaner is not eligible/i.test(message))fail(409,'This cleaner is not currently approved to accept bookings. Choose another quote.');
        if(/idempotency key is already bound/i.test(message))fail(409,'This quote acceptance was already used for another action. Refresh the offers and try again.');
        if(/bid not found/i.test(message))fail(404,'This quote is no longer available. Refresh the offers.');
        if(/job not found/i.test(message))fail(404,'This booking could not be found. Refresh the offers.');
        if(error.code==='P0001'||error.code==='23505'){
          console.warn('Quote acceptance was rejected by the booking database',error.code,message.slice(0,180));
          fail(409,'The quote could not be accepted. It may have been accepted already or become unavailable. Refresh the offers and try again.');
        }
        console.error('Quote acceptance database request failed',error.code??'unknown');
        throw error;
      }
      const cleanerNotice=`The customer accepted your quote. Detail deducted $${Number(data.commissionReserved ?? 0).toFixed(2)} from your prepaid commission credit. Arrange the job payment directly with the customer.`;
      if(data.cleanerId&&!data.replayed)await notify(data.cleanerId,{type:'BID_ACCEPTED',title:'Quote accepted',body:cleanerNotice,jobId});
      if(!data.replayed)await notify(actor,{type:'BID_ACCEPTED',title:'Booking confirmed',body:'You accepted your cleaner’s quote. Message them to arrange the booking and payment directly.',jobId});
      return data;
    }
    case 'listEcoCashWalletPayments': {
      const actor = authed();
      const offset = Number(input.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) fail(400, 'Invalid payment history page.');
      const verificationOnly = input.verificationOnly === true;
      let query = admin.from('payments')
        .select('reference,amount,status,wallet_attempt_status,providerstatus,createdat,pollurl')
        .eq('customerid', actor).is('jobid', null).eq('provider', 'PAYNOW')
        .eq('data->>type', 'wallet_topup').eq('data->>channel', 'ECOCASH');
      if (verificationOnly) query = query.eq('currency', 'USD').eq('data->>purpose', 'VERIFICATION');
      const { data, error } = await query.order('createdat', { ascending: false }).order('id', { ascending: false })
        .range(offset, offset + 24);
      if (error) throw error;
      return {
        payments: (data ?? []).map(payment => ({
          referenceNumber: payment.reference,
          amount: Number(payment.amount),
          status: payment.wallet_attempt_status ?? payment.status,
          providerStatus: payment.providerstatus,
          createdAt: payment.createdat,
          canCheck: Boolean(payment.pollurl),
          canRecheck: Boolean(payment.pollurl) && walletTopupPollMode(payment.status, payment.wallet_attempt_status ?? payment.status, true) === 'confirm-paid',
        })),
        nextOffset: data?.length === 25 ? offset + 25 : null,
      };
    }
    case 'getCleanerEarningsSummary': {
      const actor = authed();
      const profile = await requireActiveMarketplaceAccount(actor);
      if (profile.role !== 'CLEANER') fail(403, 'Switch to Cleaner to view your earnings.');
      const pageSize = 500;
      let offset = 0;
      let totalEarnings = 0;
      let completedJobs = 0;
      while (true) {
        const { data, error } = await admin.from('jobs').select('earnings')
          .eq('cleanerid', actor).eq('status', 'COMPLETED').not('earnings', 'is', null)
          .order('id', { ascending: true }).range(offset, offset + pageSize - 1);
        if (error) throw error;
        for (const row of data ?? []) {
          const earnings = row.earnings as Json | null;
          if (!earnings || earnings.finalized !== true) continue;
          const gross = Number(earnings.gross ?? NaN);
          const commission = Number(earnings.commission ?? NaN);
          const net = Number(earnings.net ?? NaN);
          const amount = Number.isFinite(net) ? net : Number.isFinite(gross) && Number.isFinite(commission) ? gross - commission : NaN;
          if (!Number.isFinite(amount) || amount < 0) continue;
          totalEarnings += amount;
          completedJobs += 1;
        }
        if ((data?.length ?? 0) < pageSize) break;
        offset += pageSize;
      }
      return { totalEarnings: round2(totalEarnings), completedJobs };
    }
    case 'cancelEcoCashWalletPayment': {
      const actor = authed();
      const reference = text(input.referenceNumber, 160);
      const { data: status, error } = await admin.rpc('cancel_ecocash_wallet_attempt', {
        p_actor: actor, p_reference: reference,
      });
      if (error) throw error;
      if (!status) fail(404, 'Wallet payment not found.');
      return { status };
    }
    case 'refreshPaynowWalletTopup': {
      const actor=authed(), reference=text(input.referenceNumber,160);await enforceRateLimit(request,actor,'wallet_topup_refresh',12,300);
      const {data:payment,error}=await admin.from('payments')
        .select('reference,status,wallet_attempt_status,pollurl,amount,currency,data')
        .eq('reference',reference).eq('customerid',actor).is('jobid',null)
        .eq('provider','PAYNOW').eq('data->>type','wallet_topup').maybeSingle();
      if(error)throw error;
      if(!payment)fail(404,'Wallet payment not found.');
      const explicit = input.recheck === true;
      if(explicit && (payment.data?.channel !== 'ECOCASH' || payment.currency !== 'USD')) fail(404,'EcoCash wallet payment not found.');
      const status = payment.wallet_attempt_status ?? payment.status;
      const mode = walletTopupPollMode(payment.status, status, explicit);
      if (mode === 'none') return {success:true,status};
      if (!payment.pollurl) {
        if (explicit) fail(409,'No Paynow status link is available. If you were charged, contact support with your payment reference. Do not pay again.');
        return {success:true,status};
      }
      let result:Awaited<ReturnType<typeof pollPaynowStatus>>;
      try { result=await pollPaynowStatus(paynowClient(), payment.pollurl, paynowFetch); }
      catch { fail(502,'Could not check Paynow right now. No new charge was started.'); }
      if(result.reference!==reference || result.amount!==Number(payment.amount))fail(502,'Paynow did not return the expected payment reference and amount. No wallet credit was applied.');
      if (mode === 'confirm-paid') {
        const confirmed = await reconcileConfirmedWalletTopup(payment,result,applyPaynowStatus);
        if (confirmed.status === 'PAID') return {success:true,status:'PAID'};
        // Don't revive a dismissed local attempt for a non-final response.
        if (!['CANCELLED','FAILED','REFUNDED'].includes(confirmed.status)) return {success:true,status};
      }
      const applied=await applyPaynowStatus(result.reference,result.status,result.amount);
      return {success:true,status:applied.status === 'IGNORED' ? payment.status : applied.status};

    }
    case 'createPaynowWalletTopup': {
      const actor = authed();
      const amount = Number(input.amount);
      const verification = input.purpose === 'VERIFICATION';
      const idempotencyKey = requireKey(input.idempotencyKey);
      const digits = text(input.phone, 40).replace(/[ +().-]/g, '');
      const phone = digits.replace(/^263/, '0');
      if (!Number.isFinite(amount) || amount !== round2(amount) || (verification ? amount < 0.01 || amount > 2.00 : amount < 1.00) || amount > 1000 ||
          String(input.currency ?? 'USD').toUpperCase() !== 'USD') {
        fail(400, verification ? 'Enter a valid cleaner registration amount in USD.' : 'Commission top-ups must be between $1.00 and $1,000 USD.');
      }
      if (!/^07[78][0-9]{7}$/.test(phone)) fail(400, 'Enter a valid EcoCash mobile number.');
      const profile = await requireActiveMarketplaceAccount(actor);
      if (verification ? profile.role !== 'CUSTOMER' : profile.role !== 'CLEANER') {
        fail(403, 'Open cleaner registration for verification or switch to Cleaner to top up commission.');
      }
      const email = user?.email ?? profile.email;
      if (!email) fail(409, 'Add an email address to your account before paying.');

      const stableId = (await hash(`${actor}:ecocash_topup:${idempotencyKey}`)).slice(0, 32);
      const id = `topup_${stableId}`, reference = `wallet-${stableId}`;
      const intent = await hash(`${amount}:${phone}:${verification}`);
      const existingPayment = async () => {
        const { data, error } = await admin.from('payments').select('status,wallet_attempt_status,data').eq('id', id).maybeSingle();
        if (error) throw error;
        if (data && data.data?.intent !== intent) fail(409, 'A payment request already exists. Re-enter the original amount and EcoCash number to recover its status.');
        return data;
      };
      const existing = await existingPayment();
      if (existing) return { referenceNumber: reference, status: existing.wallet_attempt_status ?? existing.status };

      if (verification) {
        const { data: quote, error: quoteError } = await admin.rpc('cleaner_registration_credit',{p_user:actor,p_claim:false});
        if (quoteError) throw quoteError;
        if (Number(quote?.due) !== amount) fail(409, 'The amount due has changed. Refresh your wallet before paying.');
      }
      await assertPaymentsAvailable();
      await enforceRateLimit(request, actor, 'wallet_topup', 6, 3600);
      const client = paynowClient();
      const checkout = client.createPayment(reference, email);
      checkout.add(verification ? 'Cleaner registration deposit' : 'Detail commission credit', amount);
      const { error } = await admin.from('payments').insert({
        id, customerid: actor, provider: 'PAYNOW', reference, amount, currency: 'USD',
        status: 'INITIATING', idempotencykey: `wallet_topup_${stableId}`,
        data: { type: 'wallet_topup', channel: 'ECOCASH', balanceType: 'COMMISSION', purpose: verification ? 'VERIFICATION' : 'COMMISSION', intent },
      });
      if (error?.code === '23505') {
        const retry = await existingPayment();
        if (retry) return { referenceNumber: reference, status: retry.wallet_attempt_status ?? retry.status };
      }
      if (error) throw error;

      const result = await initiatePaynowMobile(client, checkout, phone, paynowFetch);
      if (result.kind === 'rejected') {
        const { error: updateError } = await admin.from('payments').update({
          status: 'FAILED', updatedat: new Date().toISOString(),
        }).eq('id', id).eq('status', 'INITIATING');
        if (updateError) throw updateError;
        return { referenceNumber: reference, status: 'FAILED', failureReason: result.reason };
      }
      // An ambiguous provider response may still have triggered a prompt.
      // Preserve the reference so callbacks can reconcile it and retries cannot send a second prompt.
      if (result.kind === 'unknown') {
        console.error('Paynow mobile initiation unresolved', reference, result.reason);
        return { referenceNumber: reference, status: 'INITIATING' };
      }
      const pollurl = trustedPaynowUrl(result.pollUrl);
      const { error: pollError } = await admin.from('payments').update({ pollurl, updatedat: new Date().toISOString() }).eq('id', id);
      if (pollError) throw pollError;
      const { error: statusError } = await admin.from('payments').update({ status: 'PENDING' }).eq('id', id).eq('status', 'INITIATING');
      if (statusError) throw statusError;
      return { referenceNumber: reference, status: 'PENDING' };
    }
    case 'settleJobPayment': {
      const actor=authed(); const jobId=text(input.jobId,80), method=text(input.paymentMethod,20).toUpperCase();
      if(method==='DIRECT_OFFLINE'){
        const {data,error}=await admin.rpc('report_direct_booking_payment',{p_job_id:jobId,p_actor_id:actor});if(error)throw error;
        const {data:job}=await admin.from('jobs').select('cleanerid').eq('id',jobId).maybeSingle();
        if(job?.cleanerid)await notify(job.cleanerid,{type:'DIRECT_PAYMENT_CONFIRMED',title:'Customer confirmed offline payment',body:'The customer reports paying you directly. Detail did not receive this booking payment; the 10% commission is recorded separately.',jobId});
        return {success:true,...data};
      }
      const {error}=await admin.rpc('settle_job_payment',{p_job_id:jobId,p_actor_id:actor,p_payment_method:method});
      if(error)throw error; return {success:true};
    }
    case 'submitRating': {
      const actor=authed(); const jobId=text(input.jobId,80); const rating=Number(input.rating);
      if(!Number.isInteger(rating)||rating<1||rating>5)fail(400,'Rating must be between 1 and 5.');
      const {data,error}=await admin.rpc('submit_booking_rating',{p_actor_id:actor,p_job_id:jobId,p_rating:rating,p_comment:text(input.comment??input.problemDescription,1000)||null});
      if(error)throw error;
      return data;
    }
    case 'reportJobIssue':
    case 'reportNoShow': {
      const actor=authed(); const jobId=text(input.jobId,80), reason=text(input.reason??input.notes,1000);
      await enforceRateLimit(request,actor,'report_booking_issue',8,3600);
      const {data:job}=await admin.from('jobs').select('*').eq('id',jobId).maybeSingle();
      if(!job||![job.customerid,job.cleanerid].includes(actor)||reason.length<3)fail(400,'A booking participant and issue description are required.');
      const evidence=Array.isArray(input.evidence)?input.evidence.slice(0,3).map((path:unknown)=>text(path,500)):[];
      if(evidence.some((path:string)=>!/^detail-media\/support-evidence\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[A-Za-z0-9_-]{1,120}$/i.test(path)||!path.startsWith(`detail-media/support-evidence/${jobId}/${actor}/`)))fail(400,'Evidence photos must be uploaded to this booking support case.');
      const id=crypto.randomUUID(); const {error}=await admin.from('supportcases').insert({id,jobid:jobId,customerid:job.customerid,cleanerid:job.cleanerid,reason,status:'OPEN',data:{reporterId:actor,evidence}});
      if(error)throw error;
      const {data:admins,error:adminError}=await admin.from('adminroles').select('userid');
      if(adminError)console.error('support case admin notification lookup failed',adminError.message);
      await Promise.all((admins??[]).map(row=>notify(row.userid,{type:'SUPPORT_CASE',title:'New booking support report',body:`${reason.slice(0,120)}. Booking ${jobId}.`,jobId,supportCaseId:id})));
      await emailSupport(`New booking support report: ${jobId}`,`A booking issue was reported. Case ${id}. Booking ${jobId}. Reporter ${actor}. ${reason}`);
      return {success:true,caseId:id};
    }
    case 'reportUserContent': {
      const actor=authed(),jobId=text(input.jobId,80),targetUserId=text(input.targetUserId,80),messageId=text(input.messageId,80);
      const category=text(input.category,40).toUpperCase();
      const allowedCategories=new Set(['HARASSMENT','SCAM_OR_OFF_PLATFORM_REQUEST','INAPPROPRIATE_CONTENT','OTHER_SAFETY_CONCERN']);
      if(!allowedCategories.has(category)||!/^[0-9a-f-]{36}$/i.test(jobId)||!/^[0-9a-f-]{36}$/i.test(targetUserId))fail(400,'Choose a report reason for a booking participant.');
      await enforceRateLimit(request,actor,'report_user_content',8,3600);
      const {data:job,error:jobError}=await admin.from('jobs').select('customerid,cleanerid').eq('id',jobId).maybeSingle();if(jobError)throw jobError;
      if(!job||![job.customerid,job.cleanerid].includes(actor)||targetUserId===actor||![job.customerid,job.cleanerid].includes(targetUserId))fail(403,'You can report only the other participant in this booking.');
      let reportedTextExcerpt='';let messageHasImage=false;let reportedImagePath='';
      if(messageId){
        const {data:message,error:messageError}=await admin.from('messages').select('id,senderid,text,imageurl').eq('id',messageId).eq('jobid',jobId).maybeSingle();if(messageError)throw messageError;
        if(!message||message.senderid!==targetUserId)fail(404,'That message is no longer available to report.');
        reportedTextExcerpt=text(message.text,500);messageHasImage=!!message.imageurl;reportedImagePath=text(message.imageurl,500);
        if(!reportedTextExcerpt&&!messageHasImage)fail(400,'Select a message with content to report.');
      }
      const detail=text(input.details,500);
      const categoryLabels:Record<string,string>={HARASSMENT:'Harassment or bullying',SCAM_OR_OFF_PLATFORM_REQUEST:'Scam or request to move payment off Detail',INAPPROPRIATE_CONTENT:'Inappropriate message or photo',OTHER_SAFETY_CONCERN:'Other safety concern'};
      const description=[`Reported content: ${categoryLabels[category]}`,messageId?`Message ID: ${messageId}`:'Reported participant',reportedTextExcerpt?`Message excerpt: ${reportedTextExcerpt}`:messageHasImage?(reportedImagePath.includes('/chat-audio/')?'The reported message contains a voice note.':'The reported message contains a photo.'):'',detail?`Reporter note: ${detail}`:''].filter(Boolean).join('\n');
      const id=crypto.randomUUID();
      const isCustomerReporter=job.customerid===actor;
      const {error:insertError}=await admin.from('supportcases').insert({id,jobid:jobId,customerid:isCustomerReporter?actor:null,cleanerid:isCustomerReporter?null:actor,reason:`User safety report · ${categoryLabels[category]}`,status:'URGENT',data:{type:'USER_CONTENT_REPORT',category,reporterId:actor,reportedUserId:targetUserId,targetMessageId:messageId||null,messageHasImage,reportedTextExcerpt,reportedImagePath:reportedImagePath||null,description,createdAt:new Date().toISOString()}});
      if(insertError)throw insertError;
      const {data:admins,error:adminError}=await admin.from('adminroles').select('userid');if(adminError)console.error('safety report admin notification lookup failed',adminError.message);
      await Promise.all((admins??[]).map(row=>notify(row.userid,{type:'SUPPORT_CASE',title:'User safety report needs review',body:`A booking chat report needs review. Booking ${jobId}.`,jobId,supportCaseId:id})));
      await emailSupport(`User safety report for booking ${jobId}`,`A user safety report needs review.\nCase: ${id}\nBooking: ${jobId}\nReporter: ${actor}\nReported account: ${targetUserId}\nOpen the dashboard Support Cases queue to review the report.`);
      return {success:true,caseId:id};
    }
    case 'reportEmergency': {
      const actor=authed(),jobId=text(input.jobId,80),description=text(input.description,1000)||'Emergency safety alert';
      await enforceRateLimit(request, actor, 'emergency_report', 3, 600);
      const {data:job}=await admin.from('jobs').select('*').eq('id',jobId).maybeSingle();if(!job||![job.customerid,job.cleanerid].includes(actor)||['COMPLETED','CANCELLED'].includes(job.status))fail(403,'An active booking participant is required to send an emergency alert.');
      const id=crypto.randomUUID();const {error}=await admin.from('supportcases').insert({id,jobid:jobId,customerid:job.customerid,cleanerid:job.cleanerid,reason:description,status:'URGENT',ownerid:null,data:{reporterId:actor,severity:'URGENT',createdAt:new Date().toISOString()}});if(error)throw error;
      const {data:admins}=await admin.from('adminroles').select('userid');await Promise.all((admins??[]).map(row=>notify(row.userid,{type:'EMERGENCY',title:'Emergency alert - immediate review',body:`Urgent report for booking ${jobId}. Open the support queue now.`,jobId,supportCaseId:id})));
      await emailSupport(`Urgent safety report for booking ${jobId}`,`Urgent safety alert submitted from Detail.\nCase: ${id}\nBooking: ${jobId}\nReporter: ${actor}\nDescription: ${description}\nOpen the dashboard support queue for details.`);
      return {success:true,caseId:id};
    }
    case 'createSupportTicket': {
      const actor=authed(),subject=text(input.subject,160),description=text(input.description,3000);if(subject.length<3||description.length<10)fail(400,'Add a subject and at least 10 characters describing the issue.');
      await enforceRateLimit(request, actor, 'support_ticket', 8, 3600);
      const profile=await userRow(actor),id=crypto.randomUUID();const {error}=await admin.from('supportcases').insert({id,customerid:profile.role==='CLEANER'?null:actor,cleanerid:profile.role==='CLEANER'?actor:null,reason:subject,status:'OPEN',data:{description,reporterId:actor,category:text(input.category,40)||'GENERAL',createdAt:new Date().toISOString()}});if(error)throw error;
      const {data:admins}=await admin.from('adminroles').select('userid');await Promise.all((admins??[]).map(row=>notify(row.userid,{type:'SUPPORT_CASE',title:'New support request',body:subject.slice(0,120),supportCaseId:id})));
      await emailSupport(`New Detail support request: ${subject}`,`New support request submitted.\nCase: ${id}\nReporter: ${actor}\nSubject: ${subject}\n\n${description}`);
      return {success:true,caseId:id};
    }
    case 'listMySupportCases': {
      const actor=authed();const ownership=`customerid.eq.${actor},cleanerid.eq.${actor}`;const {data,error}=await admin.from('supportcases').select('id,jobid,reason,status,createdat,data,ownerid').or(ownership).order('createdat',{ascending:false}).limit(50);if(error)throw error;
      const cases=[...(data??[])];const requestedCaseId=text(input.caseId,80);
      if(requestedCaseId&&!cases.some((item:Json)=>item.id===requestedCaseId)){
        const {data:requested,error:requestedError}=await admin.from('supportcases').select('id,jobid,reason,status,createdat,data,ownerid').eq('id',requestedCaseId).or(ownership).maybeSingle();if(requestedError)throw requestedError;if(requested)cases.unshift(requested);
      }
      return {cases:cases.map((item:Json)=>({id:item.id,jobId:item.jobid,subject:item.reason,status:item.status,createdAt:item.createdat,description:item.data?.description??item.data?.resolution??'',resolution:item.data?.resolution??null}))};
    }
    case 'getCleanerMapVisibility': {
      const actor=authed(), profile=await userRow(actor);
      return { enabled: profile.metadata?.showOnCustomerMap === true };
    }
    case 'setCleanerMapVisibility': {
      const actor=authed();
      if (typeof input.enabled !== 'boolean') fail(400, 'Choose whether your approximate location is shown.');
      const {error}=await admin.rpc('set_cleaner_map_visibility',{p_user_id:actor,p_enabled:input.enabled});
      if(error)throw error;
      return {enabled:input.enabled};
    }
    case 'nearbyCleanersForMap': {
      const actor=authed();
      await requireActiveMarketplaceAccount(actor);
      await enforceRateLimit(request,actor,'nearby_cleaners_map',30,300);
      const lat=input.lat,lng=input.lng;
      if(typeof lat!=='number'||typeof lng!=='number'||!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180) fail(400,'A valid location is required.');
      const {data,error}=await admin.rpc('nearby_cleaners_for_map',{p_lat:lat,p_lng:lng});
      if(error)throw error;
      const cleaners:Json[] = data ?? [];
      const cleanerIds = cleaners.map((cleaner:Json) => cleaner.id).filter((id:unknown):id is string => typeof id === 'string');
      const {data:profiles,error:profileError} = cleanerIds.length
        ? await admin.from('users').select('id,photourl,cleanerselfieat').in('id',cleanerIds)
        : {data:[],error:null};
      if(profileError)throw profileError;
      const mapReviewIds=await reviewAccountIds(),mapAsReview=mapReviewIds.has(actor);
      const photoById = new Map((profiles ?? []).filter((profile:Json)=>mapReviewIds.has(String(profile.id))===mapAsReview&&hasCleanerSelfie(profile,String(profile.id))).map((profile:Json) => [profile.id,profile.photourl]));
      return {cleaners:await Promise.all(cleaners.filter((cleaner:Json)=>photoById.has(cleaner.id)).map(async (cleaner:Json) => ({
        ...cleaner,
        photo_url:await signedMediaUrl(photoById.get(cleaner.id)),
      })))};
    }
    case 'searchVerifiedCleaners': {
      const actor=authed();
      const search=text(input.search,80).replace(/[^a-zA-Z0-9 -]/g,' ').trim().replace(/\s+/g,' ');
      const category=['HOUSE','CAR'].includes(text(input.category,10).toUpperCase())?text(input.category,10).toUpperCase():'';
      const lat=Number(input.lat),lng=Number(input.lng),radius=Math.min(100,Math.max(1,Number(input.radiusKm)||25));const useNearby=Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=90&&Math.abs(lng)<=180;
      let query=admin.from('users').select('id,displayname,photourl,cleanerselfieat,servicearea,servicecategories,serviceradiuskm,ratingaverage,ratingcount,jobscompleted,verificationstatus,cleanerkycexceptionat,status,location,locationupdatedat').eq('role','CLEANER').or('verificationstatus.eq.VERIFIED,and(cleanerkycexceptionat.not.is.null,verificationstatus.neq.REJECTED)').eq('cleaneragreementaccepted',true).eq('issuspended',false).eq('isbanned',false).is('accountdeletedat',null).eq('walletrestricted',false).limit(250);
      if(useNearby)query=query.eq('status','AVAILABLE').gt('locationupdatedat',new Date(Date.now()-5*60*1000).toISOString());
      if(search)query=query.or(`displayname.ilike.%${search}%,servicearea.ilike.%${search}%`);
      if(category)query=query.contains('servicecategories',[category]);
      const {data,error}=await query;
      if(error)throw error;
      const searchReviewIds=await reviewAccountIds(),searchAsReview=searchReviewIds.has(actor);
      const candidates=(data??[]).filter((row:Json)=>row.id!==actor&&searchReviewIds.has(String(row.id))===searchAsReview&&hasCleanerSelfie(row,String(row.id))).map((row:Json)=>{const point=row.location??{};const cleanerLat=Number(point.lat??point.latitude),cleanerLng=Number(point.lng??point.longitude);const online=cleanerLocationIsFresh(row.status,row.locationupdatedat);let distanceKm:number|null=null;if(useNearby&&online&&Number.isFinite(cleanerLat)&&Number.isFinite(cleanerLng)){const radians=(n:number)=>n*Math.PI/180;const dLat=radians(cleanerLat-lat),dLng=radians(cleanerLng-lng),a=Math.sin(dLat/2)**2+Math.cos(radians(lat))*Math.cos(radians(cleanerLat))*Math.sin(dLng/2)**2;distanceKm=6371*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a));}return {row,distanceKm,online};}).filter((item:any)=>!useNearby||(item.online&&item.distanceKm!==null&&item.distanceKm<=Math.min(radius,Number(item.row.serviceradiuskm)||radius))).sort((a:any,b:any)=>useNearby?(a.distanceKm??99999)-(b.distanceKm??99999):Number(b.row.ratingaverage??0)-Number(a.row.ratingaverage??0)).slice(0,100);
      const profiles=await Promise.all(candidates.map(async ({row,distanceKm}:any)=>{
        const {data:portfolio}=await admin.from('cleanerportfolio').select('imagepath,caption').eq('cleanerid',row.id).order('createdat',{ascending:false}).limit(6);
        const photos=await Promise.all((portfolio??[]).map(async (photo:Json)=>{const url=await signedMediaUrl(`detail-media/${photo.imagepath}`);return url?{url,caption:photo.caption}:null;}));
        const avatar=await signedMediaUrl(row.photourl);
        return {uid:row.id,displayName:row.displayname,photoURL:avatar,portfolio:photos.filter(Boolean),serviceArea:row.servicearea,serviceCategories:row.servicecategories,ratingAverage:row.ratingaverage,ratingCount:row.ratingcount,jobsCompleted:row.jobscompleted,verificationStatus:row.verificationstatus,available:cleanerLocationIsFresh(row.status,row.locationupdatedat),distanceKm:distanceKm===null?null:Math.round(distanceKm)};
      }));
      return {cleaners:profiles};
    }
    case 'getCleanerPortfolio': {
      const actor=authed(), cleanerId=text(input.cleanerId,80)||actor;
      if(cleanerId!==actor){const {data:profile}=await admin.from('users').select('id,photourl,cleanerselfieat,role,verificationstatus,cleanerkycexceptionat,issuspended,isbanned,accountdeletedat,walletrestricted').eq('id',cleanerId).maybeSingle();if(!profile||profile.role!=='CLEANER'||!cleanerIdentityAccess(profile)||profile.issuspended||profile.isbanned||!hasCleanerSelfie(profile,cleanerId))fail(404,'Cleaner profile is unavailable.');}
      const {data,error}=await admin.from('cleanerportfolio').select('id,imagepath,caption,createdat').eq('cleanerid',cleanerId).order('createdat',{ascending:false}).limit(20);if(error)throw error;
      const photos=await Promise.all((data??[]).map(async (photo:Json)=>({ ...photo, url:await signedMediaUrl(`detail-media/${photo.imagepath}`) })));
      return {photos};
    }
    case 'getCleanerBookingPreview': {
      const actor=authed(),jobId=text(input.jobId,80),profile=await userRow(actor);
      if(profile.role!=='CLEANER'||!cleanerIdentityAccess(profile)||!profile.cleaneragreementaccepted||!profile.cleaneronboardingcomplete||profile.issuspended||profile.isbanned)fail(403,'Only active, verified cleaners can review open bookings.');
      if(!hasCleanerSelfie(profile,actor))fail(409,'Take a front-camera selfie for your cleaner profile before reviewing bookings. Customers will see this photo.');
      const {data:openJob,error:openError}=await admin.from('openjobs').select('jobid,status').eq('jobid',jobId).eq('status','PENDING').maybeSingle();
      if(openError)throw openError;if(!openJob)fail(404,'This booking is no longer accepting quotes.');
      const {data:job,error}=await admin.from('jobs').select('id,customerid,category,servicetype,checklist,description,photos,location,scheduledtime,scheduleddatetime,timepreference,bookingmode,budget,biddingexpiresat,estimatedduration,suppliesrequired,suppliesfee,createdat,status,data').eq('id',openJob.jobid).maybeSingle();
      if(error)throw error;if(!job||job.status!=='PENDING')fail(404,'This booking is no longer accepting quotes.');
      if(job.data?.serviceMode==='VISIT_WASH'&&job.data?.washSiteCleanerId!==actor)fail(404,'This booking is reserved for the selected car wash.');
      if(String(job.data?.isFavoriteRebook)==='true'&&job.data?.preferredCleanerId&&job.data.preferredCleanerId!==actor)fail(404,'This booking was sent to another cleaner.');
      if(!supportsSpecialty(profile,job)) fail(404,'This service is unavailable to your cleaner account.');
      return await cleanerBookingSummary(job as Json, true);
    }
    case 'nearbyCleanerJobs': {
      const actor=authed(),profile=await userRow(actor);
      if(profile.role!=='CLEANER'||!cleanerIdentityAccess(profile)||!profile.cleaneragreementaccepted||!profile.cleaneronboardingcomplete||profile.issuspended||profile.isbanned||profile.accountdeletedat)fail(403,'Only active, verified cleaners can review open bookings.');
      if(!hasCleanerSelfie(profile,actor))fail(409,'Take a front-camera selfie for your cleaner profile before reviewing bookings. Customers will see this photo.');
      await enforceRateLimit(request,actor,'nearby_cleaner_jobs',30,300);
      const lat=input.lat,lng=input.lng;
      if(typeof lat!=='number'||typeof lng!=='number'||!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)fail(400,'A valid location is required.');
      const reviewIds=await reviewAccountIds();
      let ids:string[];
      if(profile.isreviewaccount===true){
        // Review cleaners see the other review account's open bookings from anywhere, and nothing else.
        const {data:reviewJobs,error:reviewError}=await admin.from('jobs').select('id').eq('status','PENDING').in('customerid',[...reviewIds]).order('createdat',{ascending:false}).limit(20);
        if(reviewError)throw reviewError;
        ids=(reviewJobs??[]).map((row:Json)=>String(row.id));
      }else{
        const {data:nearby,error:nearbyError}=await admin.rpc('nearby_open_job_ids',{p_cleaner_id:actor,p_lat:lat,p_lng:lng});
        if(nearbyError)throw nearbyError;
        ids=(nearby??[]).map((row:Json)=>row.jobid).filter((id:unknown):id is string=>typeof id==='string');
      }
      if(!ids.length)return {jobs:[]};
      const {data:jobs,error}=await admin.from('jobs').select('id,customerid,category,servicetype,checklist,description,photos,location,scheduledtime,scheduleddatetime,timepreference,bookingmode,budget,biddingexpiresat,estimatedduration,suppliesrequired,suppliesfee,createdat,status,data').in('id',ids).eq('status','PENDING');
      if(error)throw error;
      const eligibleJobs=(jobs??[]).filter((job:Json)=>supportsSpecialty(profile,job)&&(job.data?.serviceMode!=='VISIT_WASH'||job.data?.washSiteCleanerId===actor)&&reviewIds.has(String(job.customerid))===(profile.isreviewaccount===true)&&(String(job.data?.isFavoriteRebook)!=='true'||!job.data?.preferredCleanerId||job.data.preferredCleanerId===actor));
      const byId=new Map<string,Json>(eligibleJobs.map((job:Json):[string,Json]=>[String(job.id),job]));
      return {jobs:await Promise.all(ids.map(id=>byId.get(id)).filter((job):job is Json=>!!job).map(job=>cleanerBookingSummary(job)))};
    }
    case 'getCleanerBookingPreviews': {
      const actor=authed(),profile=await userRow(actor);
      if(profile.role!=='CLEANER'||!cleanerIdentityAccess(profile)||!profile.cleaneragreementaccepted||!profile.cleaneronboardingcomplete||profile.issuspended||profile.isbanned)fail(403,'Only active, verified cleaners can review open bookings.');
      if(!hasCleanerSelfie(profile,actor))fail(409,'Take a front-camera selfie for your cleaner profile before reviewing bookings. Customers will see this photo.');
      const jobIds=Array.isArray(input.jobIds)?Array.from(new Set(input.jobIds.slice(0,30).map((id:unknown)=>text(id,80)).filter((id:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)))):[];
      if(!jobIds.length)return {jobs:[]};
      const {data:openJobs,error:openError}=await admin.from('openjobs').select('jobid').in('jobid',jobIds).eq('status','PENDING');
      if(openError)throw openError;
      const openIds=(openJobs??[]).map((row:Json)=>row.jobid).filter((id:unknown):id is string=>typeof id==='string');
      if(!openIds.length)return {jobs:[]};
      const {data:jobs,error}=await admin.from('jobs').select('id,category,servicetype,checklist,description,photos,location,scheduledtime,scheduleddatetime,timepreference,bookingmode,budget,biddingexpiresat,estimatedduration,suppliesrequired,suppliesfee,createdat,status,data').in('id',openIds).eq('status','PENDING');
      if(error)throw error;
      const eligibleJobs=(jobs??[]).filter((job:Json)=>job.data?.serviceMode!=='VISIT_WASH'||job.data?.washSiteCleanerId===actor);
      const byId=new Map<string,Json>(eligibleJobs.map((job:Json):[string,Json]=>[String(job.id),job]));
      return {jobs:await Promise.all(openIds.map(id=>byId.get(id)).filter((job):job is Json=>!!job).map(job=>cleanerBookingSummary(job)))};
    }
    case 'addCleanerPortfolioPhoto': {
      const actor=authed(), path=text(input.imagePath,500);const profile=await userRow(actor);
      if(profile.role!=='CLEANER'||!cleanerIdentityAccess(profile)||profile.issuspended||profile.isbanned)fail(403,'Only an active verified cleaner can publish portfolio photos.');
      if(!path.startsWith(`detail-media/cleaner-portfolio/${actor}/`))fail(400,'Upload the photo to your private portfolio folder first.');
      const {data:existing}=await admin.from('cleanerportfolio').select('id').eq('cleanerid',actor);if((existing?.length??0)>=12)fail(409,'Portfolio limit reached. Remove a photo before adding another.');
      const {data,error}=await admin.from('cleanerportfolio').insert({cleanerid:actor,imagepath:path.slice('detail-media/'.length),caption:text(input.caption,240)}).select('id').single();if(error)throw error;return {id:data.id};
    }
    case 'listCarWashSites': {
      const actor=authed();await requireActiveMarketplaceAccount(actor);
      const lat=Number(input.lat),lng=Number(input.lng);
      if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)fail(400,'Choose a valid area to find car washes.');
      await enforceRateLimit(request,actor,'list_car_wash_sites',30,300);
      const {data,error}=await admin.rpc('list_car_wash_sites',{p_lat:lat,p_lng:lng});if(error)throw error;
      const sites:Json[]=data??[];
      const cleanerIds=sites.map(site=>site.cleaner_id).filter((id:unknown):id is string=>typeof id==='string');
      const {data:profiles,error:profileError}=cleanerIds.length?await admin.from('users').select('id,photourl,cleanerselfieat').in('id',cleanerIds):{data:[],error:null};
      if(profileError)throw profileError;
      const eligible=new Set((profiles??[]).filter((profile:Json)=>hasCleanerSelfie(profile,String(profile.id))).map((profile:Json)=>profile.id));
      return {sites:sites.filter(site=>eligible.has(site.cleaner_id)).map((site:Json)=>({id:site.id,cleanerId:site.cleaner_id,name:site.name,address:site.address,lat:Number(site.lat),lng:Number(site.lng)}))};
    }
    case 'listMyCarWashBookings': {
      const actor = authed(), profile = await userRow(actor);
      if (profile.role !== 'CLEANER' || !cleanerIdentityAccess(profile) || profile.issuspended || profile.isbanned || profile.accountdeletedat) fail(403, 'Only active approved cleaners can view car wash bookings.');
      const offset = Number(input.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) fail(400, 'Invalid booking page.');
      const { data, error } = await admin.from('jobs')
        .select('id,servicetype,status,scheduleddatetime,scheduledtime,timepreference,createdat,cleanerid,data')
        .contains('data', { serviceMode: 'VISIT_WASH', washSiteCleanerId: actor })
        .in('status', ['PENDING', 'ASSIGNED', 'EN_ROUTE', 'IN_PROGRESS'])
        .order('createdat', { ascending: true }).order('id', { ascending: true })
        .range(offset, offset + 24);
      if (error) throw error;
      return { bookings: (data ?? []).map((job: Json) => ({ id: job.id, serviceType: job.servicetype, status: job.status, scheduledDateTime: job.scheduleddatetime, scheduledTime: job.scheduledtime, timePreference: job.timepreference, createdAt: job.createdat, assignedToMe: job.cleanerid === actor })), nextOffset: data?.length === 25 ? offset + 25 : null };
    }
    case 'getMyCarWashSite': {
      const actor=authed(),profile=await userRow(actor);
      if(profile.role!=='CLEANER'||!cleanerIdentityAccess(profile)||profile.issuspended||profile.isbanned)fail(403,'Only verified cleaners can manage a wash location.');
      const {data:rows,error}=await admin.from('car_wash_sites').select('id').eq('cleaner_id',actor).maybeSingle();if(error)throw error;
      if(!rows)return {site:null};
      const {data,error:siteError}=await admin.rpc('get_car_wash_site',{p_id:rows.id});if(siteError)throw siteError;
      const site=data?.[0];return {site:site?{id:site.id,name:site.name,address:site.address,lat:Number(site.lat),lng:Number(site.lng),enabled:site.enabled}:null};
    }
    case 'saveMyCarWashSite': {
      const actor=authed(),profile=await userRow(actor);
      if(profile.role!=='CLEANER'||!cleanerIdentityAccess(profile)||!profile.cleaneragreementaccepted||!profile.cleaneronboardingcomplete||profile.issuspended||profile.isbanned||!(profile.servicecategories??[]).includes('CAR'))fail(403,'Complete verified car cleaner registration before publishing a wash location.');
      if(!hasCleanerSelfie(profile,actor))fail(409,'Take a front-camera selfie for your cleaner profile before publishing a wash location. Customers will see this photo.');
      await enforceRateLimit(request,actor,'save_car_wash_site',10,3600);
      const lat=Number(input.lat),lng=Number(input.lng),enabled=input.enabled!==false;
      if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)fail(400,'Choose a valid map location.');
      const {data,error}=await admin.rpc('save_car_wash_site',{p_cleaner_id:actor,p_name:text(input.name,80),p_address:text(input.address,240),p_lat:lat,p_lng:lng,p_enabled:enabled});if(error)throw error;
      return {success:true,id:data,enabled};
    }
    case 'removeCleanerPortfolioPhoto': {
      const actor=authed(), photoId=text(input.photoId,80);const {data:photo}=await admin.from('cleanerportfolio').select('imagepath').eq('id',photoId).eq('cleanerid',actor).maybeSingle();if(!photo)fail(404,'Portfolio photo not found.');
      const {error}=await admin.from('cleanerportfolio').delete().eq('id',photoId).eq('cleanerid',actor);if(error)throw error;
      const {error:storageError}=await admin.storage.from('detail-media').remove([photo.imagepath]);if(storageError)console.error('portfolio object cleanup failed',storageError.message);return {success:true};
    }
    case 'registerOrganization': {
      const actor=authed(); await requireActiveMarketplaceAccount(actor); const name=text(input.name,160);
      if(name.length<2)fail(400,'Organization name is required.');
      const registrationNumber=text(input.registrationNumber,100), phone=text(input.phone,40), country=text(input.country,80), city=text(input.city,100);
      if(!registrationNumber||!phone||!country||!city)fail(400,'Complete the organization registration details.');
      const {data,error}=await admin.rpc('register_organization_secure',{p_owner_id:actor,p_name:name,p_registration_number:registrationNumber,p_phone:phone,p_country:country,p_city:city});
      if(error)throw error;
      return {organizationId:data};
    }
    case 'createOrganizationCleanerInvite': {
      const actor=authed(); await requireActiveMarketplaceAccount(actor); const email=text(input.email ?? input.cleanerEmail,254).toLowerCase();
      const {data:org}=await admin.from('organizations').select('id').eq('ownerid',actor).maybeSingle();
      if(!org||!email.includes('@'))fail(400,'Register an organization and enter a valid cleaner email.');
      const code=crypto.randomUUID().replaceAll('-','').slice(0,18).toUpperCase(), codeHash=await hash(code);
      const {error}=await admin.from('organizationinvites').insert({organizationid:org.id,email,cleanername:text(input.cleanerName,120),codehash:codeHash,createdby:actor,expiresat:new Date(Date.now()+7*86400000).toISOString()});
      if(error)throw error; return {code};
    }
    case 'joinOrganization': {
      const actor=authed(); await requireActiveMarketplaceAccount(actor); const code=text(input.code,80).toUpperCase(); const codeHash=await hash(code);
      const {data,error}=await admin.rpc('join_organization_secure',{p_user_id:actor,p_email:String(user?.email??'').toLowerCase(),p_code_hash:codeHash});
      if(error)throw error;
      if(!data)fail(403,'This invitation is invalid, expired, or belongs to another email.');
      return {success:true};
    }
    case 'joinOrganizationWithConsent': {
      const actor=authed(); await requireActiveMarketplaceAccount(actor);
      const code=text(input.code,80).toUpperCase(); const codeHash=await hash(code);
      const consentVersion=Number(input.consentVersion);
      const {data,error}=await admin.rpc('join_organization_with_consent',{p_user_id:actor,p_email:String(user?.email??'').toLowerCase(),p_code_hash:codeHash,p_consent_version:consentVersion});
      if(error)throw error;
      return {success:true,organizationId:data};
    }
    case 'acceptOrganizationSharing': {
      const actor=authed(); await requireActiveMarketplaceAccount(actor);
      const {data,error}=await admin.rpc('accept_organization_sharing',{p_user_id:actor,p_consent_version:Number(input.consentVersion)});
      if(error)throw error;
      return data;
    }
    case 'leaveOrganization': {
      const actor=authed(); requireKey(input.idempotencyKey);
      const {data,error}=await admin.rpc('leave_organization_secure',{p_user_id:actor});
      if(error)throw error;
      return data;
    }
    case 'getOrganizationDashboard': {
      const actor=authed();
      const from=new Date(String(input.from??'')), to=new Date(String(input.to??''));
      if(Number.isNaN(from.getTime())||Number.isNaN(to.getTime())) fail(400,'Choose a valid date range.');
      const {data,error}=await admin.rpc('organization_team_summary',{p_viewer_id:actor,p_from:from.toISOString(),p_to:to.toISOString()});
      if(error)throw error;
      return data;
    }
    case 'getOrganizationMemberJobs': {
      const actor=authed(); const memberId=text(input.memberId,80);
      if(!/^[0-9a-f-]{36}$/i.test(memberId)) fail(400,'Choose a cleaner from your team.');
      const group=text(input.group,20).toUpperCase();
      let before: string|null=null;
      if(input.before){const d=new Date(String(input.before)); if(Number.isNaN(d.getTime())) fail(400,'Invalid page position.'); before=d.toISOString();}
      const {data,error}=await admin.rpc('organization_member_jobs',{p_viewer_id:actor,p_member_id:memberId,p_group:group,p_before:before,p_limit:20});
      if(error)throw error;
      return data;
    }
    case 'getOrganizationLive': {
      const actor=authed();
      const {data,error}=await admin.rpc('organization_team_live',{p_viewer_id:actor});
      if(error)throw error;
      return data;
    }
    case 'getOrganizationStatement': {
      const actor=authed();
      const from=new Date(String(input.from??'')), to=new Date(String(input.to??''));
      if(Number.isNaN(from.getTime())||Number.isNaN(to.getTime())) fail(400,'Choose a valid date range.');
      const memberId=input.memberId?text(input.memberId,80):null;
      const {data,error}=await admin.rpc('organization_statement',{p_viewer_id:actor,p_member_id:memberId,p_from:from.toISOString(),p_to:to.toISOString()});
      if(error)throw error;
      return data;
    }
    case 'removeOrganizationCleaner': {
      const actor=authed(),memberId=text(input.memberId,80);const {data:organization}=await admin.from('organizations').select('id').eq('ownerid',actor).maybeSingle();
      if(!organization)fail(403,'Only the organization owner can manage its team.');
      const {data:member}=await admin.from('organizationmembers').select('userid').eq('id',memberId).eq('organizationid',organization.id).maybeSingle();
      if(!member)fail(404,'Organization member was not found.');
      const {error}=await admin.from('organizationmembers').delete().eq('id',memberId).eq('organizationid',organization.id);if(error)throw error;
      await admin.from('users').update({organizationid:null,updatedat:new Date().toISOString()}).eq('id',member.userid).eq('organizationid',organization.id);
      return {success:true};
    }
    case 'deleteAccount': {
      const actor=authed();
      if(input.confirmation!=='DELETE')fail(400,'Type DELETE to confirm.');
      // getUser above validates this token; the signed AMR timestamps prove
      // this session's recent authentication, unlike account-wide sign-in time.
      if(!hasRecentSupabaseAuthentication(tokenClaims(request).amr,Date.now(),5*60*1000))fail(409,'RECENT_LOGIN_REQUIRED');
      const {data:authRecord,error:authRecordError}=await admin.auth.admin.getUserById(actor);if(authRecordError)throw authRecordError;
      const appleIdentity=(authRecord.user?.identities??[]).find(identity=>identity.provider==='apple');
      const appleSubject=String(appleIdentity?.identity_data?.sub??'');
      const appleAuthorizationCode=text(input.appleAuthorizationCode,4096);
      const [profileResult, bookings] = await Promise.all([
        admin.from('users').select('balance,earningsbalance,commissionbalance,commissionowed,walletrestricted').eq('id',actor).single(),
        listAccountBookings(actor),
      ]);
      if (profileResult.error) throw profileResult.error;
      const profile = profileResult.data;
      if(Number(profile?.balance??0)>0||Number(profile?.earningsbalance??0)>0||Number(profile?.commissionbalance??0)>0||Number(profile?.commissionowed??0)>0||profile?.walletrestricted)fail(409,'Settle your wallet balances, commission or wallet restriction before deleting your account.');
      const {error}=await admin.rpc('close_account',{p_user_id:actor});
      if(error){
        if (error.message === 'Outstanding payment records must be resolved before account deletion') {
          const { data: topup } = await admin.from('payments').select('reference')
            .eq('customerid', actor).is('jobid', null).eq('provider', 'PAYNOW')
            .eq('data->>type', 'wallet_topup').in('wallet_attempt_status', ['PENDING', 'INITIATING', 'AUTHORIZED', 'CAPTURED', 'ESCROWED', 'DELIVERED', 'DISPUTED'])
            .limit(1).maybeSingle();
          if (topup) fail(409, `Your EcoCash payment ${topup.reference} is unresolved. Check it in Wallet before deleting your account.`);
        }
        const reasons = [
          'Outstanding wallet funds or restrictions must be settled before account deletion',
          'Active bookings or payments must be resolved before account deletion',
          'Outstanding payment records must be resolved before account deletion',
        ];
        if (reasons.includes(error.message)) fail(409, error.message);
        console.error('Account deletion failed during account closure', error.code, error.message);
        fail(503,'Account deletion could not be completed. Please contact support and try again.');
      }
      const prefixes = [
        ...['profile-photos', 'verification', 'job-photos', 'cleaner-portfolio'].map(folder => `${folder}/${actor}`),
        ...bookings.flatMap(({ id }) => ['job-completion', 'chat-photos', 'chat-audio', 'support-evidence']
          .map(folder => `${folder}/${id}/${actor}`)),
      ];
      try {
        await removeAccountMedia(prefixes);
      } catch (error) {
        console.error('Account media cleanup failed', error instanceof Error ? error.name : 'UnknownError');
        fail(503, 'Could not remove private media. Retry account deletion.');
      }
      // Soft deletion anonymizes Auth while preserving UUID references held by
      // retained bookings, support cases, payouts and accounting records.
      const {error:blockCleanupError}=await admin.from('userblocks').delete().or(`blockerid.eq.${actor},blockeduserid.eq.${actor}`);
      if(blockCleanupError){
        console.error('Account deletion failed during block cleanup', blockCleanupError.code);
        fail(503, 'Detail could not remove your blocked accounts list. Retry account deletion.');
      }
      const {error:deleteError}=await admin.auth.admin.deleteUser(actor,true);
      if(deleteError){
        console.error('Account deletion failed during sign-in removal', deleteError.code);
        fail(503, 'Detail could not remove your sign-in. Retry account deletion or contact support.');
      }
      let appleRevocation=appleIdentity?'MANUAL_REQUIRED':'NOT_REQUIRED';
      if(appleIdentity&&appleAuthorizationCode&&appleSubject){
        try{if(await revokeAppleAuthorizationCode(appleAuthorizationCode,appleSubject))appleRevocation='REVOKED';}
        catch(error){console.warn('Apple token revocation was not completed; account deletion still completed.',error instanceof Error?error.name:'unknown error');}
      }
      return {success:true,appleRevocation};
    }
    case 'joinWaitlist': {
      if(text(input.website,200)) return {success:true};
      const {data:betaConfig,error:betaConfigError}=await admin.from('configuration').select('value').eq('key','beta').maybeSingle();
      if(betaConfigError)throw betaConfigError;
      if(betaConfig?.value?.waitlistEnabled===false)fail(503,'The waitlist is temporarily closed. Please try again later.');
      if(input.privacyAccepted!==true)fail(400,'Accept the privacy notice to join the waitlist.');
      const email=text(input.email,254).toLowerCase(); const fullName=text(input.fullName,120); const token=text(input.turnstileToken,4000);
      if(!email.includes('@')||fullName.length<2||text(input.phone,40).length<7)fail(400,'Enter your name, email and phone number.');
      const turnstileSecret=Deno.env.get('TURNSTILE_SECRET');
      if(!turnstileSecret)fail(503,'Waitlist security is not configured.');
      if(!token)fail(400,'Complete the security check.');
      const response=await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({secret:turnstileSecret,response:token})});const verdict=await response.json();if(!verdict.success)fail(400,'Security check failed. Please try again.');
      await enforceRateLimit(request,`waitlist:${await hash(email)}`,'waitlist_signup',3,3600);
      const consent=input.marketingEmailPermission==='YES'; const unsubscribeToken=crypto.randomUUID()+crypto.randomUUID();
      const {data:created,error}=await admin.rpc('register_waitlist_entry',{p_email:email,p_full_name:fullName,p_phone:text(input.phone,40),p_country:text(input.country,80),p_city:text(input.city,100),p_area:text(input.area,120),p_participant_type:text(input.participantType,30),p_service_interest:text(input.serviceInterest,30),p_preferred_language:text(input.preferredLanguage,40),p_marketing_consent:consent,p_unsubscribe_token:unsubscribeToken,p_data:{campaign:input.campaign??{}}});
      if(error)throw error;
      // A repeated public signup must not overwrite contact/consent data or send
      // a confirmation email using details supplied by an unverified caller.
      if(created!==true)return {success:true,confirmationEmailSent:false,alreadyRegistered:true};
      const apiKey=secret('RESEND_API_KEY','EXPO_RESEND_API_KEY');
      let confirmationEmailSent=false;
      if(apiKey){
        try{
          const confirmation=await fetch('https://api.resend.com/emails',{method:'POST',headers:{authorization:`Bearer ${apiKey}`,'content-type':'application/json'},body:JSON.stringify({from:'Detail <hello@detailapp.co.zw>',to:[email],reply_to:'support@detailapp.co.zw',subject:'Your place on the Detail list',html:`<p>Hi ${fullName.replace(/[<>&"']/g,'')},</p><p>Thanks for joining the Detail waitlist.</p><p>— The Detail team</p>`})});
          confirmationEmailSent=confirmation.ok;
        }catch{/* The waitlist record is saved; report email delivery truthfully below. */}
      }
      return {success:true,confirmationEmailSent};
    }
    case 'adminProviderBilling': {
      await requireAdmin(authed(), undefined, true);
      const [records, reminders, usage] = await Promise.all([
        admin.from('provider_billing').select('*').order('due_on'),
        admin.from('provider_billing_reminders').select('billing_id,due_on,recipient,sent_at,attempts,last_error').order('due_on',{ascending:false}).limit(500),
        admin.from('usage_snapshots').select('captured_date,provider_meters').order('captured_date',{ascending:false}).limit(30),
      ]);
      if(records.error || reminders.error || usage.error) throw records.error ?? reminders.error ?? usage.error;
      return { records:records.data, reminders:reminders.data, usage:usage.data };
    }
    case 'adminSaveProviderBilling': {
      const actor = authed();
      await requireAdmin(actor, undefined, true);
      const id = text(input.id, 36) || crypto.randomUUID();
      const provider = text(input.provider, 100), keyLabel = text(input.key_label, 100);
      const due = text(input.due_on, 10), paid = text(input.paid_on, 10) || null;
      const amount = Number(input.amount), currency = text(input.currency,3).toUpperCase();
      const recipients = Array.isArray(input.recipients)
        ? [...new Set(input.recipients.map((value:unknown) => text(value,254).toLowerCase()))] as string[] : [];
      const dateOk = (value:string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
        && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;
      if(!provider || !dateOk(due) || (paid && !dateOk(paid)) || !Number.isFinite(amount) || amount<0
        || !/^[A-Z]{3}$/.test(currency) || recipients.length<1 || recipients.length>10
        || recipients.some(email=>!/^\S+@[^@\s]+\.[^@\s]+$/.test(email))) fail(400,'Enter a provider, valid dates, amount, currency and reminder recipients.');
      const {error} = await admin.from('provider_billing').upsert({
        id,provider,key_label:keyLabel,due_on:due,paid_on:paid,amount,currency,recipients,archived:input.archived===true,paid:input.paid===true,
      });
      if(error)throw error;
      const {error:auditError} = await admin.from('adminauditevents').insert({
        id:crypto.randomUUID(),actorid:actor,action:'provider_billing_saved',targetid:id,
        reason:'Provider billing updated',data:{provider,due,paid,amount,currency,archived:input.archived===true},
      });
      if(auditError)throw auditError;
      return {ok:true,id};
    }
    case 'adminUsage': {
      const actor=authed(); await requireAdmin(actor,undefined,true);
      const {data:snapshot,error:snapshotError}=await admin.from('usage_snapshots').select('captured_at,metrics,provider_meters').order('captured_at',{ascending:false}).limit(1).maybeSingle();
      if(!snapshotError&&snapshot){return {asOf:snapshot.captured_at,...snapshot.metrics,providerMeters:snapshot.provider_meters,source:'daily snapshot'};}
      const {data,error}=await admin.rpc('admin_database_usage'); if(error)throw error;
      return {asOf:new Date().toISOString(),...data,providerMeters:{},source:'live fallback'};
    }
    case 'adminAudienceStats': {
      const actor=authed(); await requireAdmin(actor);
      const {data,error}=await admin.rpc('admin_audience_stats',{p_today:harareDay(),p_days:14});if(error)throw error;
      return {asOf:new Date().toISOString(),timezone:'Africa/Harare',...data};
    }
    case 'adminOverview': {
      const actor=authed(); await requireAdmin(actor);
      const period=['7d','30d','12m'].includes(input.period)?input.period:'30d';
      const start=new Date(Date.now()-(period==='7d'?7:period==='12m'?365:30)*86400000).toISOString();
      const {data,error}=await admin.rpc('admin_marketplace_metrics',{p_start:start});if(error)throw error;
      const metrics=[{label:'Bookings today',value:Number(data.bookingsToday??0)},{label:'Upcoming bookings',value:Number(data.upcomingBookings??0)},{label:'Completed jobs',value:Number(data.completedJobs??0)},{label:'Cancelled jobs',value:Number(data.cancelledJobs??0)},{label:'Platform revenue',value:Math.round(Number(data.revenue??0)*100),format:'money'},{label:'Verification fees',value:Math.round(Number(data.verificationRevenue??0)*100),format:'money'},{label:'Commission',value:Math.round(Number(data.commissionRevenue??0)*100),format:'money'},{label:'Completed job value',value:Math.round(Number(data.completedJobValue??0)*100),format:'money'},{label:'Available cleaners',value:Number(data.activeCleaners??0)},{label:'Pending payments',value:Number(data.pendingPayments??0)}];
      const revenue=(Array.isArray(data.revenueSeries)?data.revenueSeries:[]).map((point:Json)=>({...point,amount:Math.round(Number(point.amount??0)*100)}));
      const attention=(Array.isArray(data.attention)?data.attention:[]).map((item:Json)=>({...item,caseId:item.caseId??item.id}));
      return {asOf:new Date().toISOString(),timezone:'Africa/Harare',currency:'USD',metrics,revenue,attention};
    }
    case 'adminUserDetail': {
      const actor=authed();
      const role=await requireAdmin(actor,'users.manage');
      const userId=text(input.userId,80);
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId))fail(400,'A valid user ID is required.');
      const {data:profile,error:profileError}=await admin.from('users').select('id,email,displayname,photourl,phone,role,accounttype,organizationid,issuspended,isbanned,accountdeletedat,verificationstatus,verificationlevel,cleaneronboardingcomplete,cleaneragreementaccepted,cleanerselfieat,cleanerkycexceptionat,servicecategories,serviceradiuskm,experienceyears,servicearea,status,jobscompleted,ratingaverage,ratingcount,responsetimeaverage,balance,earningsbalance,commissionbalance,commissionowed,hasagreedtoterms,createdat,updatedat').eq('id',userId).maybeSingle();
      if(profileError)throw profileError;if(!profile)fail(404,'User account not found.');
      const [jobResult,orgMemberResult,kycResult,exceptionAuditResult]=await Promise.all([
        admin.from('jobs').select('id,customerid,cleanerid,customername,cleanername,category,servicetype,scheduleddatetime,scheduledtime,status,budget,price,paymentmethod,paymentstatus,paidat,rating,ratedat,isfavoriterebook,createdat,updatedat,description', {count:'exact'}).or(`customerid.eq.${userId},cleanerid.eq.${userId}`).order('createdat',{ascending:false}).limit(100),
        admin.from('organizationmembers').select('id,organizationid,role,status,createdat').eq('userid',userId).order('createdat',{ascending:false}).limit(50),
        admin.from('privatekyc').select('provider,sessionid,status,consentedat,updatedat').eq('userid',userId).maybeSingle(),
        admin.from('adminauditevents').select('actorid,reason,createdat,data').eq('action','accept_cleaner_kyc_exception').eq('targetid',userId).order('createdat',{ascending:false}).limit(1).maybeSingle(),
      ]);
      if(jobResult.error)throw jobResult.error;if(orgMemberResult.error)throw orgMemberResult.error;if(kycResult.error)throw kycResult.error;if(exceptionAuditResult.error)throw exceptionAuditResult.error;
      const jobs=jobResult.data??[],jobIds=jobs.map((job:Json)=>job.id).filter((id:unknown):id is string=>typeof id==='string');
      const isElevated=role.elevated===true,permissions=new Set<string>(Array.isArray(role.permissions)?role.permissions:[]);
      const canReadFinance=isElevated||permissions.has('finance.read'),canReadSupport=isElevated||permissions.has('support.manage'),canReadBookingEvents=isElevated||permissions.has('bookings.manage');
      const [customerJobCount,cleanerJobCount]=await Promise.all([
        admin.from('jobs').select('id',{count:'exact',head:true}).eq('customerid',userId),
        admin.from('jobs').select('id',{count:'exact',head:true}).eq('cleanerid',userId),
      ]);
      if(customerJobCount.error)throw customerJobCount.error;if(cleanerJobCount.error)throw cleanerJobCount.error;
      const [customerCompletedCount,cleanerCompletedCount]=await Promise.all([
        admin.from('jobs').select('id',{count:'exact',head:true}).eq('customerid',userId).eq('status','COMPLETED'),
        admin.from('jobs').select('id',{count:'exact',head:true}).eq('cleanerid',userId).eq('status','COMPLETED'),
      ]);
      if(customerCompletedCount.error)throw customerCompletedCount.error;if(cleanerCompletedCount.error)throw cleanerCompletedCount.error;
      const counterpartyIds=[...new Set(jobs.flatMap((job:Json)=>[job.customerid,job.cleanerid]).filter((id:unknown):id is string=>typeof id==='string'&&id!==userId))];
      const [counterpartyResult,reviewsResult,bidsAsCleanerResult,bidsOnCustomerJobsResult,eventsResult,organizationResult,financeResult,supportResult,conversationResult,notificationResult]=await Promise.all([
        counterpartyIds.length?admin.from('users').select('id,displayname,role').in('id',counterpartyIds):Promise.resolve({data:[],error:null}),
        admin.from('reviews').select('id,jobid,customerid,cleanerid,rating,comment,createdat',{count:'exact'}).or(`customerid.eq.${userId},cleanerid.eq.${userId}`).order('createdat',{ascending:false}).limit(100),
        admin.from('bids').select('id,jobid,cleanerid,bidprice,estimatedarrival,message,status,createdat,updatedat').eq('cleanerid',userId).order('createdat',{ascending:false}).limit(100),
        jobIds.length?admin.from('bids').select('id,jobid,cleanerid,bidprice,estimatedarrival,message,status,createdat,updatedat').in('jobid',jobIds).order('createdat',{ascending:false}).limit(200):Promise.resolve({data:[],error:null}),
        canReadBookingEvents&&jobIds.length?admin.from('jobevents').select('id,jobid,actorid,actorrole,type,previousstate,newstate,reason,createdat').in('jobid',jobIds).order('createdat',{ascending:false}).limit(300):Promise.resolve({data:[],error:null}),
        profile.organizationid?admin.from('organizations').select('id,name,registrationnumber,phone,country,city,createdat').eq('id',profile.organizationid).maybeSingle():Promise.resolve({data:null,error:null}),
        canReadFinance?Promise.all([
          admin.from('payments').select('id,jobid,customerid,cleanerid,provider,reference,amount,currency,status,createdat,updatedat').or(`customerid.eq.${userId},cleanerid.eq.${userId}`).order('createdat',{ascending:false}).limit(100),
          admin.from('wallettransactions').select('id,jobid,paymentid,payoutrequestid,type,amount,balancetype,status,description,createdat').eq('userid',userId).order('createdat',{ascending:false}).limit(100),
          jobIds.length?admin.from('platformtransactions').select('id,jobid,type,amount,status,createdat,data').in('jobid',jobIds).eq('type','COMMISSION').order('createdat',{ascending:false}).limit(100):Promise.resolve({data:[],error:null}),
        ]):Promise.resolve(null),
        canReadSupport?admin.from('supportcases').select('id,jobid,customerid,cleanerid,ownerid,status,reason,data,createdat').or(`customerid.eq.${userId},cleanerid.eq.${userId}`).order('createdat',{ascending:false}).limit(100):Promise.resolve({data:[],error:null}),
        canReadSupport?admin.rpc('admin_user_message_page',{p_user_id:userId,p_before_created_at:null,p_before_id:null,p_limit:100}):Promise.resolve({data:[],error:null}),
        admin.from('notifications').select('id,title,body,type,jobid,read,createdat').eq('userid',userId).order('createdat',{ascending:false}).limit(100),
      ]);
      const queryErrors=[counterpartyResult,reviewsResult,bidsAsCleanerResult,bidsOnCustomerJobsResult,eventsResult,organizationResult,supportResult,conversationResult,notificationResult].filter((result:any)=>result?.error);
      if(queryErrors.length)throw queryErrors[0].error;
      const paymentRows=financeResult?.[0]?.data??[],walletRows=financeResult?.[1]?.data??[],commissionRows=financeResult?.[2]?.data??[];
      const financeError=financeResult?.find((result:any)=>result.error)?.error;if(financeError)throw financeError;
      const counterpartyMap=new Map((counterpartyResult.data??[]).map((row:Json)=>[row.id,row.displayname||row.id]));
      const bidMap=new Map<string,Json>();for(const bid of [...(bidsAsCleanerResult.data??[]),...(bidsOnCustomerJobsResult.data??[])])bidMap.set(bid.id,bid);
      let didit:Json={record:kycResult.data?{provider:kycResult.data.provider,status:kycResult.data.status,sessionId:kycResult.data.sessionid,consentedAt:kycResult.data.consentedat,updatedAt:kycResult.data.updatedat,appLinked:true}:null,sessions:[],sessionsHasMore:false,decision:null,user:null,networks:[],error:null};
      const diditKey=secret('DIDIT_API_KEY','DIDIT_KYC_SECRET_KEY');
      if(!diditKey)didit.error='Didit API access is not configured.';
      else {
        let listing:{sessions:Json[];hasMore:boolean}|null=null;
        try{listing=await listDiditSessions(diditKey,userId);didit.sessions=listing.sessions;didit.sessionsHasMore=listing.hasMore;}
        catch(error){didit.sessionsError=error instanceof ApiError?error.message:'Didit verification history could not be loaded.';}
        try{didit.user=await getDiditVendorUser(diditKey,userId);}
        catch(error){didit.userError=error instanceof ApiError?error.message:'Didit profile could not be loaded.';}
        if(didit.user?.didit_internal_id){
          const diditOrganizationId=Deno.env.get('DIDIT_ORGANIZATION_ID')??'',diditApplicationId=Deno.env.get('DIDIT_APPLICATION_ID')??'';
          if(!diditOrganizationId||!diditApplicationId)didit.networkError='Add DIDIT_ORGANIZATION_ID and DIDIT_APPLICATION_ID to the Supabase Edge Function environment to load Didit fraud network memberships.';
          else try{didit.networks=await getDiditNetworks(diditKey,diditOrganizationId,diditApplicationId,String(didit.user.didit_internal_id));}
          catch(error){didit.networkError=error instanceof ApiError?error.message:'Didit network matches could not be loaded.';}
        }
        const currentSessionId=kycResult.data?.provider==='didit'&&kycResult.data?.sessionid?kycResult.data.sessionid:listing?.sessions[0]?.session_id;
        if(currentSessionId){
          const belongsToUser=(kycResult.data?.provider==='didit'&&kycResult.data?.sessionid===currentSessionId)||(listing?.sessions.some((session:Json)=>session.session_id===currentSessionId)??false);
          if(!belongsToUser)didit.decisionError='The saved Didit session is not linked to this user in the provider account.';
          else try{didit.decision=await getDiditDecision(diditKey,currentSessionId);}
          catch(error){didit.decisionError=error instanceof ApiError?error.message:'Didit could not be reached. Use Refresh to try again.';}
          if(!didit.record&&didit.decision)didit.record={provider:'didit',status:didit.decision.status,sessionId:currentSessionId,consentedAt:null,updatedAt:didit.decision.updated_at??didit.decision.created_at??null,appLinked:false};
        }
      }
      const hasCleanerHistory=(cleanerJobCount.count??0)>0||profile.verificationstatus!=='NOT_STARTED'||profile.cleaneronboardingcomplete||profile.cleaneragreementaccepted;
      const marketplaceRoles=[...new Set([profile.role,...((customerJobCount.count??0)>0?['CUSTOMER']:[]),...(hasCleanerHistory?['CLEANER']:[])])];
      const chatMessages=await Promise.all((conversationResult.data??[]).map(async(message:Json)=>({
        ...message,
        attachmentKind:message.imageurl?(String(message.imageurl).includes('/chat-audio/')?'VOICE':'PHOTO'):null,
        attachmentUrl:message.imageurl?await signedMediaUrl(message.imageurl,600).catch(()=>null):null,
      })));
      const timeline:Json[]=[];
      for(const job of jobs)timeline.push({id:`booking-${job.id}`,type:'BOOKING',at:job.createdat,label:`${job.servicetype||job.category||'Cleaning'} booking created`,detail:`${job.customerid===userId?'Customer':'Cleaner'} · ${job.status}`,jobId:job.id});
      for(const event of eventsResult.data??[])timeline.push({id:`event-${event.id}`,type:event.type,at:event.createdat,label:String(event.type).replaceAll('_',' ').toLowerCase(),detail:event.reason||`${event.previousstate??''}${event.newstate?` → ${event.newstate}`:''}`.trim(),jobId:event.jobid});
      for(const review of reviewsResult.data??[])timeline.push({id:`review-${review.id}`,type:'REVIEW',at:review.createdat,label:`${review.rating}/5 review`,detail:review.comment??'',jobId:review.jobid});
      for(const payment of paymentRows)timeline.push({id:`payment-${payment.id}`,type:'PAYMENT',at:payment.createdat,label:`Payment ${payment.status}`,detail:`${payment.currency} ${Number(payment.amount).toFixed(2)}`,jobId:payment.jobid});
      for(const message of conversationResult.data??[])timeline.push({id:`message-${message.id}`,type:'CHAT',at:message.createdat,label:`Message from ${message.sendername||message.senderid}`,detail:message.text,jobId:message.jobid});
      for(const notification of notificationResult.data??[])timeline.push({id:`notification-${notification.id}`,type:'NOTIFICATION',at:notification.createdat,label:notification.title,detail:`${notification.read?'Read':'Unread'} · ${notification.body}`,jobId:notification.jobid});
      if(kycResult.data?.consentedat)timeline.push({id:'didit-start',type:'KYC',at:kycResult.data.consentedat,label:'Didit verification started',detail:kycResult.data.status});
      timeline.sort((a,b)=>Date.parse(b.at||'')-Date.parse(a.at||''));
      return {
        profile:{id:profile.id,email:profile.email,displayName:profile.displayname,photoURL:profile.photourl,phone:profile.phone,currentRole:profile.role,marketplaceRoles,accountType:profile.accounttype,organizationId:profile.organizationid,organization:organizationResult.data??null,organizationMemberships:orgMemberResult.data??[],isSuspended:profile.issuspended,isBanned:profile.isbanned,deletedAt:profile.accountdeletedat,verificationStatus:profile.verificationstatus,verificationLevel:profile.verificationlevel,cleanerOnboardingComplete:profile.cleaneronboardingcomplete,cleanerAgreementAccepted:profile.cleaneragreementaccepted,cleanerSelfieAt:profile.cleanerselfieat,cleanerKycExceptionAt:profile.cleanerkycexceptionat,serviceCategories:profile.servicecategories,serviceRadiusKm:profile.serviceradiuskm,experienceYears:profile.experienceyears,serviceArea:profile.servicearea,availability:profile.status,jobsCompleted:profile.jobscompleted,ratingAverage:profile.ratingaverage,ratingCount:profile.ratingcount,responseTimeAverage:profile.responsetimeaverage,termsAccepted:profile.hasagreedtoterms,createdAt:profile.createdat,updatedAt:profile.updatedat},
        summary:{customerBookings:customerJobCount.count??0,cleanerBookings:cleanerJobCount.count??0,completedAsCustomer:customerCompletedCount.count??0,completedAsCleaner:cleanerCompletedCount.count??0,bookingsReturned:jobs.length,totalBookings:jobResult.count??0,bids:bidMap.size,reviews:reviewsResult.count??0,reviewsReturned:(reviewsResult.data??[]).length},
        bookings:jobs.map((job:Json)=>({...job,side:job.customerid===userId?'CUSTOMER':'CLEANER',otherParty:counterpartyMap.get(job.customerid===userId?job.cleanerid:job.customerid)??'—'})),
        bids:[...bidMap.values()].sort((a,b)=>Date.parse(b.createdat)-Date.parse(a.createdat)),
        reviews:reviewsResult.data??[],
        notifications:notificationResult.data??[],
        jobEvents:eventsResult.data??[],
        didit,
        cleanerKycExceptionAudit:exceptionAuditResult.data??null,
        finance:canReadFinance?{balances:{wallet:profile.balance,earnings:profile.earningsbalance,commissionCredit:profile.commissionbalance,commissionDue:profile.commissionowed},payments:paymentRows,walletTransactions:walletRows,commissions:commissionRows}:null,
        support:canReadSupport?{cases:supportResult.data??[],messages:chatMessages,messagesNextCursor:(chatMessages.length)===100?{createdAt:chatMessages.at(-1)?.createdat,id:chatMessages.at(-1)?.id}:null}:null,
        permissions:{finance:canReadFinance,financeWrite:isElevated||permissions.has('finance.write'),support:canReadSupport,bookingEvents:canReadBookingEvents},
        timeline:timeline.slice(0,300),
      };
    }
    case 'adminUserChatHistory': {
      const actor=authed();await requireAdmin(actor,'support.manage');
      const userId=text(input.userId,80);
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId))fail(400,'A valid user ID is required.');
      const beforeCreatedAt=text(input.beforeCreatedAt,80),beforeId=text(input.beforeId,80);
      if(Boolean(beforeCreatedAt)!==Boolean(beforeId)||(beforeCreatedAt&&(!Number.isFinite(Date.parse(beforeCreatedAt))||!/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(beforeId))))fail(400,'A valid chat history cursor is required.');
      const {data,error}=await admin.rpc('admin_user_message_page',{p_user_id:userId,p_before_created_at:beforeCreatedAt||null,p_before_id:beforeId||null,p_limit:100});
      if(error)throw error;
      const messages=await Promise.all((data??[]).map(async(message:Json)=>({
        ...message,
        attachmentKind:message.imageurl?(String(message.imageurl).includes('/chat-audio/')?'VOICE':'PHOTO'):null,
        attachmentUrl:message.imageurl?await signedMediaUrl(message.imageurl,600).catch(()=>null):null,
      })));
      const last=messages.at(-1);
      return {messages,nextCursor:messages.length===100&&last?{createdAt:last.createdat,id:last.id}:null};
    }
    case 'adminDiditSessionDetail': {
      const actor=authed();await requireAdmin(actor,'users.manage');
      const userId=text(input.userId,80),sessionId=text(input.sessionId,80);
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId))fail(400,'A valid user and Didit session ID are required.');
      const key=secret('DIDIT_API_KEY','DIDIT_KYC_SECRET_KEY');if(!key)fail(503,'Didit API access is not configured.');
      const {data:linkedKyc,error:linkedKycError}=await admin.from('privatekyc').select('provider,sessionid').eq('userid',userId).maybeSingle();if(linkedKycError)throw linkedKycError;
      const isCurrentLinkedSession=linkedKyc?.provider==='didit'&&linkedKyc.sessionid===sessionId;
      if(!isCurrentLinkedSession){
        const listing=await listDiditSessions(key,userId);
        if(!listing.sessions.some((session:Json)=>session.session_id===sessionId))fail(404,'That Didit session is not linked to this user.');
      }
      const decision=await getDiditDecision(key,sessionId);
      return {decision};
    }
    case 'adminQuery': {
      const module=text(input.module,40);
      const readPermissions:Record<string,string>={bookings:'bookings.manage',customers:'users.manage',cleaners:'users.manage',payments:'finance.read',support:'support.manage',products:'finance.read',analytics:'finance.read',waitlist:'marketing.read'};
      const actor=authed(); await requireAdmin(actor,readPermissions[module]);
      if(module==='settings'){
        await requireAdmin(actor,undefined,true);
        const [{data:operations,error:operationsError},{data:beta,error:betaError}]=await Promise.all([
          admin.from('configuration').select('value').eq('key','operations').maybeSingle(),
          admin.from('configuration').select('value').eq('key','beta').maybeSingle(),
        ]);
        if(operationsError)throw operationsError;if(betaError)throw betaError;
        return {...(operations?.value??{switches:{},supportCopy:''}),voiceCallLimitSeconds:voiceCallLimitSeconds(operations?.value?.voiceCallLimitSeconds),commissionDebtLimit:Number(operations?.value?.commissionDebtLimit)||10,bookingEnabled:beta?.value?.bookingEnabled===true,specialtyServicesEnabled:beta?.value?.specialtyServicesEnabled===true};
      }
      const table:Record<string,string>={bookings:'jobs',customers:'users',cleaners:'users',payments:'payments',products:'productsales',analytics:'reportingaggregates',support:'supportcases',waitlist:'betawaitlist'};
      const target=table[module]; if(!target)fail(400,'Unknown dashboard module.');
      const requestedPageSize=Number(input.pageSize??25),pageSize=Number.isFinite(requestedPageSize)?Math.min(100,Math.max(1,Math.floor(requestedPageSize))):25;
      let q=admin.from(target).select('*').order('createdat',{ascending:false}).order('id',{ascending:false}).limit(pageSize+1);
      if(module==='customers')q=q.eq('role','CUSTOMER');
      const filters=input.filters&&typeof input.filters==='object'?input.filters as Json:{};
      if(module==='cleaners')scopeAdminCleanerRoster(q,text(filters.Roster,30).toUpperCase());
      const status=text(filters.Status,30).toUpperCase();
      const allowedStatuses:Record<string,string[]>={bookings:['PENDING','CONFIRMED','ASSIGNED','EN_ROUTE','IN_PROGRESS','COMPLETED','CANCELLED'],cleaners:['AVAILABLE','BUSY','OFFLINE'],payments:['INITIATING','PENDING','CAPTURED','AUTHORIZED','ESCROWED','DELIVERED','PAID','DISPUTED','FAILED','REFUNDED'],products:['PENDING','PAID','CANCELLED'],support:['OPEN','URGENT','IN_PROGRESS','RESOLVED','CLOSED'],waitlist:['PENDING','CONFIRMED','UNSUBSCRIBED']};
      if(status&&allowedStatuses[module]?.includes(status))q=q.eq('status',status);
      const service=text(filters.Service,60).toUpperCase();if(['HOUSE','CAR','LAUNDRY','CARPET'].includes(service)){if(module==='bookings')q=q.eq('category',service);else if(module==='cleaners')q=q.contains('servicecategories',[service]);}
      const verification=text(filters.Verification,30).toUpperCase();if(verification&&module==='cleaners')q=q.eq('verificationstatus',verification);
      const cleanerState=text(filters.Status,30).toUpperCase();if(cleanerState&&module==='cleaners'&&['AVAILABLE','BUSY','OFFLINE'].includes(cleanerState))q=q.eq('status',cleanerState);
      const accountState=text(filters['Account state'],30).toUpperCase();if(accountState==='SUSPENDED'&&module==='customers')q=q.or('isbanned.eq.true,issuspended.eq.true');else if(accountState==='ACTIVE'&&module==='customers')q=q.eq('isbanned',false).eq('issuspended',false);
      const paymentType=text(filters.Type,30).toUpperCase();if(paymentType&&module==='payments')q=q.eq('provider',paymentType);
      const coverage=text(filters.Coverage,100).replace(/[%,()]/g,' ').trim();if(coverage&&module==='cleaners')q=q.ilike('servicearea',`%${coverage}%`);
      const owner=text(filters.Owner,80);if(owner&&module==='support'&&/^[0-9a-f-]{36}$/i.test(owner))q=q.eq('ownerid',owner);
      const reason=text(filters.Reason,100).replace(/[%,()]/g,' ').trim();if(reason&&module==='support')q=q.ilike('reason',`%${reason}%`);
      const cleaner=text(filters.Cleaner,80);if(cleaner&&module==='products'&&/^[0-9a-f-]{36}$/i.test(cleaner))q=q.eq('cleanerid',cleaner);
      const product=text(filters.Product,80);if(product&&module==='products')q=q.eq('productid',product);
      const period=text(filters.Period,10).toUpperCase();if(period&&module==='analytics'&&['7D','30D','12M'].includes(period))q=q.eq('period',period);
      const dateRange=text(filters.Date,10).toUpperCase();if(dateRange==='TODAY'){const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Africa/Harare',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());const part=(type:string)=>parts.find(item=>item.type===type)?.value??'';q=q.gte('createdat',new Date(`${part('year')}-${part('month')}-${part('day')}T00:00:00+02:00`).toISOString());}else{const days=dateRange==='7D'?7:dateRange==='30D'?30:0;if(days)q=q.gte('createdat',new Date(Date.now()-days*86400000).toISOString());}
      const cursor=text(input.cursor,120); if(cursor){if(!/^[A-Za-z0-9_-]{1,120}$/.test(cursor))fail(400,'Invalid page cursor.');const {data:prior}=await admin.from(target).select('createdat').eq('id',cursor).maybeSingle();if(prior?.createdat)q=q.or(`createdat.lt.${prior.createdat},and(createdat.eq.${prior.createdat},id.lt.${cursor})`);}
      if(input.search){const clean=text(input.search,100).replace(/[%,()]/g,' ').replace(/\s+/g,' ').trim();const term=`%${clean}%`;if(module==='waitlist')q=q.or(`email.ilike.${term},fullname.ilike.${term},phone.ilike.${term}`);else if(module==='customers'||module==='cleaners')q=q.or(`email.ilike.${term},displayname.ilike.${term},phone.ilike.${term}`);else if(module==='bookings'){if(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clean))q=q.eq('id',clean);else if(/^[0-9a-f-]{4,36}$/i.test(clean)){const {data:matchingIds,error:searchError}=await admin.rpc('admin_search_booking_ids',{p_search:clean,p_limit:5000});if(searchError)throw searchError;const ids=(matchingIds??[]).map((row:Json)=>row.id).filter((id:unknown):id is string=>typeof id==='string');if(!ids.length)return {rows:[],nextCursor:null};q=q.in('id',ids);}else q=q.or(`customername.ilike.${term},cleanername.ilike.${term}`);}else if(module==='support')q=q.or(`id.ilike.${term},reason.ilike.${term}`);else if(module==='payments')q=q.or(`id.ilike.${term},reference.ilike.${term}`);}
      const {data,error}=await q; if(error)throw error;
      const page=(data??[]).slice(0,pageSize);
      const paymentRefunds=new Map<string,{confirmed:number;latest?:Json}>();
      if(module==='payments'&&page.length){const ids=page.map((row:Json)=>row.id);const {data:refundRows,error:refundError}=await admin.from('paynowrefundtransactions').select('paymentid,amount,status,providerreference,createdat').in('paymentid',ids).order('createdat',{ascending:false});if(refundError)throw refundError;for(const refund of refundRows??[]){const entry=paymentRefunds.get(refund.paymentid)??{confirmed:0};if(refund.status==='CONFIRMED')entry.confirmed+=Number(refund.amount)||0;if(!entry.latest)entry.latest=refund;paymentRefunds.set(refund.paymentid,entry);}}
      const supportContext=new Map<string,Json>();
      const profileMap=new Map<string,Json>();
      if(module==='support'&&page.length){
        const profileIds=[...new Set(page.flatMap((row:Json)=>[row.customerid,row.cleanerid,row.ownerid,row.data?.reporterId,row.data?.reportedUserId,...(Array.isArray(row.data?.assignmentHistory)?row.data.assignmentHistory.map((entry:Json)=>entry.assignee):[])]).filter((id:unknown):id is string=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)))];
        const jobIds=[...new Set(page.map((row:Json)=>row.jobid).filter((id:unknown):id is string=>typeof id==='string'&&/^[0-9a-f-]{36}$/i.test(id)))];
        let profiles:Json[]=[];let jobs:Json[]=[];
        if(profileIds.length){const result=await admin.from('users').select('id,displayname,email,phone').in('id',profileIds);if(result.error)throw result.error;profiles=result.data??[];}
        if(jobIds.length){const result=await admin.from('jobs').select('id,status,paymentstatus,paymentmethod,scheduleddatetime').in('id',jobIds);if(result.error)throw result.error;jobs=result.data??[];}
        profiles.forEach(profile=>profileMap.set(profile.id,profile));const jobMap=new Map(jobs.map(job=>[job.id,job]));
        for(const row of page){
          const customer=profileMap.get(row.customerid),cleanerProfile=profileMap.get(row.cleanerid),reporter=profileMap.get(row.data?.reporterId),reportedUser=profileMap.get(row.data?.reportedUserId),job=jobMap.get(row.jobid);
          const evidenceUrls:string[]=[];const reporterId=typeof row.data?.reporterId==='string'?row.data.reporterId:'';
          const evidencePaths=Array.isArray(row.data?.evidence)?row.data.evidence.filter((path:unknown)=>typeof path==='string'&&/^detail-media\/support-evidence\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[A-Za-z0-9_-]{1,120}$/i.test(path)&&path.startsWith(`detail-media/support-evidence/${row.jobid}/${reporterId}/`)):[];
          const signedEvidence=await Promise.all(evidencePaths.map(async(path:string)=>{const signed=await admin.storage.from('detail-media').createSignedUrl(path.slice('detail-media/'.length),600);if(signed.error){console.warn('support evidence signing failed',signed.error.message);return null;}return signed.data?.signedUrl??null;}));
          evidenceUrls.push(...signedEvidence.filter((path):path is string=>typeof path==='string'));
          let reportedImageUrl:string|null=null;
          const reportedImagePath=typeof row.data?.reportedImagePath==='string'?row.data.reportedImagePath:'';
          const reportedUserId=typeof row.data?.reportedUserId==='string'?row.data.reportedUserId:'';
          if(reportedImagePath&&reportedImagePath.startsWith(`detail-media/chat-photos/${row.jobid}/${reportedUserId}/`)&&/^detail-media\/chat-photos\/[0-9a-f-]{36}\/[0-9a-f-]{36}\/[A-Za-z0-9._-]+$/i.test(reportedImagePath)){
            const signed=await admin.storage.from('detail-media').createSignedUrl(reportedImagePath.slice('detail-media/'.length),600);
            if(signed.error)console.warn('reported chat photo signing failed',signed.error.message);else reportedImageUrl=signed.data?.signedUrl??null;
          }
          supportContext.set(row.id,{customer,cleaner:cleanerProfile,reporter,reportedUser,job,evidenceUrls,reportedImageUrl});
        }
      }
      const rows=page.map((row:Json)=>{
        if(module==='waitlist')return {id:row.id,participantType:row.participanttype,fullName:row.fullname,email:row.email,phone:row.phone,country:row.country,city:row.city,area:row.area,preferredLanguage:row.preferredlanguage,serviceInterest:row.serviceinterest,marketingEmailPermission:row.marketingemailpermission,status:row.status,createdAt:row.createdat};
        if(module==='customers')return {id:row.id,createdAt:row.createdat,Customer:row.displayname??'Customer',Contact:[row.email,row.phone].filter(Boolean).join(' · '),State:row.isbanned?'SUSPENDED':row.issuspended?'SUSPENDED':'ACTIVE',Joined:row.createdat?new Date(row.createdat).toLocaleDateString('en-US',{timeZone:'Africa/Harare'}):'—'};
        if(module==='cleaners')return {id:row.id,createdAt:row.createdat,Cleaner:row.displayname??'Cleaner',Mode:row.role==='CLEANER'?'Cleaner':'Customer',canDeactivate:row.role==='CLEANER',Verification:row.verificationstatus??'PENDING',Coverage:row.servicearea??'—',Availability:row.role==='CLEANER'?(row.status??'OFFLINE'):'OFFLINE',Assignments:row.jobscompleted??0,Rating:row.ratingaverage??0,Earnings:'Restricted'};
        if(module==='payments'){const refund=paymentRefunds.get(row.id);return {id:row.id,createdAt:row.createdat,Payment:row.reference??row.id,Booking:row.jobid??'—',Customer:row.customerid??'—',Captured:['ESCROWED','DELIVERED','PAID','DISPUTED','REFUNDED'].includes(row.status)?row.amount:0,Refunded:refund?refund.confirmed:Number(row.data?.refundSummary?.confirmedAmount??0),'Refund request':refund?.latest?`${Number(refund.latest.amount).toFixed(2)} ${refund.latest.status}`:'—','Processor ref':row.reference??'—',Status:row.status};}
        if(module==='bookings')return {id:row.id,createdAt:row.createdat,Booking:row.id,Customer:row.customername??row.customerid??'—',Cleaner:row.cleanername??row.cleanerid??'—',Service:row.servicetype??row.category??'—',Scheduled:row.scheduleddatetime??row.scheduledtime??'—',Status:row.status,Payment:row.paymentstatus??row.paymentmethod??'—'};
        if(module==='support'){
          const context=supportContext.get(row.id)??{},customer=context.customer??{},cleanerProfile=context.cleaner??{},reporter=context.reporter??{},reportedUser=context.reportedUser??{},job=context.job??{};
          return {id:row.id,createdAt:row.createdat,Case:row.id,Booking:row.jobid??'General support',Reason:row.reason??'Support request',Opened:row.createdat,Customer:customer.displayname??'—',Cleaner:cleanerProfile.displayname??'—',Type:String(row.data?.type??row.data?.category??'GENERAL'),Owner:row.ownerid?(profileMap.get(row.ownerid)?.displayname??row.ownerid):'Unassigned',Status:row.status,
            reporterName:reporter.displayname??'Unknown reporter',reporterContact:[reporter.email,reporter.phone].filter(Boolean).join(' · '),
            reportedUserName:reportedUser.displayname??'—',reportedUserContact:[reportedUser.email,reportedUser.phone].filter(Boolean).join(' · '),
            customerName:customer.displayname??'—',customerContact:[customer.email,customer.phone].filter(Boolean).join(' · '),
            cleanerName:cleanerProfile.displayname??'—',cleanerContact:[cleanerProfile.email,cleanerProfile.phone].filter(Boolean).join(' · '),
            category:row.data?.category??row.data?.type??'GENERAL',description:row.data?.description??row.reason??'',
            bookingStatus:job.status??'—',paymentStatus:job.paymentstatus??'—',paymentMethod:job.paymentmethod??'—',scheduledAt:job.scheduleddatetime??null,
            evidenceCount:Array.isArray(row.data?.evidence)?row.data.evidence.length:0,evidenceUrls:context.evidenceUrls??[],
            assignmentHistory:Array.isArray(row.data?.assignmentHistory)?row.data.assignmentHistory.slice(-20).map((entry:Json)=>({assignee:profileMap.get(entry.assignee)?.displayname??entry.assignee,assignedAt:entry.assignedAt,reason:entry.reason})):[],
            data:{type:row.data?.type,severity:row.data?.severity,reportedUserId:row.data?.reportedUserId,category:row.data?.category,targetMessageId:row.data?.targetMessageId,messageHasImage:row.data?.messageHasImage,reportedTextExcerpt:row.data?.reportedTextExcerpt,reportedImageUrl:context.reportedImageUrl??null}};
        }
        // Never return push credentials, exact coordinates, or arbitrary profile metadata.
        if(module==='customers'||module==='cleaners')return {id:row.id,createdAt:row.createdat};
        return {...row,id:row.id,createdAt:row.createdat};
      });
      return {rows,nextCursor:(data?.length??0)>pageSize?rows.at(-1)?.id??null:null};
    }
    case 'adminListCleanerCreditCampaigns': {
      await requireAdmin(authed(), 'finance.write');
      const { data, error } = await admin.from('cleaner_credit_campaigns')
        .select('id,name,audience,timing,amount,max_claims,granted,starts_at,ends_at,ended_at')
        .order('starts_at', {ascending:false}).limit(100);
      if(error) throw error;
      return {campaigns:data};
    }
    case 'adminCreateCleanerCreditCampaign': {
      const actor=authed();
      await requireAdmin(actor,'finance.write');
      await requireRecentAdminAuth(actor);
      await enforceRateLimit(request,actor,'create_cleaner_credit_campaign',8,3600);
      const id=text(input.id,36), name=text(input.name,100), audience=text(input.audience,20), timing=text(input.timing,20);
      const amount=Number(input.amount), days=Number(input.days), maxClaims=Number(input.maxClaims);
      const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const targets=Array.isArray(input.targets) ? [...new Set(input.targets)] : [];
      if(!uuid.test(id)||!name||!['new','registered','specific','all'].includes(audience)||!['before','after'].includes(timing)
        ||(timing==='before'&&audience==='registered')||!Number.isFinite(amount)||amount!==round2(amount)||amount<0.01||amount>1000
        ||!Number.isInteger(days)||days<1||days>365||!Number.isInteger(maxClaims)||maxClaims<1||maxClaims>5000
        ||targets.length>5000||targets.some(x=>typeof x!=='string'||!uuid.test(x))||((audience==='specific')!==(targets.length>0))) {
        fail(400,'Enter a valid campaign amount, audience, duration and grant limit.');
      }
      const { data,error } = await admin.rpc('create_cleaner_credit_campaign',{
        p_actor:actor,p_id:id,p_name:name,p_audience:audience,p_timing:timing,p_amount:amount,p_duration:days,p_max:maxClaims,p_targets:targets,
      });
      if(error) {
        if(/Invalid credit campaign settings|Increase the grant limit|Campaign ID unavailable/.test(error.message)) fail(400,error.message);
        throw error;
      }
      return data;
    }
    case 'adminEndCleanerCreditCampaign': {
      const actor=authed(), id=text(input.id,36);
      await requireAdmin(actor,'finance.write');
      await requireRecentAdminAuth(actor);
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) fail(400,'Invalid campaign ID.');
      const {data,error}=await admin.rpc('end_cleaner_credit_campaign',{p_actor:actor,p_id:id});
      if(error) throw error;
      return {ended:data};
    }
    case 'adminRecheckPaynowTopup': {
      const actor=authed();
      await requireAdmin(actor,'users.manage');
      await requireAdmin(actor,'finance.write');
      await requireRecentAdminAuth(actor);
      await enforceRateLimit(request,actor,'admin_paynow_topup_recheck',12,3600);

      const paymentId=text(input.paymentId,80), userId=text(input.userId,80);
      if(!/^topup_[0-9a-f]{32}$/i.test(paymentId)||!(/^[0-9a-f-]{36}$/i.test(userId)))fail(400,'Select a valid wallet top-up.');
      const {data:payment,error}=await admin.from('payments')
        .select('id,customerid,jobid,provider,reference,amount,currency,status,pollurl,data')
        .eq('id',paymentId).eq('customerid',userId).eq('provider','PAYNOW').is('jobid',null).maybeSingle();
      if(error)throw error;
      if(!payment||payment.data?.type!=='wallet_topup'||payment.data?.channel!=='ECOCASH'||payment.currency!=='USD')fail(404,'EcoCash wallet top-up not found for this user.');
      if(payment.status==='PAID')return {status:'PAID',applied:false};
      if(!['INITIATING','PENDING'].includes(payment.status))fail(409,'This payment is no longer pending in Detail. Review its final status in Paynow.');
      if(!payment.pollurl)fail(409,'This payment has no Paynow status link. Verify it with Paynow support; do not charge the customer again.');

      const {error:auditError}=await admin.from('adminauditevents').insert({
        id:crypto.randomUUID(), action:'recheck_paynow_wallet_topup', actorid:actor, targetid:payment.id,
        reason:'Recheck this EcoCash wallet top-up with Paynow', data:{userId},
      });
      if(auditError)throw auditError;
      const pollUrl=trustedPaynowUrl(payment.pollurl);
      let result:Awaited<ReturnType<typeof pollPaynowStatus>>;
      try{result=await pollPaynowStatus(paynowClient(),pollUrl,paynowFetch);}
      catch{fail(502,'Could not verify this payment with Paynow. No new charge was started.');}
      try{return await reconcileConfirmedWalletTopup(payment,result,applyPaynowStatus);}
      catch(cause){if(cause instanceof Error&&cause.message.includes('No wallet credit'))fail(409,cause.message);
        fail(502,'Could not apply the Paynow result. Refresh Finance before retrying; no new charge was started.');}
    }
    case 'adminWaitlistQuery': {
      const actor=authed(); await requireAdmin(actor,'marketing.read');
      const cursor=text(input.cursor,100); let q=admin.from('betawaitlist').select('*').order('createdat',{ascending:false}).limit(51);
      if(cursor){const {data:prior}=await admin.from('betawaitlist').select('createdat').eq('id',cursor).maybeSingle();if(prior?.createdat)q=q.lt('createdat',prior.createdat);}
      const {data,error}=await q;if(error)throw error;const rows=(data??[]).slice(0,50).map((r:Json)=>({id:r.id,participantType:r.participanttype,fullName:r.fullname,phone:r.phone,email:r.email,country:r.country,city:r.city,area:r.area,preferredLanguage:r.preferredlanguage,serviceInterest:r.serviceinterest,marketingEmailPermission:r.marketingemailpermission,status:r.status,createdAt:r.createdat}));
      return {rows,nextCursor:(data?.length??0)>50?rows.at(-1)?.id??null:null};
    }
    case 'adminMutation': {
      const actor=authed(); const action=text(input.action,80); const key=requireKey(input.idempotencyKey); const reason=text(input.reason,500); const targetId=text(input.targetId,120);
      const supportedActions=new Set(['update_kill_switch','deactivate_cleaner','suspend_cleaner','change_account_state','review_didit_kyc','accept_cleaner_kyc_exception','revoke_cleaner_kyc_exception','resolve_case','assign_support_case','reschedule_booking','reassign_booking','assign_cleaner','cancel_booking','request_refund','record_refund_update','full_refund','partial_refund']);
      if(!supportedActions.has(action))fail(400,`Admin action "${action}" is not supported.`);
      const permission = action.includes('refund') ? 'finance.write' : action==='review_didit_kyc'||action.includes('cleaner') || action.includes('account') ? 'users.manage' : action.includes('booking') || action.includes('reschedule') || action.includes('assign') ? 'bookings.manage' : action.includes('support') || action.includes('case') ? 'support.manage' : undefined;
      await requireAdmin(actor,permission,action==='update_kill_switch');
      await requireRecentAdminAuth(actor);
      const {data:alreadyApplied}=await admin.from('adminauditevents').select('id,action,targetid').eq('id',key).maybeSingle();
      if(alreadyApplied){if(alreadyApplied.action!==action||alreadyApplied.targetid!==(targetId||null))fail(409,'This idempotency key was already used for a different admin action.');return {ok:true,auditId:key};}
      if(reason.length<4)fail(400,'A meaningful reason is required.');
      if(!targetId && action!=='update_kill_switch')fail(400,'Select a specific record before applying this action.');
      const now=new Date().toISOString();
      if(action==='update_kill_switch'){
        const keyName=text(input.key,40);if(!['maintenance','bookingCreation','bidAcceptance','payments','supportCopy','bookingLaunch','specialtyServicesEnabled','voiceCallLimitSeconds','commissionDebtLimit'].includes(keyName))fail(400,'Unknown setting.');
        if(keyName==='bookingLaunch'||keyName==='specialtyServicesEnabled'){
          const {data:current,error:readError}=await admin.from('configuration').select('value').eq('key','beta').maybeSingle();if(readError)throw readError;
          const value={...(current?.value??{}),[keyName==='bookingLaunch'?'bookingEnabled':keyName]:input.value===true};
          const {error:updateError}=await admin.from('configuration').upsert({key:'beta',value,updatedby:actor,updatedat:now});if(updateError)throw updateError;
        }else{
          const {data:current,error:readError}=await admin.from('configuration').select('value').eq('key','operations').maybeSingle();if(readError)throw readError;
          const value=current?.value??{switches:{},supportCopy:''};
          if(keyName==='supportCopy')value.supportCopy=text(input.value,2000);
          else if(keyName==='voiceCallLimitSeconds'){
            const seconds=Number(input.value);
            if(!Number.isInteger(seconds)||seconds<60||seconds>3600)fail(400,'Call duration must be a whole number from 60 to 3,600 seconds.');
            value.voiceCallLimitSeconds=seconds;
          }else if(keyName==='commissionDebtLimit'){
            const amount=Number(input.value);if(!Number.isInteger(amount)||amount<1||amount>1000)fail(400,'Commission debt limit must be a whole USD amount from $1 to $1,000.');
            value.commissionDebtLimit=amount;
          }else value.switches={...(value.switches??{}),[keyName]:input.value===true};
          const {error:updateError}=await admin.from('configuration').upsert({key:'operations',value,updatedby:actor,updatedat:now});if(updateError)throw updateError;
        }
      } else if(action==='deactivate_cleaner' || action==='suspend_cleaner' || action==='change_account_state') {
        const userId=targetId;
        const state=input.state==='ACTIVE'?'ACTIVE':'SUSPENDED';
        const {data:profile,error}=await admin.from('users').select('role').eq('id',userId).maybeSingle();
        if(error)throw error;if(!profile)fail(404,'User account not found.');
        if(action!=='change_account_state') {
          if(profile.role!=='CLEANER')fail(409,'This account is not currently in Cleaner mode.');
          const {error:updateError}=await admin.from('users').update({issuspended:true,status:'OFFLINE',updatedat:now}).eq('id',userId);if(updateError)throw updateError;
        } else { const {error:updateError}=await admin.from('users').update({isbanned:state==='SUSPENDED',issuspended:state==='SUSPENDED',...(profile.role==='CLEANER'?{status:'OFFLINE'}:{}),updatedat:now}).eq('id',userId);if(updateError)throw updateError;const {error:authError}=await admin.auth.admin.updateUserById(userId,{ban_duration:state==='SUSPENDED'?'876000h':'none'});if(authError)throw authError; }
      } else if(action==='review_didit_kyc') {
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId))fail(400,'A valid user ID is required for a Didit decision.');
        const decision=input.decision==='APPROVE'?'Approved':input.decision==='DECLINE'?'Declined':'';
        if(!decision)fail(400,'Choose whether to approve or decline the Didit session.');
        const {data:kyc,error:kycReadError}=await admin.from('privatekyc').select('provider,sessionid').eq('userid',targetId).maybeSingle();if(kycReadError)throw kycReadError;
        if(kyc?.provider!=='didit'||!kyc?.sessionid)fail(409,'This user does not have a Didit session to review.');
        if(text(input.sessionId,80)!==kyc.sessionid)fail(409,'Only the current Didit session linked to this account can change marketplace verification.');
        const diditKey=secret('DIDIT_API_KEY','DIDIT_KYC_SECRET_KEY');if(!diditKey)fail(503,'Didit API access is not configured.');
        let response:Response;try{response=await fetch(`https://verification.didit.me/v3/session/${encodeURIComponent(kyc.sessionid)}/update-status/`,{method:'PATCH',headers:{'x-api-key':diditKey,'content-type':'application/json'},body:JSON.stringify({new_status:decision,comment:reason}),signal:AbortSignal.timeout(12000)});}catch{fail(503,'Didit could not be reached. No local verification status was changed.');}
        const providerResult=await response.json().catch(()=>null);
        if(!response.ok||providerResult?.session_id!==kyc.sessionid)fail(response.status===400?409:503,`Didit did not accept the review (HTTP ${response.status}). No local verification status was changed.`);
        const verificationStatus=decision==='Approved'?'VERIFIED':'REJECTED';
        const {error:updateKycError}=await admin.from('privatekyc').update({status:decision,updatedat:now}).eq('userid',targetId);if(updateKycError)fail(503,'Didit accepted the decision, but Detail could not sync its KYC record. Retry to sync the provider decision.');
        const {error:updateUserError}=await admin.from('users').update({verificationstatus:verificationStatus,verificationlevel:verificationStatus==='VERIFIED'?2:1,updatedat:now}).eq('id',targetId);if(updateUserError)fail(503,'Didit accepted the decision, but Detail could not sync the account verification. Retry to sync the provider decision.');
      } else if(action==='accept_cleaner_kyc_exception') {
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId))fail(400,'Select a valid individual cleaner account.');
        const {data:result,error}=await admin.rpc('admin_accept_cleaner_kyc_exception',{p_actor_id:actor,p_cleaner_id:targetId,p_reason:reason,p_idempotency_key:key});
        if(error){const message=String(error.message??'');if(/settled.*registration payment|verification fee|identity check|hold|failed identity|already identity verified|already has an active/i.test(message))fail(409,message);throw error;}
        return {ok:true,auditId:key,...result};
      } else if(action==='revoke_cleaner_kyc_exception') {
        if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId))fail(400,'Select a valid individual cleaner account.');
        const {data:result,error}=await admin.rpc('admin_revoke_cleaner_kyc_exception',{p_actor_id:actor,p_cleaner_id:targetId,p_reason:reason,p_idempotency_key:key});
        if(error){const message=String(error.message??'');if(/no active onboarding exception|genuine identity verification/i.test(message))fail(409,message);throw error;}
        return {ok:true,auditId:key,...result};
      } else if(action==='resolve_case' || action==='assign_support_case') {
        const {data:record,error}=await admin.from('supportcases').select('data,jobid,status').eq('id',targetId).maybeSingle();if(error)throw error;if(!record)fail(404,'Support case not found.');
        if(action==='assign_support_case'&&['RESOLVED','CLOSED'].includes(record.status))fail(409,'A closed support case cannot be assigned.');
        let settlementDecision='';
        let patchData={...(record.data??{})};
        if(action==='assign_support_case'){
          const history=Array.isArray(record.data?.assignmentHistory)?record.data.assignmentHistory:[];
          patchData={...patchData,assignmentHistory:[...history.slice(-19),{assignee:actor,assignedAt:now,reason}]};
        }else{
          patchData={...patchData,resolution:text(input.resolution,2000)||reason,resolvedBy:actor,resolvedAt:now};
        }
        if(action==='resolve_case'&&record.data?.type==='COMPLETION_DISPUTE'){
          settlementDecision=text(input.settlementDecision,40).toUpperCase();
          if(!['RELEASE_EARNINGS','HOLD_FOR_REFUND'].includes(settlementDecision))fail(400,'Choose whether to release the cleaner earnings or keep them held for refund review.');
          patchData.settlementDecision=settlementDecision;
        }
        let cancellationDecision='';
        if(action==='resolve_case'&&record.data?.type==='LATE_DIRECT_CANCELLATION'){
          cancellationDecision=text(input.cancellationDecision,40).toUpperCase();
          if(!['HONOR_CANCELLATION','KEEP_BOOKING_OPEN'].includes(cancellationDecision))fail(400,'Choose whether to honor the cancellation or keep the booking open.');
          patchData.cancellationDecision=cancellationDecision;
        }
        if(cancellationDecision==='HONOR_CANCELLATION'&&record.jobid){const {error:cancelError}=await admin.rpc('admin_cancel_booking',{p_job_id:record.jobid,p_actor_id:actor,p_reason:reason,p_idempotency_key:`support-${targetId}`});if(cancelError)throw cancelError;}
        const {error:updateError}=await admin.from('supportcases').update({status:action==='resolve_case'?'RESOLVED':'IN_PROGRESS',ownerid:actor,data:patchData}).eq('id',targetId);if(updateError)throw updateError;
        if(settlementDecision==='RELEASE_EARNINGS'&&record.jobid){const {error:releaseError}=await admin.rpc('release_paynow_earnings',{p_job_id:record.jobid});if(releaseError)throw releaseError;const {error:commissionError}=await admin.rpc('accrue_direct_booking_commission',{p_job_id:record.jobid});if(commissionError)throw commissionError;}
        if(action==='resolve_case'){
          const {data:caseParties}=await admin.from('supportcases').select('customerid,cleanerid,jobid').eq('id',targetId).maybeSingle();
          const recipients=[...new Set([caseParties?.customerid,caseParties?.cleanerid].filter((id):id is string=>typeof id==='string'&&id!==actor))];
          await Promise.all(recipients.map(userId=>notify(userId,{type:'SUPPORT_CASE_RESOLVED',title:'Support updated your case',body:'The support team reviewed your case. Open Support in Detail to see the latest status.',jobId:caseParties?.jobid,supportCaseId:targetId})));
        }
      } else if(action==='reschedule_booking') {
        const scheduled=text(input.scheduledDateTime,80), parsed=Date.parse(scheduled);if(!Number.isFinite(parsed)||parsed<=Date.now())fail(400,'Choose a future booking date and time.');
        const {data:job,error}=await admin.from('jobs').select('status,customerid,cleanerid').eq('id',targetId).maybeSingle();if(error)throw error;if(!job||['COMPLETED','CANCELLED'].includes(job.status))fail(409,'This booking cannot be rescheduled.');
        const {error:updateError}=await admin.from('jobs').update({scheduleddatetime:new Date(parsed).toISOString(),updatedat:now}).eq('id',targetId);if(updateError)throw updateError;
      await admin.from('jobevents').upsert({jobid:targetId,actorid:actor,actorrole:'ADMIN',type:'RESCHEDULED',idempotencykey:key,reason,data:{scheduledDateTime:new Date(parsed).toISOString()}},{onConflict:'jobid,idempotencykey',ignoreDuplicates:true});
        if(job.customerid)await notify(job.customerid,{type:'RESCHEDULED',title:'Booking rescheduled',body:'Your booking time has changed. Open Detail to review the new schedule.',jobId:targetId});
        if(job.cleanerid)await notify(job.cleanerid,{type:'RESCHEDULED',title:'Booking rescheduled',body:'Your booking time has changed. Open Detail to review the new schedule.',jobId:targetId});
      } else if(action==='reassign_booking' || action==='assign_cleaner') {
        const cleanerId=text(input.cleanerId,80);if(!cleanerId)fail(400,'Enter the cleaner account ID to assign.');
        const {error}=await admin.rpc('admin_reassign_booking',{p_job_id:targetId,p_actor_id:actor,p_cleaner_id:cleanerId,p_reason:reason,p_idempotency_key:key});if(error)throw error;
        await notify(cleanerId,{type:'ASSIGNED',title:'New booking assigned',body:'A booking has been assigned to you. Open Detail to review the details.',jobId:targetId});
      } else if(action==='cancel_booking') {
        const {data:job,error}=await admin.from('jobs').select('*').eq('id',targetId).maybeSingle();if(error)throw error;if(!job)fail(404,'Booking not found.');
        if(['COMPLETED','CANCELLED'].includes(job.status))fail(409,'This booking is already closed.');
        const {data:cancellation,error:cancelError}=await admin.rpc('admin_cancel_booking',{p_job_id:targetId,p_actor_id:actor,p_reason:reason,p_idempotency_key:key});if(cancelError)throw cancelError;
        if(cancellation?.status==='PAYNOW_MANUAL_REVIEW')await admin.from('supportcases').upsert({id:`cancel_${key}`,jobid:targetId,customerid:job.customerid,cleanerid:job.cleanerid,reason:'Paynow refund review required: '+reason,status:'OPEN',data:{refundReview:true,paymentStatus:job.paymentstatus,createdBy:actor}},{onConflict:'id'});
        if(job.customerid)await notify(job.customerid,{type:'CANCELLED',title:'Booking cancelled',body:cancellation?.status==='PAYNOW_MANUAL_REVIEW'?'The booking is cancelled. Support will review the Paynow payment.':'The booking has been cancelled.',jobId:targetId});
      } else if(action==='request_refund' || action==='full_refund' || action==='partial_refund') {
        const amount=round2(Number(input.amount));if(!Number.isFinite(amount)||amount<=0)fail(400,'Enter a positive refund amount.');
        const {data:payment,error}=await admin.from('payments').select('*').eq('id',targetId).maybeSingle();if(error)throw error;if(!payment)fail(404,'Payment not found.');
        if(payment.provider!=='PAYNOW')fail(409,'This workflow records Paynow refund requests. Wallet and direct-payment adjustments must use their matching settlement process.');
        const {error:refundError}=await admin.rpc('request_paynow_refund',{p_payment_id:targetId,p_actor_id:actor,p_amount:amount,p_reason:reason,p_idempotency_key:key});if(refundError)throw refundError;
        if(payment.jobid){const {error:caseError}=await admin.from('supportcases').upsert({id:`refund_${key}`,jobid:payment.jobid,customerid:payment.customerid,cleanerid:payment.cleanerid,reason:`Manual Paynow refund of $${amount.toFixed(2)} requested: ${reason}`,status:'OPEN',data:{paymentId:payment.id,refundAmount:amount,refundStatus:'REQUESTED',createdBy:actor}},{onConflict:'id'});if(caseError)throw caseError;}
      } else if(action==='record_refund_update') {
        const status=text(input.refundStatus,40).toUpperCase();
        const {error:updateError}=await admin.rpc('record_paynow_refund_update',{p_payment_id:targetId,p_actor_id:actor,p_status:status,p_amount:Number(input.amount)||0,p_provider_reference:text(input.providerReference,120),p_reason:reason,p_idempotency_key:key});if(updateError)throw updateError;
      }
      const {error}=await admin.from('adminauditevents').upsert({id:key,action,actorid:actor,targetid:targetId||null,reason,data:input,createdat:now},{onConflict:'id',ignoreDuplicates:true});if(error)throw error;
      return {ok:true,auditId:key};
    }
    case 'adminPreviewMarketingCampaign': {
      const actor=authed();await requireAdmin(actor,'marketing.send');
      const filters=input.filters&&typeof input.filters==='object'?input.filters as Json:{};
      const country=text(filters.country,80),city=text(filters.city,100),service=text(filters.serviceInterest,30).toUpperCase(),language=text(filters.preferredLanguage,40);
      let query=admin.from('betawaitlist').select('id',{count:'exact',head:true}).eq('marketingemailpermission','YES');
      if(country)query=query.eq('country',country);if(city)query=query.eq('city',city);
      if(['HOUSE','CAR','BOTH'].includes(service))query=query.eq('serviceinterest',service);if(language)query=query.eq('preferredlanguage',language);
      const {count,error}=await query;if(error)throw error;
      return {recipientCount:count??0,filters:{country,city,serviceInterest:service,preferredLanguage:language},asOf:new Date().toISOString()};
    }
    case 'adminCampaignControl': {
      const actor=authed(); await requireAdmin(actor,'marketing.send');
      const {data:row,error}=await admin.from('configuration').select('value').eq('key','campaignControls').maybeSingle();if(error)throw error;
      const current=row?.value??{emailPaused:false,pushPaused:false,inAppPaused:false,smsPaused:false,whatsappPaused:false,inactivityPaused:false};
      if(input.paused===undefined)return {controls:current};
      await requireRecentAdminAuth(actor);
      const channel=text(input.channel,20).toUpperCase()||'EMAIL';
      const controlKey:Record<string,string>={EMAIL:'emailPaused',PUSH:'pushPaused',IN_APP:'inAppPaused',SMS:'smsPaused',WHATSAPP:'whatsappPaused',INACTIVITY:'inactivityPaused'};
      if(!controlKey[channel])fail(400,'Unknown campaign channel.');
      const paused=input.paused===true;
      const controls={...current,[controlKey[channel]]:paused,updatedAt:new Date().toISOString(),updatedBy:actor};
      const {error:saveError}=await admin.from('configuration').upsert({key:'campaignControls',value:controls,updatedby:actor,updatedat:new Date().toISOString()},{onConflict:'key'});if(saveError)throw saveError;
      await admin.from('adminauditevents').upsert({id:`campaign_pause_${channel}_${Date.now()}_${actor}`,action:'marketing_campaign_channel_paused',actorid:actor,targetid:channel,reason:`${channel} campaigns ${paused?'paused':'resumed'}`,data:{paused},immutable:true});
      return {controls};
    }
    case 'getCommunicationPreferences': {
      const actor=authed();await requireActiveMarketplaceAccount(actor);
      const {data,error}=await admin.from('usermarketingpreferences').select('*').eq('userid',actor).maybeSingle();if(error)throw error;
      return {preferences:{emailEnabled:data?.emailenabled===true,pushEnabled:data?.pushenabled===true,inAppEnabled:data?.inappenabled===true,smsEnabled:data?.smsenabled===true,whatsappEnabled:data?.whatsappenabled===true,inactivityRemindersEnabled:data?.inactivityremindersenabled===true}};
    }
    case 'updateCommunicationPreferences': {
      const actor=authed();await requireActiveMarketplaceAccount(actor);
      const allowed=['emailEnabled','pushEnabled','inAppEnabled','smsEnabled','whatsappEnabled','inactivityRemindersEnabled'];
      const {data:prior,error:priorError}=await admin.from('usermarketingpreferences').select('*').eq('userid',actor).maybeSingle();if(priorError)throw priorError;
      const values:Json={userid:actor,consentupdatedat:new Date().toISOString()};
      for(const field of allowed)if(typeof input[field]==='boolean')values[field.toLowerCase()]=input[field];
      if(Object.keys(values).length===2)fail(400,'Choose at least one communication preference.');
      const next={emailenabled:prior?.emailenabled===true,pushenabled:prior?.pushenabled===true,inappenabled:prior?.inappenabled===true,smsenabled:prior?.smsenabled===true,whatsappenabled:prior?.whatsappenabled===true,inactivityremindersenabled:prior?.inactivityremindersenabled===true,...values};
      if(next.inactivityremindersenabled&&!next.pushenabled&&!next.inappenabled)fail(400,'Enable push or in-app announcements before enabling inactivity reminders.');
      const {data:profile,error:profileError}=await admin.from('users').select('phone,email').eq('id',actor).maybeSingle();if(profileError)throw profileError;
      if(next.emailenabled){const authEmail=String((user as (User&{email_confirmed_at?:string|null})|null)?.email??'');if(!authEmail||(user as (User&{email_confirmed_at?:string|null})|null)?.email_confirmed_at==null||String(profile?.email??'').trim().toLowerCase()!==authEmail.trim().toLowerCase())fail(400,'Verify the email address on your account before opting in to email campaigns.');}
      if(next.smsenabled||next.whatsappenabled){const authPhone=String((user as (User&{phone?:string;phone_confirmed_at?:string|null})|null)?.phone??'');const profilePhone=String(profile?.phone??'');const digits=(value:string)=>value.replace(/\D/g,'');if(!/^\+[1-9][0-9]{7,14}$/.test(profilePhone)||!authPhone||!digits(authPhone)||digits(profilePhone)!==digits(authPhone)||(user as (User&{phone_confirmed_at?:string|null})|null)?.phone_confirmed_at==null)fail(400,'Verify the same mobile number on your account before opting in to SMS or WhatsApp.');}
      const {error}=await admin.from('usermarketingpreferences').upsert(values,{onConflict:'userid'});if(error)throw error;
      const {data}=await admin.from('usermarketingpreferences').select('*').eq('userid',actor).single();
      return {preferences:{emailEnabled:data.emailenabled===true,pushEnabled:data.pushenabled===true,inAppEnabled:data.inappenabled===true,smsEnabled:data.smsenabled===true,whatsappEnabled:data.whatsappenabled===true,inactivityRemindersEnabled:data.inactivityremindersenabled===true}};
    }
    case 'recordAppActivity': {
      const actor=authed();
      const {data:profile,error}=await admin.from('users').select('lastactiveat').eq('id',actor).maybeSingle();if(error)throw error;
      if(!profile) return {recorded:false};
      const last=Date.parse(profile.lastactiveat??'');
      if(!Number.isFinite(last)||Date.now()-last>30*60*1000){const now=new Date().toISOString();const {error:updateError}=await admin.from('users').update({lastactiveat:now,lastseenat:now}).eq('id',actor);if(updateError)throw updateError;return {recorded:true};}
      return {recorded:false};
    }
    case 'adminPreviewOmnichannelCampaign': {
      const actor=authed();await requireAdmin(actor,'marketing.read');
      const audience=text(input.audience,30).toUpperCase()||'ALL_USERS';
      const filters=input.filters&&typeof input.filters==='object'?input.filters:{};
      const channels=Array.isArray(input.channels)?[...new Set(input.channels.map((v:unknown)=>text(v,20).toUpperCase()).filter((v:string)=>['EMAIL','PUSH','IN_APP','SMS','WHATSAPP'].includes(v)))]:['EMAIL','PUSH','IN_APP','SMS','WHATSAPP'];
      const {data,error}=await admin.rpc('preview_marketing_campaign_audience',{p_filters:{...filters,audience},p_channels:channels});if(error)throw error;
      return {...(data??{}),audience,asOf:new Date().toISOString()};
    }
    case 'adminSendOmnichannelCampaign': {
      const actor=authed();await requireAdmin(actor,'marketing.send');
      await requireRecentAdminAuth(actor);await enforceRateLimit(request,actor,'omnichannel_campaign_send',3,3600);
      const subject=text(input.subject,140),message=text(input.message,5000),id=requireKey(input.idempotencyKey);
      const channels=Array.isArray(input.channels)?[...new Set(input.channels.map((v:unknown)=>text(v,20).toUpperCase()).filter((v:string)=>['EMAIL','PUSH','IN_APP','SMS','WHATSAPP'].includes(v)))]:[];
      if(!subject||!message||!channels.length)fail(400,'Enter a title, message and at least one campaign channel.');
      const audience=text(input.audience,30).toUpperCase()||'ALL_USERS';
      if(!['ALL_USERS','CUSTOMERS','CLEANERS','INACTIVE_7'].includes(audience))fail(400,'Choose a supported campaign audience.');
      const filters=input.filters&&typeof input.filters==='object'?input.filters:{};
      const {data:settings,error:settingsError}=await admin.from('configuration').select('value').eq('key','campaignControls').maybeSingle();if(settingsError)throw settingsError;
      const controls=settings?.value??{};const pauseKeys:Record<string,string>={EMAIL:'emailPaused',PUSH:'pushPaused',IN_APP:'inAppPaused',SMS:'smsPaused',WHATSAPP:'whatsappPaused'};
      const paused=channels.find((channel:string)=>controls[pauseKeys[channel]]===true);if(paused)fail(423,`${paused} campaigns are paused by an administrator.`);
      if(channels.includes('EMAIL')&&!secret('RESEND_API_KEY','EXPO_RESEND_API_KEY'))fail(503,'Email campaigns are not configured.');
      if(channels.includes('SMS')&&(!(secret('SMSPOP_API_KEY','SMSPOP_API_TOKEN'))||!text(Deno.env.get('SMSPOP_SENDER_ID'),13)))fail(503,'SMSPoP campaign delivery is not configured.');
      if(channels.includes('WHATSAPP')&&(!secret('WHATSAPP_ACCESS_TOKEN','META_WHATSAPP_ACCESS_TOKEN')||!secret('WHATSAPP_PHONE_NUMBER_ID','META_WHATSAPP_PHONE_NUMBER_ID')||!secret('WHATSAPP_TEMPLATE_NAME','META_WHATSAPP_TEMPLATE_NAME')))fail(503,'WhatsApp requires an access token, phone number ID and approved template name.');
      const {data:existing,error:existingError}=await admin.from('marketingcampaigns').select('createdby,subject,message,status,recipientcount,data').eq('id',id).maybeSingle();if(existingError)throw existingError;
      if(existing){if(existing.createdby!==actor||existing.subject!==subject||existing.message!==message||JSON.stringify(existing.data?.channels??[])!==JSON.stringify(channels)||existing.data?.audience!==audience||JSON.stringify(existing.data?.filters??{})!==JSON.stringify(filters))fail(409,'This campaign key is already in use with different content.');if(['QUEUED','SENDING','SENT','PARTIAL','UNCERTAIN','NO_RECIPIENTS'].includes(existing.status))return {queuedCount:Number(existing.recipientcount??0),alreadyQueued:true,status:existing.status};fail(409,'This campaign attempt has an uncertain result and needs operator review.');}
      const {error:insertError}=await admin.from('marketingcampaigns').insert({id,subject,message,status:'QUEUED',recipientcount:0,createdby:actor,data:{channels,audience,filters}});if(insertError?.code==='23505')fail(409,'This campaign was already submitted. Refresh history before retrying.');if(insertError)throw insertError;
      const {data:counts,error:queueError}=await admin.rpc('enqueue_filtered_marketing_campaign',{p_campaign_id:id,p_channels:channels,p_filters:{...filters,audience}});
      if(queueError){await admin.from('marketingcampaigns').update({status:'FAILED',data:{channels,audience,filters,failure:'enqueue'}}).eq('id',id);throw queueError;}
      const queuedCount=Object.values(counts??{}).reduce((sum:number,value:unknown)=>sum+Number(value??0),0);
      const status=queuedCount?'QUEUED':'NO_RECIPIENTS';
      const {error:updateError}=await admin.from('marketingcampaigns').update({status,recipientcount:queuedCount,data:{channels,audience,filters,channelCounts:counts??{}}}).eq('id',id);if(updateError)throw updateError;
      await admin.from('adminauditevents').upsert({id:`campaign_${id}`,action:'marketing_campaign_queued',actorid:actor,targetid:id,reason:`Campaign queued: ${subject}`,data:{channels,audience,filters,recipientCount:queuedCount,channelCounts:counts??{}},immutable:true});
      return {queuedCount,channelCounts:counts??{},status};
    }
    case 'adminCampaignHistory': {
      const actor=authed();await requireAdmin(actor,'marketing.read');
      const {data,error}=await admin.from('marketingcampaigns').select('id,subject,status,recipientcount,createdat,data').order('createdat',{ascending:false}).limit(50);if(error)throw error;
      const rows=data??[];const ids=rows.map((row:Json)=>row.id);const {data:summary,error:summaryError}=ids.length?await admin.rpc('marketing_campaign_delivery_summary',{p_campaign_ids:ids}):{data:{},error:null};if(summaryError)throw summaryError;
      return {campaigns:rows.map((row:Json)=>({id:row.id,subject:row.subject,status:row.status,recipientCount:row.recipientcount,createdAt:row.createdat,filters:row.data?.filters??{},channels:row.data?.channels??[],channelCounts:row.data?.channelCounts??{},deliverySummary:summary?.[row.id]??{}}))};
    }
    case 'adminSendMarketingCampaign': {
      const actor=authed();await requireAdmin(actor,'marketing.send');
      await enforceRateLimit(request,actor,'marketing_campaign_send',3,3600);
      const subject=text(input.subject,140), message=text(input.message,5000), apiKey=secret('RESEND_API_KEY','EXPO_RESEND_API_KEY');
      const {data:campaignSettings,error:settingsError}=await admin.from('configuration').select('value').eq('key','campaignControls').maybeSingle();if(settingsError)throw settingsError;
      if(campaignSettings?.value?.emailPaused===true)fail(423,'Email campaigns are paused by an administrator.');
      if(!subject||!message||!apiKey)fail(503,'Campaign email is not configured.');
      const id=requireKey(input.idempotencyKey);
      const filters=input.filters&&typeof input.filters==='object'?input.filters as Json:{};
      const filterCountry=text(filters.country,80),filterCity=text(filters.city,100),filterService=text(filters.serviceInterest,30).toUpperCase(),filterLanguage=text(filters.preferredLanguage,40);
      const {data:existing,error:existingError}=await admin.from('marketingcampaigns').select('createdby,subject,message,status,recipientcount,data').eq('id',id).maybeSingle();
      if(existingError)throw existingError;
      if(existing){
        if(existing.createdby!==actor||existing.subject!==subject||existing.message!==message)fail(409,'This campaign key is already in use.');
        const priorFilters=existing.data?.filters??{};
        if(text(priorFilters.country,80)!==filterCountry||text(priorFilters.city,100)!==filterCity||text(priorFilters.serviceInterest,30).toUpperCase()!==filterService||text(priorFilters.preferredLanguage,40)!==filterLanguage)fail(409,'This campaign key was already used with a different audience.');
        if(existing.status==='SENT')return {recipientCount:Number(existing.recipientcount??0),alreadySent:true};
        fail(409,'This campaign attempt is already recorded and requires operator review before retrying.');
      }
      const {error:claimError}=await admin.from('marketingcampaigns').insert({id,subject,message,status:'SENDING',recipientcount:0,createdby:actor,data:{filters:{country:filterCountry,city:filterCity,serviceInterest:filterService,preferredLanguage:filterLanguage}}});
      if(claimError?.code==='23505')fail(409,'This campaign was already submitted. Refresh campaign history before retrying.');
      if(claimError)throw claimError;
      const escapeHtml=(value:string)=>value.replace(/[<>&"']/g,char=>{
        const entities:Record<string,string>={'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'};
        return entities[char]??char;
      });
      let afterId:string|undefined,recipientCount=0,hasMore=true;
      while(hasMore){
        let recipientQuery=admin.from('betawaitlist').select('id,email,fullname,unsubscribetoken').eq('marketingemailpermission','YES').order('id',{ascending:true}).limit(100);
        if(afterId)recipientQuery=recipientQuery.gt('id',afterId);
        if(filterCountry)recipientQuery=recipientQuery.eq('country',filterCountry);
        if(filterCity)recipientQuery=recipientQuery.eq('city',filterCity);
        if(['HOUSE','CAR','BOTH'].includes(filterService))recipientQuery=recipientQuery.eq('serviceinterest',filterService);
        if(filterLanguage)recipientQuery=recipientQuery.eq('preferredlanguage',filterLanguage);
        const {data:recipients,error}=await recipientQuery;
        if(error){await admin.from('marketingcampaigns').update({status:'FAILED',data:{filters:{country:filterCountry,city:filterCity,serviceInterest:filterService,preferredLanguage:filterLanguage},failure:'audience_query'}}).eq('id',id).eq('status','SENDING');throw error;}
        if(!recipients?.length)break;
        afterId=recipients[recipients.length-1].id;hasMore=recipients.length===100;
        // Recheck current consent immediately before each provider batch so an
        // unsubscribe during a long campaign suppresses the later batch.
        const {data:consented,error:consentError}=await admin.from('betawaitlist').select('id,email,fullname,unsubscribetoken').in('id',recipients.map(row=>row.id)).eq('marketingemailpermission','YES');
        if(consentError){await admin.from('marketingcampaigns').update({status:'FAILED'}).eq('id',id).eq('status','SENDING');throw consentError;}
        const emails=(consented??[]).filter((row:Json)=>typeof row.email==='string'&&typeof row.unsubscribetoken==='string').map((row:Json)=>({from:'Detail <hello@detailapp.co.zw>',to:[row.email],subject,html:`<p>Hi ${escapeHtml(String(row.fullname||'there'))},</p><p>${escapeHtml(message).replace(/\r?\n/g,'<br>')}</p><hr><p><a href="${url}/functions/v1/marketing-unsubscribe?token=${encodeURIComponent(row.unsubscribetoken)}">Unsubscribe</a></p>`}));
        if(emails.length){
          const result=await fetch('https://api.resend.com/emails/batch',{method:'POST',headers:{authorization:`Bearer ${apiKey}`,'content-type':'application/json'},body:JSON.stringify(emails)});
          if(!result.ok){await admin.from('marketingcampaigns').update({status:'FAILED',recipientcount:recipientCount}).eq('id',id).eq('status','SENDING');fail(502,'Email provider rejected a campaign batch. The accepted count is retained; review the provider before creating a new campaign.');}
          recipientCount+=emails.length;
          const {error:progressError}=await admin.from('marketingcampaigns').update({recipientcount:recipientCount}).eq('id',id).eq('status','SENDING');
          if(progressError)throw new ApiError(503,'A campaign batch was accepted but progress could not be saved. The campaign is locked for operator reconciliation.');
        }
      }
      const {error:sentError}=await admin.from('marketingcampaigns').update({status:'SENT',recipientcount:recipientCount}).eq('id',id).eq('status','SENDING');if(sentError)throw sentError;
      await admin.from('adminauditevents').upsert({id:`campaign_${id}`,action:'marketing_campaign_sent',actorid:actor,targetid:id,reason:`Campaign: ${subject}`,data:{recipientCount},immutable:true});
      return {recipientCount};
    }
    case 'adminDirectory': {
      const actor=authed(); await requireAdmin(actor,'admins.manage');
      const [{data:roles},{data:invites}] = await Promise.all([admin.from('adminroles').select('*'),admin.from('admininvites').select('*').order('createdat',{ascending:false}).limit(100)]);
      const ids=(roles??[]).map(r=>r.userid); const admins=[];
      for(const id of ids){const {data:user}=await admin.auth.admin.getUserById(id);if(user?.user)admins.push({uid:id,email:user.user.email??'',disabled:!!(user.user as User & {banned_until?:string|null}).banned_until,elevated:roles?.find(r=>r.userid===id)?.elevated===true,permissions:roles?.find(r=>r.userid===id)?.permissions??[],lastSignInAt:user.user.last_sign_in_at??null});}
      return {admins,invites:(invites??[]).map(i=>({id:i.id,email:i.email,status:i.status,permissions:i.permissions,createdAt:i.createdat,expiresAt:i.expiresat}))};
    }
    case 'createAdminInvite': {
      const actor=authed(); const actorRole=await requireAdmin(actor,'admins.manage'); await requireRecentAdminAuth(actor);
      const email=text(input.email,254).toLowerCase();const permissions=Array.isArray(input.permissions)?input.permissions.filter((p:unknown)=>typeof p==='string'&&['marketing.read','marketing.send','finance.read','finance.write','bookings.manage','users.manage','support.manage','audit.read','admins.manage'].includes(p)):[];
      if(!email.includes('@'))fail(400,'Enter a valid email address.');
      if(actorRole.elevated!==true&&permissions.some((permission:string)=>!(actorRole.permissions??[]).includes(permission)))fail(403,'You cannot grant permissions you do not hold.');
      const token=crypto.randomUUID()+crypto.randomUUID(); const {error}=await admin.from('admininvites').insert({email,tokenhash:await hash(token),permissions,elevated:false,status:'PENDING',createdby:actor,expiresat:new Date(Date.now()+7*86400000).toISOString()});
      if(error)throw error;
      return {inviteUrl:`https://dashboard.detailapp.co.zw/admin/accept-invite?token=${encodeURIComponent(token)}`};
    }
    case 'revokeAdminInvite': {
      const actor=authed(); await requireAdmin(actor,'admins.manage'); await requireRecentAdminAuth(actor);
      const inviteId=text(input.inviteId,80); if(!inviteId)fail(400,'Select an invitation to revoke.');
      const {data:invite,error:inviteError}=await admin.from('admininvites').select('id,email,status').eq('id',inviteId).maybeSingle();
      if(inviteError)throw inviteError; if(!invite)fail(404,'Invitation not found.');
      if(invite.status==='REVOKED')return {success:true,status:'REVOKED'};
      if(invite.status==='ACCEPTED'){
        const {data:profile,error:profileError}=await admin.from('users').select('id').eq('email',invite.email).maybeSingle();
        if(profileError)throw profileError; if(!profile)fail(404,'Accepted administrator account was not found.');
        if(profile.id===actor)fail(409,'You cannot revoke your own administrator access. Ask another administrator to do that.');
        const {error:roleError}=await admin.from('adminroles').delete().eq('userid',profile.id);if(roleError)throw roleError;
        const {data:authUser,error:authReadError}=await admin.auth.admin.getUserById(profile.id);if(authReadError)throw authReadError;
        const metadata={...(authUser.user.app_metadata??{})}; delete metadata.admin; delete metadata.elevated; delete metadata.permissions;
        const {error:authUpdateError}=await admin.auth.admin.updateUserById(profile.id,{app_metadata:metadata});if(authUpdateError)throw authUpdateError;
      }
      const {error:updateError}=await admin.from('admininvites').update({status:'REVOKED'}).eq('id',inviteId);if(updateError)throw updateError;
      const {error:auditError}=await admin.from('adminauditevents').insert({action:'admin_invite_revoked',actorid:actor,targetid:inviteId,reason:`Revoked invitation/access for ${invite.email}`,data:{email:invite.email,previousStatus:invite.status}});if(auditError)throw auditError;
      return {success:true,status:'REVOKED'};
    }
    case 'acceptAdminInvite': {
      const actor=authed();const token=text(input.token,200);const {data:invite}=await admin.from('admininvites').select('*').eq('tokenhash',await hash(token)).eq('status','PENDING').gt('expiresat',new Date().toISOString()).maybeSingle();
      if(!invite||invite.email!==String(user?.email??'').toLowerCase())fail(403,'Invitation is invalid, expired, or belongs to another email.');
      if(!user?.email_confirmed_at)fail(403,'Confirm your email address before accepting this invitation.');
      await admin.from('adminroles').upsert({userid:actor,elevated:invite.elevated,permissions:invite.permissions},{onConflict:'userid'});
      await admin.from('admininvites').update({status:'ACCEPTED'}).eq('id',invite.id);
      await admin.auth.admin.updateUserById(actor,{app_metadata:{admin:true,elevated:invite.elevated,permissions:invite.permissions}});
      await admin.from('adminauditevents').insert({id:`invite_accepted_${invite.id}`,action:'admin_invite_accepted',actorid:actor,targetid:invite.id,createdat:new Date().toISOString()});
      return {success:true};
    }
    default: fail(404,`Unknown marketplace action: ${name}`);
  }
}

Deno.serve(async request => {
  const origin=request.headers.get('origin');
  if(origin && !allowedOrigins.has(origin) && !/^http:\/\/localhost(:\d+)?$/.test(origin)) return reply({error:'Origin not allowed.'},403,null);
  // A 204 response must not carry a body. Returning JSON here makes the Fetch
  // Response constructor throw, which prevents browsers from completing CORS
  // preflight for every cross-origin API request.
  if(request.method==='OPTIONS')return new Response(null,{
    status:204,
    headers:{
      'access-control-allow-origin':origin??'*',
      'access-control-allow-headers':'authorization, x-client-info, apikey, content-type, x-detail-platform, x-detail-app-version',
      'access-control-allow-methods':'POST, OPTIONS',
      'vary':'Origin',
    },
  });
  if(request.method!=='POST')return reply({error:'POST required.'},405,origin);
  try {
    const parsed=await readBoundedJson(request);
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))fail(400,'Request must be a JSON object.');
    const payload=parsed as {name?:string;data?:Json};
    if(payload.data!==undefined&&payload.data!==null&&(typeof payload.data!=='object'||Array.isArray(payload.data)))fail(400,'Action data must be a JSON object.');
    const name=text(payload.name,100); if(!name)fail(400,'Action name is required.');
    const publicActions=new Set(['getBetaConfig','joinWaitlist','blogPublicList']);
    const user=publicActions.has(name)?null:await getUser(request);
    if(user&&!name.startsWith('admin'))trackActivity(user.id,request);
    return reply(await dispatch(name,payload.data??{},request,user),200,origin);
  } catch(error) {
    // Business rules raised in the database (RAISE EXCEPTION, code P0001) carry a readable reason.
    const dbRule=!(error instanceof ApiError)&&(error as {code?:string})?.code==='P0001'&&typeof (error as {message?:unknown}).message==='string'?String((error as {message:string}).message).slice(0,300):null;
    const status=error instanceof ApiError?error.status:dbRule?409:500;
    if(status>=500)console.error('marketplace-api error',String(error),JSON.stringify(error));
    const message=error instanceof ApiError?error.message:dbRule?(/[.!?]$/.test(dbRule)?dbRule:`${dbRule}.`):'The service could not complete this request.';
    return reply({error:message},status,origin);
  }
});
