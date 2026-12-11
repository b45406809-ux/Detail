# Spec: Organization (cleaning company) features

Status: ready to implement, phase by phase.
Audience: the engineer or AI model implementing this. Follow it literally. When something here
conflicts with your own idea, this document wins. When something is missing, stop and ask; do
not guess.

---

## 0. Read this first

### 0.1 What exists today (do not rebuild it)

| Piece | Where | What it does |
|---|---|---|
| `public.organizations` | `supabase/migrations/20261020000000_initial_schema.sql` | One row per company: `id, ownerId, name, registrationNumber, phone, country, city, createdAt, metadata`. |
| `public.organizationMembers` | same file, plus later columns | `id, organizationId, userId, role ('CLEANER'), status ('ACTIVE'), cleanerName, email, verificationStatus, createdAt`. Unique `(organizationId, userId)`. |
| `public.organizationInvites` | same file | Hashed 7‑day invitation codes tied to an email. |
| `register_organization_secure(...)` | `20261023019000_atomic_organization_onboarding.sql` | Creates the company, sets owner `users.accountType='ORGANIZATION'`, `users.organizationId`. |
| `join_organization_secure(p_user_id,p_email,p_code_hash)` | same file | Verified cleaner joins with a code. Returns the organization id. |
| API actions | `supabase/functions/marketplace-api/index.ts` (around line 1491) | `registerOrganization`, `createOrganizationCleanerInvite`, `joinOrganization`, `removeOrganizationCleaner`. |
| Owner screen | `mobile/app/organization.tsx` | Register, invite, list members, remove. |
| Cleaner join | `mobile/app/register-cleaner.tsx` (optional code) → `mobile/app/cleaner-agreement.tsx` (calls `joinOrganization`). |

Today an owner sees only names and verification status. **Nothing links an organization to
jobs, earnings, ratings, location or commission.** That is what this spec adds.

### 0.2 Facts about money you must not get wrong

- Customers pay cleaners **directly** (`jobs.paymentMethod = 'DIRECT_OFFLINE'`). Detail never
  holds booking money.
- Detail's commission is **10% of the job price, taken when the job is completed**, from the
  cleaner's prepaid commission credit (`users.commissionBalance`). This happens inside
  `public.transition_booking` (latest version in
  `supabase/migrations/20261126010000_completion_review_and_nearby_alerts.sql`) using
  `record_wallet_transaction(..., 'COMMISSION', ..., 'commission_reserve_'||jobId, ...)`.
- At completion the same function writes
  `jobs.earnings = {"gross": price, "commission": 10%, "net": price-10%, "finalized": true, ...}`.
  **`jobs.earnings` is the only source of truth for per‑job money in this spec.** Never
  recompute 10% yourself in SQL or TypeScript. If `earnings->>'finalized'` is not `'true'`,
  treat the job's money as "not final" and exclude it from money totals.
- Every balance change goes through `public.record_wallet_transaction(p_user_id, p_type
  'CREDIT'|'DEBIT', p_amount > 0, p_balance_type 'GENERAL'|'EARNINGS'|'COMMISSION',
  p_description, p_idempotency_key, p_job_id, p_payment_id)`. Never `update users set
  commissionBalance = ...` directly.

### 0.3 Hard rules (breaking any of these is a failed implementation)

1. **Do not change the Cleaner Agreement text** (`mobile/app/cleaner-agreement.tsx` wording,
   or any versioned legal text). You may add code to that file only where this spec says so,
   and never change its displayed agreement wording.
2. **Never use the word "escrow"** (or "held", "holding funds") in any new user‑facing text.
3. **Do not modify** `accept_bid`, `transition_booking`, `accrue_direct_booking_commission`,
   `record_wallet_transaction`, or any existing migration file. Only add **new** migration files.
4. New migration files go in `supabase/migrations/` and are named after the latest existing
   one (run `ls supabase/migrations | tail -1`; at the time of writing it is `20261207030000_...`). Use exactly the names given in this spec; if one would sort before the latest existing file, bump its date to the next day and tell the reviewer.
5. All new SQL functions: `language plpgsql` (or `sql`), `security definer`,
   `set search_path=public`, then
   `revoke all on function ... from public,anon,authenticated; grant execute on function ... to service_role;`
   The app never calls them directly; only `marketplace-api` does (with the service role).
6. Column naming: write identifiers **unquoted camelCase** in SQL, like the existing schema
   (`sharingConsentAt`). Postgres stores them lowercase. **In TypeScript, supabase-js returns
   lowercase keys** (`row.sharingconsentat`, `org.ownerid`). The RPC functions in this spec
   return `jsonb` built with `jsonb_build_object('camelCaseKey', ...)`, so their keys keep
   camelCase. Prefer the RPCs; do not read new tables directly from the mobile app.
7. Errors: raise with `raise exception 'Plain English sentence for the user'`. The API's catch
   block already turns Postgres `P0001` into HTTP 409 with that message. Messages must be short,
   friendly sentences with no codes.
8. Every mutating API action takes `idempotencyKey` and validates it with the existing
   `requireKey(input.idempotencyKey)`.
9. Use the existing helpers in `marketplace-api`: `authed()`, `fail(status,msg)`,
   `text(value,max)`, `requireKey`, `requireActiveMarketplaceAccount(uid)`, `round2`.
10. Mobile: call the API only through `callFunction(name, data)` from `mobile/services/functions.ts`.
    Show errors with `appAlert(title, message)` from `@/components/AppDialog`. Do **not** add
    new native dependencies (no new `expo-*` packages); everything here is JS only.
11. Dates and "this month / this week" are calculated on **Harare time (UTC+2,
    `Africa/Harare`)**. The server receives explicit ISO timestamps; the app computes the range.
