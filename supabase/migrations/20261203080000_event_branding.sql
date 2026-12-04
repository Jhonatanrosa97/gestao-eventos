begin;

alter table public.events
  add column branding_key text
    check (branding_key is null or branding_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$');

-- The existing event policies continue to restrict updates to organization administrators.
grant insert (branding_key), update (branding_key) on public.events to authenticated;

commit;
