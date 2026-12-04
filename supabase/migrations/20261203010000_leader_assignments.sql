begin;

alter table public.event_groups
  add column church_id uuid references public.churches(id),
  add constraint event_groups_event_church_key unique (event_id, church_id);
create index event_groups_church_idx on public.event_groups(church_id);

create table public.organization_leaders (
  organization_id uuid not null references public.organizations(id),
  user_id uuid not null references public.profiles(id),
  primary key (organization_id, user_id)
);
create index organization_leaders_user_org_idx on public.organization_leaders(user_id, organization_id);

-- Preserve existing assignments and authorize the same accounts for their current organizations.
insert into public.organization_leaders (organization_id, user_id)
select distinct e.organization_id, l.user_id
from public.group_leaders l
join public.event_groups g on g.id = l.group_id
join public.events e on e.id = g.event_id;

alter table public.organization_leaders enable row level security;
revoke all on public.organization_leaders from public, anon, authenticated;
grant select on public.organization_leaders to authenticated;
create policy read_organization_leaders on public.organization_leaders for select to authenticated
  using (app_private.administers(organization_id));

create function app_private.manages_leader(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.organization_leaders l
    where l.user_id = target and app_private.administers(l.organization_id)
  );
$$;

create function app_private.administers_group(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.event_groups g join public.events e on e.id = g.event_id
    where g.id = target and app_private.administers(e.organization_id)
  );
$$;

create function app_private.leads_church(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.event_groups g where g.church_id = target and app_private.leads(g.id)
  );
$$;

revoke all on function app_private.manages_leader(uuid), app_private.administers_group(uuid),
  app_private.leads_church(uuid) from public, anon, authenticated;
grant execute on function app_private.manages_leader(uuid), app_private.administers_group(uuid),
  app_private.leads_church(uuid) to authenticated;

create policy read_managed_leader_profiles on public.profiles for select to authenticated
  using (app_private.manages_leader(id));
create policy read_managed_group_assignments on public.group_leaders for select to authenticated
  using (app_private.administers_group(group_id));
create policy read_assigned_churches on public.churches for select to authenticated
  using (app_private.leads_church(id));

create function public.set_church_leader(
  p_event_id uuid, p_church_id uuid, p_leader_id uuid, p_assign boolean
) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  organization uuid;
  church_name text;
  target_group uuid;
begin
  if p_event_id is null or p_church_id is null or p_leader_id is null or p_assign is null then
    raise exception 'Missing assignment fields' using errcode = '22004';
  end if;

  select e.organization_id into organization from public.events e where e.id = p_event_id;
  if not app_private.administers(organization) then
    raise exception 'Assignment not allowed' using errcode = '42501';
  end if;

  select c.name into church_name from public.churches c
  where c.id = p_church_id and c.organization_id = organization;
  if not found then
    raise exception 'Church does not belong to the event organization' using errcode = '42501';
  end if;

  -- Serialize changes to this event/church pair, including unlinks during the first assignment.
  perform pg_advisory_xact_lock(hashtextextended(p_event_id::text || p_church_id::text, 0));

  if p_assign then
    if not exists (
      select 1 from public.organization_leaders l
      join public.profiles p on p.id = l.user_id
      where l.organization_id = organization and l.user_id = p_leader_id and p.active
    ) then
      raise exception 'Leader is not eligible for this organization' using errcode = '42501';
    end if;

    insert into public.event_groups (event_id, church_id, name)
    values (p_event_id, p_church_id, church_name)
    on conflict on constraint event_groups_event_church_key do nothing;

    select g.id into target_group from public.event_groups g
    where g.event_id = p_event_id and g.church_id = p_church_id;

    insert into public.group_leaders (group_id, user_id) values (target_group, p_leader_id)
    on conflict do nothing;
  else
    delete from public.group_leaders l using public.event_groups g
    where l.group_id = g.id and g.event_id = p_event_id
      and g.church_id = p_church_id and l.user_id = p_leader_id;
  end if;
end;
$$;

revoke all on function public.set_church_leader(uuid, uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.set_church_leader(uuid, uuid, uuid, boolean) to authenticated;

commit;