12. Customer privacy: an organization **never** sees customer names, phone numbers, exact
    addresses, booking photos or completion photos, or chat. Only the facts listed in each
    response shape below.
13. Cleaner privacy: an organization sees a cleaner's work data **only after that cleaner has
    given sharing consent** (Phase 1, §1.1) and **only for work done after they joined**
    (`joinedAt`). A cleaner who has not consented appears in the team list as
    "Waiting for the cleaner to agree to share" with all numbers `null`.
14. Do not exclude or special‑case App Review accounts beyond what existing functions already do.

### 0.4 How to verify each phase (run all, all must pass)

```bash
# Database tests (pgTAP). Needs Docker + Supabase CLI.
supabase start && supabase db reset && supabase test db --local
# Edge function type check + unit tests
cd supabase/functions && deno check marketplace-api/index.ts && deno test _shared/
# Mobile
cd mobile && npx tsc --noEmit && npm run lint
```

SQL tests live in `supabase/tests/*.test.sql` and follow the style of
`supabase/tests/bid_acceptance_replay.test.sql` (`begin; select plan(N); ... select * from finish(); rollback;`,
insert `auth.users` then `public.users` under `set local request.jwt.claim.role='service_role'`).

### 0.5 Phase order and gates

| Phase | Content | Gate |
|---|---|---|
| 1 | Consent, leave, team dashboard, cleaner page, live view, monthly statement, privacy text | Build now |
| 2 | Shared commission credit (owner → cleaner transfers), pay‑share settings, alerts | Build after Phase 1 ships |
| 3A | Managers | Build after Phase 2 |
| 3B | Company badge on cleaner profiles and quotes | Build after Phase 2 |
| 3C | Company receives bookings and assigns cleaners | **Do not build.** Needs business decisions (§3C) |

Ship each phase as its own commit/PR. Deploy order for every phase: migration → `marketplace-api`
→ app build. The app must keep working against the old API until the new build is released, so
**never remove or rename an existing API action**; only add new ones.

---

## Phase 1: Team visibility

### 1.1 Migration `20261212010000_organization_consent_and_dashboard.sql`

#### 1.1.1 Columns

```sql
alter table public.organizationMembers
  add column if not exists joinedAt timestamptz,
  add column if not exists sharingConsentAt timestamptz,
  add column if not exists sharingConsentVersion smallint,
  add column if not exists data jsonb not null default '{}'::jsonb;

update public.organizationMembers set joinedAt = createdAt where joinedAt is null;
alter table public.organizationMembers alter column joinedAt set default now();
alter table public.organizationMembers alter column joinedAt set not null;
```

Existing members keep `sharingConsentAt = null`. They must consent in the app (§1.4.6) before
the owner sees their numbers. **Do not backfill consent.**

The current consent version is **1**. Define it once:

```sql
create or replace function public.organization_sharing_consent_version()
returns smallint language sql immutable as $$ select 1::smallint $$;
```

#### 1.1.2 Who may view an organization

```sql
create or replace function public.organization_for_viewer(p_user_id uuid)
returns uuid language sql stable security definer set search_path=public as $$
  select o.id from public.organizations o
  where o.ownerId = p_user_id
  order by o.createdAt limit 1
$$;
```

Phase 3A will extend this to managers. Every read function below starts with
`org_id := public.organization_for_viewer(p_viewer_id); if org_id is null then raise exception 'Only the organization owner can view team results'; end if;`

A consented member is one where `status='ACTIVE' and sharingConsentAt is not null and
sharingConsentVersion >= public.organization_sharing_consent_version()`, and the linked
`users.accountDeletedAt is null`.

#### 1.1.3 Join with consent (new function; keep the old one)

```sql
create or replace function public.join_organization_with_consent(
  p_user_id uuid, p_email text, p_code_hash text, p_consent_version smallint
) returns uuid language plpgsql security definer set search_path=public as $$
declare org_id uuid;
begin
  if p_consent_version is distinct from public.organization_sharing_consent_version() then
    raise exception 'Please review and accept what your organization can see before joining';
  end if;
  org_id := public.join_organization_secure(p_user_id, p_email, p_code_hash);
  update public.organizationMembers
     set sharingConsentAt = now(), sharingConsentVersion = p_consent_version, joinedAt = now(), status = 'ACTIVE'
   where organizationId = org_id and userId = p_user_id;
  return org_id;
end; $$;
```

#### 1.1.4 Give consent later (existing members)

```sql
create or replace function public.accept_organization_sharing(p_user_id uuid, p_consent_version smallint)
returns jsonb language plpgsql security definer set search_path=public as $$
declare m public.organizationMembers;
begin
  if p_consent_version is distinct from public.organization_sharing_consent_version() then
    raise exception 'Please update the app and try again';
  end if;
  select * into m from public.organizationMembers where userId = p_user_id and status = 'ACTIVE' for update;
  if not found then raise exception 'You are not part of an organization'; end if;
  update public.organizationMembers set sharingConsentAt = now(), sharingConsentVersion = p_consent_version where id = m.id;
  return jsonb_build_object('success', true, 'organizationId', m.organizationId);
end; $$;
```

#### 1.1.5 Leave an organization (cleaner side; does not exist today)

```sql
create or replace function public.leave_organization_secure(p_user_id uuid)
returns jsonb language plpgsql security definer set search_path=public as $$
declare m public.organizationMembers; owner_id uuid;
begin
  select * into m from public.organizationMembers where userId = p_user_id for update;
  if not found then raise exception 'You are not part of an organization'; end if;
  select ownerId into owner_id from public.organizations where id = m.organizationId;
  if owner_id = p_user_id then raise exception 'The organization owner cannot leave their own organization'; end if;
  delete from public.organizationMembers where id = m.id;
  update public.users set organizationId = null, accountType = 'INDIVIDUAL', updatedAt = now()
   where id = p_user_id and organizationId = m.organizationId;
  return jsonb_build_object('success', true);
end; $$;
```

