create function public.guard_marketplace_profile_name()
returns trigger language plpgsql set search_path=public as $$
declare cleaned text;
begin
  if new.isReviewAccount or not coalesce(new.hasCompletedProfile,false)
    or (tg_op='UPDATE' and new.displayName is not distinct from old.displayName
      and old.hasCompletedProfile) then return new; end if;
  cleaned := trim(regexp_replace(coalesce(new.displayName,''),'[[:space:]]+',' ','g'));
  if length(cleaned) not between 2 and 120 or cleaned ~ '[[:digit:][:cntrl:]@#_]'
    or lower(cleaned) in ('thug','test','testing','anonymous','unknown','user','admin','guest','nobody','asdf','fuck','shit') then
    raise exception 'Enter the name you use in real life, without handles or placeholders.';
  end if;
  new.displayName := cleaned;
  return new;
end;
$$;
create trigger users_guard_marketplace_profile_name
before insert or update of displayName,hasCompletedProfile on public.users
for each row execute function public.guard_marketplace_profile_name();
