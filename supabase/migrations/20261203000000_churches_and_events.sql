begin;

create table public.churches (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id),
  name text not null check (length(trim(name)) between 1 and 120)
);

create unique index churches_org_name_idx on public.churches(organization_id, lower(trim(name)));
alter table public.churches enable row level security;
revoke all on public.churches from public, anon, authenticated;
grant select on public.churches to authenticated;
grant insert (organization_id, name), update (name) on public.churches to authenticated;

create policy read_churches on public.churches for select to authenticated
  using (app_private.administers(organization_id));
create policy create_churches on public.churches for insert to authenticated
  with check (app_private.administers(organization_id));
create policy edit_churches on public.churches for update to authenticated
  using (app_private.administers(organization_id))
  with check (app_private.administers(organization_id));

alter table public.events
  add column starts_on date,
  add column ends_on date,
  add constraint events_dates_order check (ends_on is null or (starts_on is not null and ends_on >= starts_on)),
  add constraint events_name_length check (length(trim(name)) <= 120) not valid;

grant insert (organization_id, name, default_price_cents, starts_on, ends_on),
  update (name, default_price_cents, starts_on, ends_on) on public.events to authenticated;

-- Test the organization on the new row directly so INSERT RETURNING can read it.
create policy read_events_as_admin on public.events for select to authenticated
  using (app_private.administers(organization_id));

create policy create_events on public.events for insert to authenticated
  with check (app_private.administers(organization_id));
create policy edit_events on public.events for update to authenticated
  using (app_private.administers(organization_id))
  with check (app_private.administers(organization_id));

commit;