Leaving deletes the membership row. The owner immediately loses all visibility of that cleaner,
including history. This is intended.

#### 1.1.6 Team summary

Signature: `organization_team_summary(p_viewer_id uuid, p_from timestamptz, p_to timestamptz) returns jsonb`.

Validation: `p_from` and `p_to` not null, `p_to > p_from`, `p_to - p_from <= interval '370 days'`,
otherwise `raise exception 'Choose a date range of up to one year'`.

Definitions, per member, **only for consented members**, with `start := greatest(p_from, m.joinedAt)`:

| Field | Rule |
|---|---|
| `jobsCompleted` | count of `jobs` where `cleanerId = m.userId`, `status = 'COMPLETED'`, `coalesce(completionSubmittedAt, updatedAt) >= start` and `< p_to` |
| `gross` | sum of `(earnings->>'gross')::numeric` over those jobs where `earnings->>'finalized' = 'true'` |
| `commission` | sum of `(earnings->>'commission')::numeric`, same filter |
| `net` | sum of `(earnings->>'net')::numeric`, same filter |
| `jobsActive` | count of jobs with `cleanerId = m.userId` and `status in ('ASSIGNED','EN_ROUTE','IN_PROGRESS')` and `updatedAt >= m.joinedAt` (ignores the date range) |
| `jobsCancelled` | count with `status = 'CANCELLED'`, `cleanerId = m.userId`, `updatedAt >= start` and `< p_to` |
| `ratingAverage` | `round(avg(reviews.rating), 2)` where `reviews.cleanerId = m.userId`, `reviews.createdAt >= start` and `< p_to`; `null` when none |
| `ratingCount` | count of those reviews |
| `availability` | `users.status` (`'AVAILABLE'`, `'BUSY'` or `'OFFLINE'`) |

All money values: `round(x, 2)`, and `0` (not null) when there are no finalized jobs.

Organization `totals` = sums of the member fields (ratingAverage = average over all those
reviews combined, not the average of averages; ratingCount = total).

Return shape (exact keys):

```json
{
  "organization": { "id": "uuid", "name": "Sparkle Co" },
  "range": { "from": "2026-12-01T00:00:00+02:00", "to": "2027-01-01T00:00:00+02:00" },
  "totals": { "jobsCompleted": 0, "gross": 0, "commission": 0, "net": 0, "jobsActive": 0, "jobsCancelled": 0, "ratingAverage": null, "ratingCount": 0, "members": 0, "membersSharing": 0 },
  "members": [
    {
      "memberId": "uuid", "cleanerId": "uuid", "name": "Tendai M", "photoPath": "detail-media/...", "joinedAt": "...",
      "sharing": true, "availability": "AVAILABLE",
      "jobsCompleted": 3, "gross": 75.00, "commission": 7.50, "net": 67.50,
      "jobsActive": 1, "jobsCancelled": 0, "ratingAverage": 4.67, "ratingCount": 3
    },
    { "memberId": "uuid", "cleanerId": "uuid", "name": "Rudo K", "photoPath": "...", "joinedAt": "...",
      "sharing": false, "availability": null,
      "jobsCompleted": null, "gross": null, "commission": null, "net": null,
      "jobsActive": null, "jobsCancelled": null, "ratingAverage": null, "ratingCount": null }
  ]
}
```

- `name` = `coalesce(nullif(users.displayName,''), organizationMembers.cleanerName, 'Cleaner')`.
- `photoPath` = `users.photoURL` (the app already knows how to sign `detail-media/...` paths).
- Members ordered by `sharing desc, net desc nulls last, name asc`.
- Include only `organizationMembers.status = 'ACTIVE'` and `users.accountDeletedAt is null`.
- Members who are not sharing still count in `totals.members`, never in money totals.

#### 1.1.7 One cleaner's jobs

Signature: `organization_member_jobs(p_viewer_id uuid, p_member_id uuid, p_group text, p_before timestamptz, p_limit integer) returns jsonb`.

- `p_group` in `('ACTIVE','COMPLETED','CANCELLED')`, else `raise exception 'Choose active, completed or cancelled jobs'`.
- `p_limit` clamped to 1..50 (default 20 when null).
- The member must belong to the viewer's organization, else `'This cleaner is not in your organization'`.
- The member must be sharing, else `'This cleaner has not agreed to share their work yet'`.
- Only jobs with `cleanerId = member.userId` and `coalesce(completionSubmittedAt, updatedAt) >= member.joinedAt`.
- Group filters: ACTIVE = `status in ('ASSIGNED','EN_ROUTE','IN_PROGRESS')`; COMPLETED = `'COMPLETED'`; CANCELLED = `'CANCELLED'`.
- Sort by `coalesce(completionSubmittedAt, scheduledDateTime, updatedAt) desc`; when `p_before` is
  given, only rows where that sort value `< p_before` (keyset pagination).

Return:

```json
{
  "member": { "memberId": "uuid", "name": "Tendai M", "photoPath": "...", "joinedAt": "...", "availability": "BUSY",
              "ratingAverage": 4.8, "ratingCount": 12, "jobsCompletedAllTime": 40 },
  "jobs": [
    { "jobId": "uuid", "status": "COMPLETED", "serviceType": "Basic house clean", "category": "HOUSE",
      "scheduledAt": "...", "completedAt": "...", "price": 25.00,
      "commission": 2.50, "net": 22.50, "moneyFinal": true, "rating": 5, "customerConfirmed": true }
  ],
  "nextBefore": "timestamp or null"
}
```

