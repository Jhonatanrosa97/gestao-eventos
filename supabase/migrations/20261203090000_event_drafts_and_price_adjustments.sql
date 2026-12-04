begin;

alter table public.events
  add column status text not null default 'open' check (status in ('draft','open')),
  add column dates_confirmed boolean not null default false,
  add column venue text check (length(trim(venue)) between 1 and 180),
  add column city text check (length(trim(city)) between 1 and 120),
  add column state_code text check (state_code ~ '^[A-Z]{2}$');

grant insert (status,dates_confirmed,venue,city,state_code),
  update (status,dates_confirmed,venue,city,state_code) on public.events to authenticated;

create policy draft_events_are_administrator_only on public.events
  as restrictive for select to authenticated
  using (status <> 'draft' or app_private.administers(organization_id));

create function app_private.block_draft_event_group() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  event_status text;
begin
  select status into event_status from public.events where id=new.event_id for share;
  if event_status='draft' then
    raise exception 'Draft events cannot receive groups' using errcode='22023';
  end if;
  return new;
end;
$$;
revoke all on function app_private.block_draft_event_group() from public, anon, authenticated;
create trigger block_draft_event_group before insert or update of event_id on public.event_groups
  for each row execute function app_private.block_draft_event_group();

create function app_private.protect_event_groups_from_draft() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if old.status is distinct from new.status and new.status='draft'
     and exists (select 1 from public.event_groups g where g.event_id=new.id) then
    raise exception 'Events with groups cannot return to draft' using errcode='22023';
  end if;
  return new;
end;
$$;
revoke all on function app_private.protect_event_groups_from_draft() from public, anon, authenticated;
create trigger protect_event_groups_from_draft before update of status on public.events
  for each row execute function app_private.protect_event_groups_from_draft();

create table app_private.registration_price_audit (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid not null references public.registrations(id),
  actor_id uuid not null references public.profiles(id),
  previous_cents integer not null check (previous_cents >= 0),
  new_cents integer not null check (new_cents >= 0),
  reason text not null check (length(trim(reason)) between 1 and 500),
  recorded_at timestamptz not null default now()
);
revoke all on app_private.registration_price_audit from public, anon, authenticated;

create function public.change_registration_price(p_registration_id uuid,p_price_cents integer,p_reason text)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.registrations%rowtype;
  reason text := nullif(trim(p_reason),'');
begin
  if p_price_cents is null or p_price_cents < 0 or reason is null or length(reason)>500 then
    raise exception 'Invalid registration price adjustment' using errcode='22023';
  end if;

  select * into item from public.registrations where id=p_registration_id for update;
  if not found or item.participant_id=actor or not exists (
    select 1 from public.events e where e.id=item.event_id
      and (app_private.administers(e.organization_id) or app_private.leads(item.group_id))
  ) then
    raise exception 'Registration adjustment not allowed' using errcode='42501';
  end if;
  if item.price_cents=p_price_cents then return; end if;

  update public.registrations set price_cents=p_price_cents where id=item.id;
  insert into app_private.registration_price_audit (registration_id,actor_id,previous_cents,new_cents,reason)
    values (item.id,actor,item.price_cents,p_price_cents,reason);
end;
$$;
revoke all on function public.change_registration_price(uuid,integer,text) from public,anon,authenticated;
grant execute on function public.change_registration_price(uuid,integer,text) to authenticated;

commit;
