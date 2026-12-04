begin;

create table public.denominations (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (length(trim(code)) between 1 and 32),
  name text not null check (length(trim(name)) between 1 and 180)
);

alter table public.organizations add column denomination_id uuid references public.denominations(id);
create index organizations_denomination_idx on public.organizations(denomination_id);

alter table public.churches
  add column active boolean not null default true,
  add column source_ref text,
  add constraint churches_org_source_ref_key unique (organization_id,source_ref),
  add constraint churches_id_organization_id_key unique (id,organization_id);

create table public.congregation_leaders (
  id uuid primary key default gen_random_uuid(),
  church_id uuid not null,
  organization_id uuid not null,
  full_name text not null check (length(trim(full_name)) between 1 and 120),
  display_name text check (length(trim(display_name)) between 1 and 120),
  user_id uuid,
  active boolean not null default true,
  source_ref text,
  foreign key (church_id,organization_id) references public.churches(id,organization_id),
  foreign key (organization_id,user_id) references public.organization_leaders(organization_id,user_id),
  unique (church_id,source_ref),
  unique (church_id,user_id)
);
create index congregation_leaders_user_church_idx on public.congregation_leaders(user_id,church_id) where active;

alter table public.denominations enable row level security;
alter table public.congregation_leaders enable row level security;
revoke all on public.denominations, public.congregation_leaders from public, anon, authenticated;
grant select on public.denominations to authenticated;
grant select (id,church_id,organization_id,full_name,display_name,user_id,active) on public.congregation_leaders to authenticated;
grant insert (church_id,organization_id,full_name,display_name,user_id,active),
  update (full_name,display_name,user_id,active) on public.congregation_leaders to authenticated;
grant update (active) on public.churches to authenticated;

create policy read_denominations on public.denominations for select to authenticated
  using (exists (select 1 from public.organizations o where o.denomination_id = denominations.id));
create policy read_congregation_leaders on public.congregation_leaders for select to authenticated
  using (app_private.administers(organization_id));
create policy create_congregation_leaders on public.congregation_leaders for insert to authenticated
  with check (app_private.administers(organization_id));
create policy edit_congregation_leaders on public.congregation_leaders for update to authenticated
  using (app_private.administers(organization_id))
  with check (app_private.administers(organization_id));

create or replace function app_private.leads(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select app_private.active_user() and exists (
    select 1 from public.group_leaders l
    join public.event_groups g on g.id = l.group_id
    join public.events e on e.id = g.event_id
    join public.organizations o on o.id = e.organization_id
    where l.group_id = target and l.user_id = auth.uid()
      and (o.denomination_id is null or exists (
        select 1 from public.congregation_leaders c
        where c.church_id = g.church_id and c.organization_id = o.id
          and c.user_id = l.user_id and c.active
      ))
  );
$$;

alter policy read_own_leader_assignments on public.group_leaders
  using (user_id = (select auth.uid()) and app_private.leads(group_id));

create function app_private.enforce_congregation_group_leader() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  target_church uuid;
  target_org uuid;
  target_denomination uuid;
begin
  select g.church_id,e.organization_id,o.denomination_id into target_church,target_org,target_denomination
  from public.event_groups g join public.events e on e.id = g.event_id
  join public.organizations o on o.id = e.organization_id where g.id = new.group_id;

  if target_church is not null then
    perform 1 from public.churches c where c.id = target_church and c.organization_id = target_org and c.active
    for share;
    if not found then
      raise exception 'Congregation is not active in the event organization' using errcode = '42501';
    end if;
  end if;

  if target_denomination is not null then
    perform 1 from public.congregation_leaders l where l.church_id = target_church
      and l.organization_id = target_org and l.user_id = new.user_id and l.active for share;
    if not found then
      raise exception 'Leader is not authorized for this congregation' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function app_private.enforce_congregation_group_leader() from public, anon, authenticated;
create trigger enforce_congregation_group_leader
  before insert or update of group_id,user_id on public.group_leaders
  for each row execute function app_private.enforce_congregation_group_leader();

-- A stored roster entry grants no access on its own. Removing or replacing an account
-- removes the prior event assignments so reconnecting the account cannot revive them.
create function app_private.revoke_old_congregation_assignments() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if old.user_id is not null and (old.user_id is distinct from new.user_id or (old.active and not new.active)) then
    delete from public.group_leaders l using public.event_groups g, public.organizations o
    where g.id = l.group_id and g.church_id = old.church_id and l.user_id = old.user_id
      and o.id = old.organization_id and o.denomination_id is not null;
  end if;
  return new;
end;
$$;
revoke all on function app_private.revoke_old_congregation_assignments() from public, anon, authenticated;
create trigger revoke_old_congregation_assignments
  after update of user_id,active on public.congregation_leaders
  for each row execute function app_private.revoke_old_congregation_assignments();

create view public.congregation_event_counts with (security_invoker = true) as
select g.church_id,e.organization_id,e.id as event_id,e.name as event_name,
  count(r.id) as registration_count
from public.event_groups g join public.events e on e.id = g.event_id
left join public.registrations r on r.group_id = g.id and r.event_id = e.id
where g.church_id is not null and app_private.administers(e.organization_id)
group by g.church_id,e.organization_id,e.id,e.name;
revoke all on public.congregation_event_counts from public, anon, authenticated;
grant select on public.congregation_event_counts to authenticated;

commit;
