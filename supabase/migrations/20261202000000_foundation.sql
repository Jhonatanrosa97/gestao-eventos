begin;

create schema app_private;
revoke all on schema app_private from public, anon, authenticated;
grant usage on schema app_private to authenticated;

create table public.profiles (
  id uuid primary key references auth.users(id),
  display_name text not null check (length(trim(display_name)) > 0),
  active boolean not null default true
);

create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0)
);

create table public.organization_admins (
  organization_id uuid not null references public.organizations(id),
  user_id uuid not null references public.profiles(id),
  primary key (organization_id, user_id)
);

create table public.events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) > 0),
  default_price_cents integer not null check (default_price_cents >= 0)
);

create table public.event_groups (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  name text not null check (length(trim(name)) > 0),
  unique (event_id, id)
);

create table public.group_leaders (
  group_id uuid not null references public.event_groups(id),
  user_id uuid not null references public.profiles(id),
  primary key (group_id, user_id)
);

create table public.registrations (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  group_id uuid not null,
  participant_id uuid not null references public.profiles(id),
  price_cents integer not null check (price_cents >= 0),
  foreign key (event_id, group_id) references public.event_groups(event_id, id),
  unique (event_id, participant_id)
);

create index organization_admins_user_org_idx on public.organization_admins(user_id, organization_id);
create index events_org_idx on public.events(organization_id);
create index group_leaders_user_group_idx on public.group_leaders(user_id, group_id);
create index registrations_participant_idx on public.registrations(participant_id);
create index registrations_group_idx on public.registrations(group_id);

create function app_private.active_user() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from public.profiles where id = auth.uid() and active);
$$;

create function app_private.administers(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select app_private.active_user() and exists (
    select 1 from public.organization_admins where organization_id = target and user_id = auth.uid()
  );
$$;

create function app_private.leads(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select app_private.active_user() and exists (
    select 1 from public.group_leaders where group_id = target and user_id = auth.uid()
  );
$$;

create function app_private.reads_group(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select app_private.active_user() and exists (
    select 1 from public.event_groups g join public.events e on e.id = g.event_id
    where g.id = target and (
      app_private.administers(e.organization_id) or app_private.leads(g.id)
      or exists (select 1 from public.registrations r where r.group_id = g.id and r.participant_id = auth.uid())
    )
  );
$$;

create function app_private.reads_event(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select app_private.active_user() and exists (
    select 1 from public.events e where e.id = target and (
      app_private.administers(e.organization_id)
      or exists (select 1 from public.event_groups g where g.event_id = e.id and app_private.reads_group(g.id))
    )
  );
$$;

revoke all on all functions in schema app_private from public, anon, authenticated;
grant execute on function app_private.active_user(), app_private.administers(uuid),
  app_private.leads(uuid), app_private.reads_group(uuid), app_private.reads_event(uuid) to authenticated;

alter table public.profiles enable row level security;
alter table public.organizations enable row level security;
alter table public.organization_admins enable row level security;
alter table public.events enable row level security;
alter table public.event_groups enable row level security;
alter table public.group_leaders enable row level security;
alter table public.registrations enable row level security;

revoke all on public.profiles, public.organizations, public.organization_admins, public.events,
  public.event_groups, public.group_leaders, public.registrations from public, anon, authenticated;
grant select on public.profiles, public.organizations, public.organization_admins, public.events,
  public.event_groups, public.group_leaders, public.registrations to authenticated;

create policy read_own_active_profile on public.profiles for select to authenticated
  using (id = (select auth.uid()) and active);
create policy read_own_admin_assignments on public.organization_admins for select to authenticated
  using (user_id = (select auth.uid()) and (select app_private.active_user()));
create policy read_own_leader_assignments on public.group_leaders for select to authenticated
  using (user_id = (select auth.uid()) and (select app_private.active_user()));
create policy read_organizations on public.organizations for select to authenticated
  using (app_private.administers(id) or exists (
    select 1 from public.events e where e.organization_id = organizations.id
  ));
create policy read_events on public.events for select to authenticated
  using (app_private.reads_event(id));
create policy read_groups on public.event_groups for select to authenticated
  using (app_private.reads_group(id));
create policy read_registrations on public.registrations for select to authenticated
  using ((select app_private.active_user()) and (
    participant_id = (select auth.uid()) or app_private.leads(group_id) or exists (
      select 1 from public.events e where e.id = registrations.event_id
        and app_private.administers(e.organization_id)
    )
  ));

commit;