- `member.ratingAverage/ratingCount/jobsCompletedAllTime` use reviews/jobs since `joinedAt` only.
- `commission`/`net` = from `earnings` when finalized, else `null`; `moneyFinal` = finalized flag.
- `rating` = `reviews.rating` for that job or `null`.
- `customerConfirmed` = `data#>>'{customerCompletionResponse,status}' in ('CONFIRMED','AUTO_CONFIRMED')`.
- `nextBefore` = sort value of the last row when the page is full, else `null`.
- **Never** include `customerId`, `customerName`, `customerPhone`, `location`, `photos`,
  `completionPhotos`, `description`, `checklist` or messages.

#### 1.1.8 Live team view

Signature: `organization_team_live(p_viewer_id uuid) returns jsonb`.

For each consented member:

```json
{ "members": [
  { "memberId": "uuid", "name": "Tendai M", "photoPath": "...", "availability": "BUSY",
    "position": { "lat": -17.82, "lng": 31.05, "updatedAt": "..." },
    "currentJob": { "jobId": "uuid", "status": "EN_ROUTE", "serviceType": "Car wash", "scheduledAt": "..." } }
] }
```

- `position` only when `users.status <> 'OFFLINE'` and `users.locationUpdatedAt > now() - interval '10 minutes'`
  and `users.location ? 'lat'`; otherwise `null`. Use `(users.location->>'lat')::float8`, same for `lng`.
- `currentJob` = the member's most recently updated job with `status in ('ASSIGNED','EN_ROUTE','IN_PROGRESS')`, or `null`.
- Non‑sharing members are **omitted** from this response.

#### 1.1.9 Monthly statement

Signature: `organization_statement(p_viewer_id uuid, p_member_id uuid, p_from timestamptz, p_to timestamptz) returns jsonb`.

- `p_member_id` null = all sharing members; otherwise one member (same membership + sharing
  checks as §1.1.7).
- Range rule: at most 32 days (`'Choose one month at a time'`).
- Rows = COMPLETED jobs with finalized earnings in range (same start rule as §1.1.6), sorted by `completedAt asc`.

```json
{ "organization": { "name": "Sparkle Co" }, "range": { "from": "...", "to": "..." },
  "rows": [ { "completedAt": "...", "cleanerName": "Tendai M", "serviceType": "Office clean", "price": 40.00, "commission": 4.00, "net": 36.00 } ],
  "totals": { "jobs": 1, "gross": 40.00, "commission": 4.00, "net": 36.00 } }
```

#### 1.1.10 Grants

Add revoke/grant lines (rule 5) for all new functions:
`organization_sharing_consent_version()`, `organization_for_viewer(uuid)`,
`join_organization_with_consent(uuid,text,text,smallint)`,
`accept_organization_sharing(uuid,smallint)`, `leave_organization_secure(uuid)`,
`organization_team_summary(uuid,timestamptz,timestamptz)`,
`organization_member_jobs(uuid,uuid,text,timestamptz,integer)`,
`organization_team_live(uuid)`, `organization_statement(uuid,uuid,timestamptz,timestamptz)`.

### 1.2 API (`supabase/functions/marketplace-api/index.ts`)

Add these `case` blocks next to the existing organization cases. Do not change the existing four.

| Action | Input | Server steps | Returns |
|---|---|---|---|
| `joinOrganizationWithConsent` | `{ code, consentVersion }` | `authed()`, `requireActiveMarketplaceAccount`, `code = text(input.code,80).toUpperCase()`, `codeHash = await hash(code)`, rpc `join_organization_with_consent` with `p_email = (user.email ?? '').toLowerCase()`, `p_consent_version = Number(input.consentVersion)` | `{ success: true, organizationId }` |
| `acceptOrganizationSharing` | `{ consentVersion }` | `authed()`, rpc `accept_organization_sharing` | rpc result |
| `leaveOrganization` | `{ idempotencyKey }` | `authed()`, `requireKey`, rpc `leave_organization_secure` | rpc result |
| `getOrganizationDashboard` | `{ from, to }` (ISO strings) | `authed()`; parse both with `new Date(...)`, `fail(400,'Choose a valid date range.')` if invalid; rpc `organization_team_summary` | rpc result |
| `getOrganizationMemberJobs` | `{ memberId, group, before? }` | `authed()`; `memberId` must match a UUID regex else 400; rpc `organization_member_jobs` with `p_limit = 20` | rpc result |
| `getOrganizationLive` | `{}` | `authed()`; rpc `organization_team_live` | rpc result |
| `getOrganizationStatement` | `{ memberId?, from, to }` | as above; rpc `organization_statement` | rpc result |

Keep `joinOrganization` working for old app versions. Members who join through it will have no
consent and will see the consent prompt (§1.4.6) after updating.

### 1.3 Shared date helper

Date ranges are built in the app, not on the server. Create `mobile/utils/harareRange.ts`:

