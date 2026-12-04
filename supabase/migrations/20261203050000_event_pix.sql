begin;

create table public.event_payment_settings (
  event_id uuid primary key references public.events(id),
  pix_key_type text check (pix_key_type in ('cpf','cnpj','email','phone','random')),
  pix_key text check (length(trim(pix_key)) between 1 and 120 and pix_key !~ '[[:space:]]'),
  recipient_name text check (length(trim(recipient_name)) between 1 and 120),
  bank_name text check (length(trim(bank_name)) between 1 and 120),
  instructions text check (length(trim(instructions)) between 1 and 500),
  accepts_receipts boolean not null default true,
  is_test boolean not null default true,
  check (
    (pix_key is null and pix_key_type is null and recipient_name is null and bank_name is null)
    or (pix_key is not null and pix_key_type is not null and recipient_name is not null)
  )
);

alter table public.event_payment_settings enable row level security;
revoke all on public.event_payment_settings from public, anon, authenticated;
grant select on public.event_payment_settings to authenticated;
grant insert (event_id,pix_key_type,pix_key,recipient_name,bank_name,instructions,accepts_receipts,is_test),
  update (pix_key_type,pix_key,recipient_name,bank_name,instructions,accepts_receipts,is_test)
  on public.event_payment_settings to authenticated;

create policy read_event_payment_settings on public.event_payment_settings for select to authenticated
  using (exists (select 1 from public.events e where e.id = event_payment_settings.event_id));
create policy create_event_payment_settings on public.event_payment_settings for insert to authenticated
  with check (exists (
    select 1 from public.events e where e.id = event_payment_settings.event_id
      and app_private.administers(e.organization_id)
  ));
create policy edit_event_payment_settings on public.event_payment_settings for update to authenticated
  using (exists (
    select 1 from public.events e where e.id = event_payment_settings.event_id
      and app_private.administers(e.organization_id)
  ))
  with check (exists (
    select 1 from public.events e where e.id = event_payment_settings.event_id
      and app_private.administers(e.organization_id)
  ));

create table app_private.event_payment_settings_audit (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  actor_id uuid references public.profiles(id),
  fields_changed text[] not null,
  recorded_at timestamptz not null default now()
);
revoke all on app_private.event_payment_settings_audit from public, anon, authenticated;

create function app_private.audit_event_payment_settings() returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  changed text[];
begin
  if tg_op = 'INSERT' then
    changed := array['created'];
  else
    select array_agg(n.key order by n.key) into changed from jsonb_each(to_jsonb(new)) n
    join jsonb_each(to_jsonb(old)) o on o.key = n.key
    where n.value is distinct from o.value;
  end if;
  if changed is not null then
    insert into app_private.event_payment_settings_audit (event_id,actor_id,fields_changed)
    values (new.event_id,auth.uid(),changed);
  end if;
  return new;
end;
$$;
revoke all on function app_private.audit_event_payment_settings() from public, anon, authenticated;
create trigger audit_event_payment_settings after insert or update on public.event_payment_settings
  for each row execute function app_private.audit_event_payment_settings();

-- Keep existing submissions readable if the organization turns off future uploads.
create function app_private.check_receipt_setting() returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.receipt_extension is not null and exists (
    select 1 from public.registrations r join public.event_payment_settings s on s.event_id = r.event_id
    where r.id = new.registration_id and not s.accepts_receipts
  ) and not exists (select 1 from public.payment_submissions s where s.id = new.id) then
    raise exception 'Receipts disabled for this event' using errcode = '22023';
  end if;
  return new;
end;
$$;
revoke all on function app_private.check_receipt_setting() from public, anon, authenticated;
create trigger check_receipt_setting before insert on public.payment_submissions
  for each row execute function app_private.check_receipt_setting();

commit;
