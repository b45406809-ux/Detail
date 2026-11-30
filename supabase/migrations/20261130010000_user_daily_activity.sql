-- One row per user, per day (Africa/Harare) and per platform when they use the app.
-- Written by the marketplace API on authenticated requests; read by the admin overview.
create table if not exists public.user_daily_activity (
  userid uuid not null references public.users(id) on delete cascade,
  day date not null,
  platform text not null check (platform in ('ios','android','web','unknown')),
  appversion text,
  firstseen timestamptz not null default now(),
  lastseen timestamptz not null default now(),
  primary key (userid, day, platform)
);
create index if not exists user_daily_activity_day_idx on public.user_daily_activity(day, platform);
alter table public.user_daily_activity enable row level security;
revoke all on public.user_daily_activity from anon, authenticated;
grant all on public.user_daily_activity to service_role;

-- Daily store downloads (first-time installs), filled by the daily store report job.
create table if not exists public.store_daily_downloads (
  day date not null,
  store text not null check (store in ('app_store','google_play')),
  downloads integer not null default 0,
  updates integer,
  updatedat timestamptz not null default now(),
  primary key (day, store)
);
alter table public.store_daily_downloads enable row level security;
revoke all on public.store_daily_downloads from anon, authenticated;
grant all on public.store_daily_downloads to service_role;

-- Audience numbers for the admin overview (review/test accounts and deleted accounts excluded).
create or replace function public.admin_audience_stats(p_today date, p_days integer default 14)
returns jsonb
language sql
security definer
set search_path = public
as $$
  with real_users as (
    select id, role, createdat from public.users
    where coalesce(isreviewaccount, false) = false and accountdeletedat is null
  ),
  activity as (
    select a.* from public.user_daily_activity a join real_users u on u.id = a.userid
    where a.day > p_today - p_days
  ),
  latest_platform as (
    select distinct on (a.userid) a.userid, a.platform
    from public.user_daily_activity a join real_users u on u.id = a.userid
    where a.day > p_today - 30 and a.platform <> 'unknown'
    order by a.userid, a.day desc, a.lastseen desc
  )
  select jsonb_build_object(
    'totalUsers', (select count(*) from real_users),
    'customers', (select count(*) from real_users where role = 'CUSTOMER'),
    'cleaners', (select count(*) from real_users where role = 'CLEANER'),
    'signupsToday', (select count(*) from real_users where (createdat at time zone 'Africa/Harare')::date = p_today),
    'signups7d', (select count(*) from real_users where (createdat at time zone 'Africa/Harare')::date > p_today - 7),
    'activeToday', (select count(distinct userid) from activity where day = p_today),
    'active7d', (select count(distinct userid) from activity where day > p_today - 7),
    'active30d', (select count(distinct a.userid) from public.user_daily_activity a join real_users u on u.id = a.userid where a.day > p_today - 30),
    'activeTodayByPlatform', coalesce((select jsonb_object_agg(platform, n) from (select platform, count(distinct userid) as n from activity where day = p_today group by platform) t), '{}'::jsonb),
    'usersByPlatform30d', coalesce((select jsonb_object_agg(platform, n) from (select platform, count(*) as n from latest_platform group by platform) t), '{}'::jsonb),
    'series', coalesce((select jsonb_agg(jsonb_build_object('day', d::date, 'active', coalesce(x.active, 0), 'ios', coalesce(x.ios, 0), 'android', coalesce(x.android, 0), 'signups', coalesce(s.signups, 0)) order by d)
      from generate_series(p_today - (p_days - 1), p_today, interval '1 day') as g(d)
      left join (select day, count(distinct userid) as active, count(distinct userid) filter (where platform = 'ios') as ios, count(distinct userid) filter (where platform = 'android') as android from activity group by day) x on x.day = d::date
      left join (select (createdat at time zone 'Africa/Harare')::date as day, count(*) as signups from real_users group by 1) s on s.day = d::date), '[]'::jsonb),
    'downloads', coalesce((select jsonb_agg(jsonb_build_object('day', day, 'store', store, 'downloads', downloads) order by day) from public.store_daily_downloads where day > p_today - p_days), '[]'::jsonb),
    'downloadsTotal', coalesce((select jsonb_object_agg(store, n) from (select store, sum(downloads) as n from public.store_daily_downloads group by store) t), '{}'::jsonb),
    'trackingSince', (select min(day) from public.user_daily_activity)
  );
$$;
revoke all on function public.admin_audience_stats(date, integer) from public, anon, authenticated;
grant execute on function public.admin_audience_stats(date, integer) to service_role;