```ts
/** Harare is UTC+2 all year (no daylight saving). */
const OFFSET_MS = 2 * 60 * 60 * 1000;
export type RangeKey = 'today' | 'week' | 'month' | 'lastMonth';
export function harareRange(key: RangeKey, now = new Date()): { from: string; to: string; label: string } {
  const local = new Date(now.getTime() + OFFSET_MS); // shift so UTC getters read Harare wall time
  const y = local.getUTCFullYear(), m = local.getUTCMonth(), d = local.getUTCDate();
  const startOfDay = (yy: number, mm: number, dd: number) => new Date(Date.UTC(yy, mm, dd) - OFFSET_MS);
  if (key === 'today') return { from: startOfDay(y, m, d).toISOString(), to: startOfDay(y, m, d + 1).toISOString(), label: 'Today' };
  if (key === 'week') {
    const dow = (local.getUTCDay() + 6) % 7; // Monday = 0
    return { from: startOfDay(y, m, d - dow).toISOString(), to: startOfDay(y, m, d - dow + 7).toISOString(), label: 'This week' };
  }
  if (key === 'month') return { from: startOfDay(y, m, 1).toISOString(), to: startOfDay(y, m + 1, 1).toISOString(), label: 'This month' };
  return { from: startOfDay(y, m - 1, 1).toISOString(), to: startOfDay(y, m, 1).toISOString(), label: 'Last month' };
}
```

Money formatting everywhere: `` `$${Number(v ?? 0).toFixed(2)}` ``. Show `—` for `null`.

### 1.4 Mobile screens

Register every new route in `mobile/app/_layout.tsx` next to `<Stack.Screen name="organization" />`.
Use the same layout primitives and Tailwind classes as `mobile/app/organization.tsx`
(SafeAreaView, header with `ArrowLeft` + `goBackSafely`, `LoadingList`, `LoadingError`).
Icons from `lucide-react-native` only.

#### 1.4.1 `mobile/app/organization.tsx` (edit)

For the owner, above "Add a cleaner", add three full‑width buttons:
- "Team dashboard" → `router.push('/org-dashboard')`
- "Live team map" → `router.push('/org-live')`
- "Monthly statement" → `router.push('/org-statement')`

In the member list, a member row shows "Sharing" (green) or "Waiting to agree to share" (grey)
based on `sharingConsentAt` (lowercase key `sharingconsentat` if read from the table; the
existing screen reads via the `db` wrapper which maps names; check what key arrives and handle
both). Tapping a sharing member → `router.push({ pathname: '/org-member/[memberId]', params: { memberId } })`.

For a cleaner who is a member (not owner), add:
- When not sharing: a card "Your organization would like to see your work in Detail" with a
  button "Review and agree" → `router.push('/org-consent')`.
- A text button "Leave organization" → confirm with `appAlert('Leave organization?', 'Your organization will no longer see your jobs or earnings.', [{text:'Cancel',style:'cancel'},{text:'Leave',style:'destructive',onPress: ...}])` →
  `callFunction('leaveOrganization', { idempotencyKey: \`leave-org-${Date.now()}\` })`, then
  `goBackSafely()`.

#### 1.4.2 `mobile/app/org-consent.tsx` (new)

Static page with exactly this text, then two buttons.

Title: **What your organization can see**

> When you join an organization on Detail, its owner can see:
> - your name, profile photo and whether you are online
> - your jobs after you joined: service, date, status, price, Detail's commission and your amount after commission
> - your ratings from customers after you joined
> - your live location while you are online, to see where the team is
>
> Your organization cannot see customers' names, phone numbers, addresses, photos or your chats.
> You can leave the organization at any time in Profile → Organization. When you leave, the owner can no longer see any of your work.

Buttons:
- Primary "I agree": if `params.code` is present → `callFunction('joinOrganizationWithConsent', { code, consentVersion: 1 })`;
  otherwise → `callFunction('acceptOrganizationSharing', { consentVersion: 1 })`. On success `appAlert('Done', 'Your organization can now see your work in Detail.')` then `goBackSafely()`.
- Secondary "Not now" → `goBackSafely()` without calling anything.

Put the consent version in one constant: `export const ORG_SHARING_CONSENT_VERSION = 1;` in
`mobile/constants/organization.ts` and use it everywhere (never type `1` inline elsewhere).

#### 1.4.3 Join flow change (`mobile/app/cleaner-agreement.tsx`)

Change **only** the `joinOrganization` function (around line 98). Instead of calling
`joinOrganization` directly, navigate to the consent page:
`router.push({ pathname: '/org-consent', params: { code } })`. Then replace every place that
reads the `organizationJoined` state with `!!profile?.organizationId` (from `useAuth()`), so the
joined state shows correctly after the cleaner returns from the consent page. Remove the
`organizationJoined` state variable if nothing else uses it. Do not change any agreement wording
on that screen.

#### 1.4.4 `mobile/app/org-dashboard.tsx` (new)

- Range chips: Today / This week / This month / Last month (default This month), using `harareRange`.
- Calls `getOrganizationDashboard` on mount, on chip change and on pull‑to‑refresh.
- Top: 4 tiles in a 2×2 grid: **Jobs completed**, **Customers paid** (`gross`),
  **Detail commission** (`commission`), **After commission** (`net`).
  Under them one line: `{jobsActive} active now · {jobsCancelled} cancelled · ★ {ratingAverage} ({ratingCount})`.
- Then the member list (FlatList). Each row: photo, name, availability dot
  (green AVAILABLE "Online", amber BUSY "On a job", grey OFFLINE "Offline"), and right‑aligned
  `net` with `jobsCompleted jobs` under it. Non‑sharing rows show "Waiting to agree to share"
  and are not tappable.
- Tap a sharing row → `/org-member/[memberId]`.
- Empty team: "No cleaners yet. Invite your first cleaner from the Organization screen."
- Footer note (small, muted): "Customers pay cleaners directly. Amounts are from completed jobs
  in Detail. Detail's commission is 10% of each completed job."

#### 1.4.5 `mobile/app/org-member/[memberId].tsx` (new)

- Header: photo, name, availability, `★ ratingAverage (ratingCount)`, `jobsCompletedAllTime jobs since {joinedAt date}`.
- Segmented control: Active / Completed / Cancelled (default Completed). Calls
  `getOrganizationMemberJobs`; "Load more" when `nextBefore` is not null.
