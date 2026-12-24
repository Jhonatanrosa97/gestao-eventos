begin;

alter table public.profiles
  add column managed_participant boolean not null default false,
  add column auth_user_id uuid generated always as
    (case when not managed_participant then id end) stored references auth.users(id),
  drop constraint profiles_id_fkey;

create table app_private.leader_contact_profiles (
  user_id uuid primary key references auth.users(id),
  phone text not null check (phone ~ '^\+?[0-9]{10,15}$'),
  city text not null check (length(city) between 2 and 100),
  state_code text not null check (state_code in (
    'AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA',
    'PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO'
  ))
);
revoke all on app_private.leader_contact_profiles from public,anon,authenticated;

create function public.read_my_leader_contact()
returns table(phone text,city text,state_code text)
language sql stable security definer set search_path=''
as $$
  select p.phone,p.city,p.state_code from app_private.leader_contact_profiles p
  where p.user_id=auth.uid() and app_private.active_user();
$$;

create function public.save_my_leader_contact(p_phone text,p_city text,p_state_code text)
returns void language plpgsql security definer set search_path=''
as $$
begin
  if not app_private.active_user() or not exists (
    select 1 from public.congregation_leaders l where l.user_id=auth.uid() and l.active
  ) then
    raise exception 'Leader authorization required' using errcode='42501';
  end if;
  insert into app_private.leader_contact_profiles(user_id,phone,city,state_code)
  values (auth.uid(),app_private.retreat_phone(p_phone),trim(p_city),upper(trim(p_state_code)))
  on conflict (user_id) do update
  set phone=excluded.phone,city=excluded.city,state_code=excluded.state_code;
end;
$$;

create function public.register_managed_participant(
  p_id uuid,p_group_id uuid,p_name text,p_age integer,p_phone text,
  p_emergency_name text,p_emergency_phone text,p_emergency_relationship text
)
returns uuid language plpgsql security definer set search_path=''
as $$
declare
  actor uuid := auth.uid();
  group_event public.events%rowtype;
  directory_leader uuid;
  signup_price integer;
  lot_id uuid;
  normalized_phone text := app_private.retreat_phone(p_phone);
  emergency_phone text := app_private.retreat_phone(p_emergency_phone);
  participant_name text := trim(p_name);
begin
  select e.* into group_event from public.events e
  join public.event_groups g on g.event_id=e.id
  where g.id=p_group_id for share of e;
  if not found or not app_private.leads(p_group_id) then
    raise exception 'Group authorization required' using errcode='42501';
  end if;
  select l.id into directory_leader from public.congregation_leaders l
  join public.event_groups g on g.church_id=l.church_id
  where g.id=p_group_id and l.organization_id=group_event.organization_id
    and l.user_id=actor and l.active for share of l;
  if directory_leader is null then
    raise exception 'Congregation authorization required' using errcode='42501';
  end if;
  if p_id is null or p_age is null or p_age not between 0 and 120
    or participant_name is null or length(participant_name) not between 2 and 120
    or normalized_phone is null or normalized_phone !~ '^\+?[0-9]{10,15}$'
    or emergency_phone is null or emergency_phone !~ '^\+?[0-9]{10,15}$'
    or p_emergency_name is null or length(trim(p_emergency_name)) not between 2 and 120
    or p_emergency_relationship is null or p_emergency_relationship not in ('responsavel','familiar','amizade','outro')
  then
    raise exception 'Invalid participant details' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_id::text,0));
  if exists (select 1 from public.registrations where id=p_id) then
    if exists (
      select 1 from public.registrations r
      join public.profiles p on p.id=r.participant_id
      join app_private.event_participant_details d on d.participant_id=p.id and d.event_id=r.event_id
      where r.id=p_id and p.managed_participant and r.group_id=p_group_id
        and r.assigned_directory_leader_id=directory_leader and p.display_name=participant_name
        and d.declared_age=p_age and d.participant_phone=normalized_phone
        and d.emergency_contact_name=trim(p_emergency_name)
        and d.emergency_contact_phone=emergency_phone
        and d.emergency_contact_relationship=p_emergency_relationship
    ) then return p_id; end if;
    raise exception 'Registration reference already in use' using errcode='23505';
  end if;

  signup_price := app_private.event_signup_price(group_event.id,group_event.default_price_cents);
  lot_id := (app_private.event_lot_at(group_event.id,(statement_timestamp() at time zone 'America/Sao_Paulo')::date)).id;
  if group_event.status <> 'open' or signup_price is null then
    raise exception 'No current registration price' using errcode='22023';
  end if;

  insert into public.profiles(id,display_name,managed_participant) values (p_id,participant_name,true);
  insert into public.registrations(id,event_id,group_id,participant_id,price_cents,pricing_lot_id,assigned_directory_leader_id)
  values (p_id,group_event.id,p_group_id,p_id,signup_price,lot_id,directory_leader);
  insert into app_private.event_participant_details(
    event_id,participant_id,declared_age,participant_phone,
    emergency_contact_name,emergency_contact_phone,emergency_contact_relationship
  ) values (group_event.id,p_id,p_age,normalized_phone,trim(p_emergency_name),emergency_phone,p_emergency_relationship);
  return p_id;
end;
$$;

revoke all on function public.read_my_leader_contact(),
  public.save_my_leader_contact(text,text,text),
  public.register_managed_participant(uuid,uuid,text,integer,text,text,text,text)
  from public,anon,authenticated;
grant execute on function public.read_my_leader_contact(),
  public.save_my_leader_contact(text,text,text),
  public.register_managed_participant(uuid,uuid,text,integer,text,text,text,text)
  to authenticated;
create function app_private.require_managed_retreat_registration()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
  if exists (
    select 1 from public.events e where e.id=new.event_id
      and e.participant_portal_key='alta-frequencia-2027'
  ) and not exists (
    select 1 from public.profiles p where p.id=new.participant_id and p.managed_participant
  ) then
    raise exception 'Registration must be created by the assigned leader' using errcode='42501';
  end if;
  return new;
end;
$$;
revoke all on function app_private.require_managed_retreat_registration() from public,anon,authenticated;
create trigger require_managed_retreat_registration before insert on public.registrations
  for each row execute function app_private.require_managed_retreat_registration();

notify pgrst, 'reload schema';
commit;
