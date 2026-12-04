begin;

create function public.complete_account_profile()
returns void language plpgsql security definer set search_path = ''
as $$
declare
  user_id uuid := auth.uid();
  full_name text;
begin
  select nullif(trim(u.raw_user_meta_data->>'account_display_name'), '')
    into full_name from auth.users u
    where u.id = user_id and u.email_confirmed_at is not null;
  if full_name is null or length(full_name) > 120 then
    return;
  end if;

  insert into public.profiles (id, display_name)
    values (user_id, full_name) on conflict (id) do nothing;
end;
$$;

revoke all on function public.complete_account_profile() from public, anon, authenticated;
grant execute on function public.complete_account_profile() to authenticated;

commit;