- Job row: serviceType, date (completedAt or scheduledAt, formatted `d MMM yyyy, HH:mm` Harare),
  status label, price, and for completed: `commission` and `net`; if `moneyFinal === false`
  show "Waiting for customer to confirm". Show `★ rating` if present.

Status labels: ASSIGNED "Booked", EN_ROUTE "On the way", IN_PROGRESS "Cleaning",
COMPLETED "Completed", CANCELLED "Cancelled".

#### 1.4.6 `mobile/app/org-live.tsx` (new)

- Use `@rnmapbox/maps` (already installed) the same way as `mobile/app/tracking/[jobId].tsx`
  (copy its MapView/Camera/PointAnnotation usage; do not invent new APIs).
- Poll `getOrganizationLive` every 30 s while the screen is focused (stop on blur/unmount).
- One marker per member with a non‑null `position`; label = first name.
- Below the map, a list of all returned members: name, availability, current job status +
  serviceType, or "No active job".
- Camera: fit all markers; if none, center on Harare `[31.0492, -17.8292]` zoom 10 and show
  "No cleaners are online right now".

#### 1.4.7 `mobile/app/org-statement.tsx` (new)

- Month picker: previous/next arrows around "December 2026" (no future months). Range = that
  calendar month in Harare (extend `harareRange` with a helper `harareMonth(year, monthIndex)`).
- Cleaner filter: "Whole team" + each sharing member (from the dashboard call).
- Calls `getOrganizationStatement`. Shows a table: date, cleaner, service, price, commission, net,
  then totals.
- "Share statement" button → `Share.share({ message })` where `message` is plain text:
  header line `"{org name}: statement for {Month YYYY}"`, then one line per row
  `"{d MMM} · {cleaner} · {service} · ${price} · commission ${commission} · net ${net}"`,
  then a totals line. (No file export in Phase 1; no new dependencies.)

### 1.5 Privacy policy text (both copies)

Add this paragraph under **"How information is shared"** in **both**
`site/src/PrivacyPolicy.tsx` and `mobile/app/privacy-policy.tsx`, and update "Last updated" to
the release date:

> If a cleaner joins a cleaning organization on Detail and agrees to share, the organization's
> owner can see that cleaner's name, profile photo, online status, live location while online,
> and the cleaner's jobs, ratings and earnings after joining. Organizations cannot see customers'
> names, phone numbers, addresses, photos or chats. A cleaner can leave an organization at any
> time, which ends this sharing.

After changing `site/src/PrivacyPolicy.tsx`, run `npm run build --prefix site` and confirm
`site/dist/privacy.html` contains the new paragraph (the build prerenders it for Google Play).

### 1.6 Admin dashboard (web, small)

In `site/src/admin/UserDetail.tsx`, where organization memberships are shown, add
"sharing since {date}" or "not sharing" per membership. The admin user API already returns
`organizationMemberships`; add `sharingconsentat` to that select in `marketplace-api` if it is
not already `*`.

### 1.7 Tests for Phase 1 (`supabase/tests/organization_dashboard.test.sql`)

Create users: owner O, cleaners A (will consent), B (will not), C (other organization), customer K.
Create organization for O; insert memberships for A and B directly with `joinedAt = now() - interval '10 days'`;
set A's consent with `accept_organization_sharing(A, 1)`.
Insert jobs for A: one COMPLETED 5 days ago with `earnings = {"gross":30,"commission":3,"net":27,"finalized":true}`,
one COMPLETED 20 days ago (before joining) with finalized earnings, one ASSIGNED, one CANCELLED 2 days ago;
a review rating 4 on the first job. Insert one COMPLETED job for B.

Assertions (at least these 14):
1. `organization_team_summary(O, now()-30d, now()+1d)->'totals'->>'jobsCompleted' = '1'` (pre‑join job excluded, B excluded).
2. totals gross = 30, commission = 3, net = 27.
3. totals jobsActive = 1, jobsCancelled = 1.
4. totals ratingAverage = 4.00, ratingCount = 1.
5. B's member entry has `sharing = false` and `net` is JSON null.
6. totals members = 2, membersSharing = 1.
7. Calling summary as A (not owner) raises `Only the organization owner can view team results`.
8. Range longer than 370 days raises.
9. `organization_member_jobs(O, B.member, 'COMPLETED', null, 20)` raises "has not agreed".
10. `organization_member_jobs(O, A.member, 'COMPLETED', null, 20)` returns 1 job and the job JSON has no key `customerId`, `location` or `photos`.
11. `organization_member_jobs` for C's membership (other org) raises "not in your organization".
12. `leave_organization_secure(A)` succeeds; afterwards A's `users.organizationId` is null and the summary shows members = 1.
13. `leave_organization_secure(O)` raises "owner cannot leave".
14. `join_organization_with_consent(..., 2::smallint)` raises the consent message.

Also add `mobile/utils/harareRange.test.ts` only if the mobile project already has a test
runner configured; otherwise skip (do not add Jest).

### 1.8 Phase 1 done when

- All commands in §0.4 pass.
- On a device: owner sees the dashboard with correct numbers for a consenting cleaner; a
  non‑consenting cleaner shows "Waiting to agree to share"; cleaner can consent and leave;
  live map shows an online cleaner; statement shares as text.

---

## Phase 2: Shared commission credit, pay shares, alerts

### 2.1 Migration `20261219010000_organization_credit_and_pay.sql`

#### 2.1.1 Owner can hold commission credit

Owners may not be cleaners. In `marketplace-api` `createPaynowWalletTopup`, change the role check
so a **non‑verification** top‑up is allowed when `profile.role === 'CLEANER'` **or** the actor owns
an organization (`organizations.ownerid = actor`). Keep the error message for everyone else. Do
not change the verification branch or the amount limits. The existing Paynow webhook credits
`COMMISSION` balance for the payer, so no webhook change is needed. Verify this by reading
`supabase/functions/paynow-webhook/index.ts` and `apply_paynow_status`; if top‑ups are credited
differently for non‑cleaners, stop and ask.

#### 2.1.2 Transfer credit to a cleaner

```sql
create or replace function public.organization_send_credit(
  p_owner_id uuid, p_member_id uuid, p_amount numeric, p_idempotency_key text
) returns jsonb language plpgsql security definer set search_path=public as $$
declare org_id uuid; m public.organizationMembers; owner_row public.users; existing public.walletTransactions;
begin
  if p_amount is null or p_amount < 0.50 or p_amount > 500 or p_amount <> round(p_amount, 2) then
    raise exception 'Send between $0.50 and $500.00';
  end if;
  select * into existing from public.walletTransactions where idempotencyKey = 'org_credit_out_' || p_idempotency_key;
  if found then return jsonb_build_object('success', true, 'replayed', true, 'amount', existing.amount); end if;
  org_id := public.organization_for_viewer(p_owner_id);
  if org_id is null or not exists(select 1 from public.organizations where id = org_id and ownerId = p_owner_id) then
    raise exception 'Only the organization owner can send credit';
  end if;
  select * into m from public.organizationMembers where id = p_member_id and organizationId = org_id and status = 'ACTIVE' for update;
  if not found then raise exception 'This cleaner is not in your organization'; end if;
  if m.sharingConsentAt is null then raise exception 'This cleaner has not agreed to share their work yet'; end if;
  select * into owner_row from public.users where id = p_owner_id for update;
  if owner_row.commissionBalance < p_amount then raise exception 'Top up your commission credit first'; end if;
  perform public.record_wallet_transaction(p_owner_id, 'DEBIT', p_amount, 'COMMISSION',
    'Commission credit sent to a team member', 'org_credit_out_' || p_idempotency_key, null, null);
  perform public.record_wallet_transaction(m.userId, 'CREDIT', p_amount, 'COMMISSION',
    'Commission credit from your organization', 'org_credit_in_' || p_idempotency_key, null, null);
  update public.walletTransactions set data = data || jsonb_build_object('organizationId', org_id, 'memberId', m.id)
   where idempotencyKey in ('org_credit_out_' || p_idempotency_key, 'org_credit_in_' || p_idempotency_key);
  return jsonb_build_object('success', true, 'replayed', false, 'amount', p_amount);
end; $$;
```

Credit sent to a cleaner **becomes the cleaner's** commission credit. There is no "take back" in
this phase. The owner UI must say so before sending (§2.3).

#### 2.1.3 Pay‑share settings (display only)

```sql
alter table public.organizationMembers
  add column if not exists payShareType text not null default 'NONE' check (payShareType in ('NONE','PERCENT_OF_NET','FIXED_PER_JOB')),
  add column if not exists payShareValue numeric(12,2) not null default 0 check (payShareValue >= 0);
```

Function `organization_set_pay_share(p_owner_id uuid, p_member_id uuid, p_type text, p_value numeric) returns jsonb`:
owner + membership checks as above; `PERCENT_OF_NET` requires `0 < value <= 100`;
`FIXED_PER_JOB` requires `0 < value <= 1000`; `NONE` forces value 0.

Extend `organization_statement` and `organization_member_jobs` (via `create or replace` in this
new migration, copying the Phase 1 body and adding fields) with per‑row `cleanerShare`:
- `PERCENT_OF_NET`: `round(net * payShareValue / 100, 2)`
- `FIXED_PER_JOB`: `least(payShareValue, net)`
- `NONE`: `null`

Statement totals add `cleanerShare` (sum, null if all null). The cleaner can see their own pay
share setting on their Organization screen ("Your organization records your share as 60% of the
amount after commission").

#### 2.1.4 Alerts

Use the existing `public.create_notification_outbox_with_id(p_notification_id uuid, p_user_id uuid,
p_title text, p_body text, p_type text, p_job_id uuid, p_data jsonb)` for all alerts. Use
`p_type = 'SYSTEM'` unless a matching type already exists. Make IDs deterministic so alerts never
repeat: `p_notification_id = md5('<alert-kind>:' || <unique key>)::uuid`.

| Alert | Trigger | Recipient | Title / body |
|---|---|---|---|
| Low credit | after any COMMISSION DEBIT on a sharing member where their `commissionBalance < 2.00` | owner | "Low commission credit" / "{name} has ${x} commission credit left. Send credit so they can keep taking jobs." Key: `low-credit:{memberUserId}:{harare date}` |
| Dispute opened | new `supportCases` row whose `cleanerId` is a sharing member | owner | "A job needs attention" / "A customer opened a case on a job by {name}." Key: `case:{caseId}` |
| Late cleaner | scheduled job for a sharing member still `ASSIGNED` 15 min after `scheduledDateTime` | owner | "Cleaner may be late" / "{name} has not started the {serviceType} booked for {HH:mm}." Key: `late:{jobId}` |

Implement low credit and dispute alerts as `after insert` triggers (on `walletTransactions` and
`supportCases`), each calling a `security definer` function that looks up membership and owner
and exits early when the user is not a sharing member. Implement late cleaner as a function
`organization_late_cleaner_alerts(p_now timestamptz)` and call it from the existing scheduled
worker that already runs periodic SQL (find where `expire_stale_cleaner_presence` is called and
add the call next to it). Triggers must never raise; wrap the body in
`begin ... exception when others then return new; end;`.

### 2.2 API

| Action | Input | Notes |
|---|---|---|
| `sendOrganizationCredit` | `{ memberId, amount, idempotencyKey }` | `amount` must equal `round2(Number(amount))`; rpc `organization_send_credit` |
| `setOrganizationPayShare` | `{ memberId, type, value }` | rpc `organization_set_pay_share` |

Add `ownerCommissionBalance` (owner's `users.commissionbalance`) and per‑member
`commissionBalance` (only for sharing members) to the `getOrganizationDashboard` response by
extending `organization_team_summary` in the Phase 2 migration.

### 2.3 Mobile

- Dashboard: a card "Team commission credit: ${ownerCommissionBalance}" with buttons
  "Top up" (reuse the existing top‑up screen/flow the cleaner wallet uses; pass nothing new) and
  "Send to a cleaner".
- Send flow: pick member → amount input (numeric, 2 decimals) → confirmation
  `appAlert('Send $X to {name}?', 'This becomes {name}'s commission credit and can't be taken back in the app.', ...)`
  → `sendOrganizationCredit` with `idempotencyKey = \`org-credit-${memberId}-${Date.now()}\``.
- Member page: show "Commission credit ${commissionBalance}" and a "Pay share" row that opens a
  small form (None / % of amount after commission / Fixed per job).
- Statement: add a "Cleaner share" column and total when present, and include it in the shared text.
- Footer text for pay share: "This is a record for your own payroll. Detail does not pay cleaners on your behalf."

### 2.4 Tests (`supabase/tests/organization_credit.test.sql`)

At least: send credit moves balances (owner −x, member +x) and writes two ledger rows; replay
with same key does not move money twice; insufficient owner credit raises; non‑member raises;
non‑consenting member raises; amount 0.499 and 500.01 raise; pay share 101% raises; statement
`cleanerShare` correct for each type; low‑credit trigger creates exactly one notification per
day; trigger failure does not block the debit.

---

## Phase 3A: Managers

- `organizationMembers.role` gains value `'MANAGER'` (no constraint exists today; add
  `check (role in ('CLEANER','MANAGER'))` in migration `20261226010000_organization_managers.sql`).
- Owner can invite a manager by email (new action `createOrganizationManagerInvite`, same code
  mechanism; store `data->>'role' = 'MANAGER'` on `organizationInvites` by adding a `role` column
  with default `'CLEANER'`). Managers join through the same consent page but with manager text:
  "As a manager you can see your team's jobs, ratings, online status and live map. You cannot
  see or move money."
- Replace `organization_for_viewer(p_user_id)` with a two‑argument version
  `organization_for_viewer(p_user_id uuid, p_money boolean)`: owner → org id; active MANAGER →
  org id only when `p_money = false`. Keep the one‑argument version as a wrapper calling
  `(p_user_id, true)`.
- Summary/member jobs/live for managers: same functions but money fields (`gross`, `commission`,
  `net`, `cleanerShare`, credit balances) are returned as `null` when the viewer is a manager.
  Statement, send credit and pay share: owner only.
- Managers are not counted as cleaners in totals and do not appear in the cleaner list.

## Phase 3B: Company badge

- Add `organizations.publicProfile boolean not null default false` and
  `organizations.logoPath text` (upload reuses the existing profile‑photo upload path pattern
  `detail-media/organization-logos/{orgId}/logo.jpg`).
- When `publicProfile` is true, cleaner cards in quotes/profiles (the API that builds
  `cleaner_booking_summary` and bid lists) add `organization: { name, logoPath, teamSize }` for
  sharing members only. `teamSize` = count of active sharing cleaners.
- Customer UI: one line under the cleaner name: "Part of {name} · team of {teamSize}".
- Do not combine ratings across the team in this phase.

## Phase 3C: Company receives bookings and assigns cleaners. DO NOT BUILD.

This changes who the customer contracts with and who pays commission, which touches the Cleaner
Agreement and money flows. Before any code, the business owner must answer in writing:
1. Does the customer pay the company or the individual cleaner?
2. Whose commission credit is charged when a company‑assigned job completes?
3. Can a company quote on a job, and who is shown to the customer before acceptance?
4. What does the Cleaner Agreement / a new Organization Agreement say about this?
5. How are disputes on company jobs resolved and who is accountable?

Once answered, a separate spec will be written. Until then, do not add booking assignment,
company quotes or multi‑cleaner jobs.

---

## Appendix A: Copy and labels

| Key | Text |
|---|---|
| Not sharing badge | Waiting to agree to share |
| Sharing badge | Sharing |
| Availability AVAILABLE | Online |
| Availability BUSY | On a job |
| Availability OFFLINE | Offline |
| Money not final | Waiting for customer to confirm |
| Dashboard footer | Customers pay cleaners directly. Amounts are from completed jobs in Detail. Detail's commission is 10% of each completed job. |
| Empty team | No cleaners yet. Invite your first cleaner from the Organization screen. |
| Live map empty | No cleaners are online right now |

## Appendix B: Common mistakes to avoid

- Reading `org.ownerId` from supabase-js: it is `org.ownerid`.
- Recomputing commission as `price * 0.1`. Use `jobs.earnings`.
- Counting jobs from before `joinedAt`, or from non‑sharing members.
- Returning customer fields (`customerName`, `location.address`, photos) to the organization.
- Using local device time for "this month": use `harareRange`.
- Forgetting `revoke/grant` on a new function (the API call will fail with permission denied).
- Editing an old migration instead of adding a new one.
- Changing Cleaner Agreement wording, or writing "escrow".
- Adding new native packages (the build will break the release process).
- Removing the old `joinOrganization` action (older app versions still call it).
