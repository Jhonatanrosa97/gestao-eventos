begin;

create table public.payment_submissions (
  id uuid primary key,
  registration_id uuid not null references public.registrations(id),
  submitted_by uuid not null references public.profiles(id),
  amount_cents integer not null check (amount_cents > 0),
  paid_on date not null,
  method text not null check (method in ('pix','cash','transfer','other')),
  note text check (length(note) <= 500),
  status text not null check (status in ('draft','pending','confirmed','rejected')),
  receipt_extension text check (receipt_extension in ('pdf','png','jpg')),
  receipt_path text generated always as (id::text || '.' || receipt_extension) stored,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references public.profiles(id),
  rejection_reason text check (length(rejection_reason) <= 500)
);
create index payment_submissions_registration_idx on public.payment_submissions(registration_id, created_at desc);

create table public.confirmed_payments (
  submission_id uuid primary key references public.payment_submissions(id),
  amount_cents integer not null check (amount_cents > 0),
  confirmed_by uuid not null references public.profiles(id),
  confirmed_at timestamptz not null default now()
);

create table app_private.payment_audit (
  id uuid primary key default gen_random_uuid(),
  submission_id uuid not null references public.payment_submissions(id),
  actor_id uuid not null references public.profiles(id),
  action text not null check (action in ('submitted','confirmed','rejected')),
  recorded_at timestamptz not null default now()
);
revoke all on app_private.payment_audit from public, anon, authenticated;

alter table public.payment_submissions enable row level security;
alter table public.confirmed_payments enable row level security;
revoke all on public.payment_submissions, public.confirmed_payments from public, anon, authenticated;
grant select on public.payment_submissions, public.confirmed_payments to authenticated;

-- Registration RLS applies here as well. Only the owner sees an unfinished upload.
create policy read_payment_submissions on public.payment_submissions for select to authenticated
  using (exists (select 1 from public.registrations r where r.id = registration_id)
    and (status <> 'draft' or submitted_by = (select auth.uid())));
create policy read_confirmed_payments on public.confirmed_payments for select to authenticated
  using (exists (select 1 from public.payment_submissions s where s.id = submission_id and s.status = 'confirmed'));

create view public.registration_balances with (security_invoker = true) as
select r.id as registration_id, r.price_cents,
  totals.confirmed_cents, totals.pending_cents,
  greatest(r.price_cents - totals.confirmed_cents, 0) as balance_cents,
  greatest(totals.confirmed_cents - r.price_cents, 0) as excess_cents
from public.registrations r
cross join lateral (
  select coalesce(sum(c.amount_cents),0) as confirmed_cents,
    coalesce(sum(s.amount_cents) filter (where s.status = 'pending'),0) as pending_cents
  from public.payment_submissions s
  left join public.confirmed_payments c on c.submission_id = s.id
  where s.registration_id = r.id
) totals;
revoke all on public.registration_balances from public, anon, authenticated;
grant select on public.registration_balances to authenticated;

insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('payment-receipts','payment-receipts',false,5242880,array['image/jpeg','image/png','application/pdf']);

create policy upload_own_draft_receipt on storage.objects for insert to authenticated
  with check (bucket_id = 'payment-receipts' and exists (
    select 1 from public.payment_submissions s where s.receipt_path = name
      and s.submitted_by = (select auth.uid()) and s.status = 'draft'
  ));
create policy read_visible_payment_receipts on storage.objects for select to authenticated
  using (bucket_id = 'payment-receipts' and exists (
    select 1 from public.payment_submissions s where s.receipt_path = name
  ));

create function public.prepare_payment(
  p_id uuid, p_registration_id uuid, p_amount_cents integer, p_paid_on date,
  p_method text, p_note text, p_receipt_extension text
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  row_data public.payment_submissions%rowtype;
  cleaned_note text := nullif(trim(p_note),'');
  initial_status text := case when p_receipt_extension is null then 'pending' else 'draft' end;
begin
  if not app_private.active_user() or not exists (
    select 1 from public.registrations where id = p_registration_id and participant_id = actor
  ) then
    raise exception 'Payment submission not allowed' using errcode = '42501';
  end if;
  if p_id is null or p_amount_cents is null or p_amount_cents <= 0
     or p_paid_on is null or p_paid_on > (now() at time zone 'America/Sao_Paulo')::date
     or p_method is null or p_method not in ('pix','cash','transfer','other')
     or length(cleaned_note) > 500
     or (p_receipt_extension is not null and p_receipt_extension not in ('pdf','png','jpg')) then
    raise exception 'Invalid payment details' using errcode = '22023';
  end if;

  insert into public.payment_submissions (id,registration_id,submitted_by,amount_cents,paid_on,method,note,status,receipt_extension)
  values (p_id,p_registration_id,actor,p_amount_cents,p_paid_on,p_method,cleaned_note,initial_status,p_receipt_extension)
  on conflict (id) do nothing returning * into row_data;
  if found then
    if initial_status = 'pending' then
      insert into app_private.payment_audit (submission_id,actor_id,action) values (p_id,actor,'submitted');
    end if;
    return initial_status;
  end if;

  select * into row_data from public.payment_submissions where id = p_id;
  if row_data.submitted_by is distinct from actor or row_data.registration_id is distinct from p_registration_id
     or row_data.amount_cents is distinct from p_amount_cents or row_data.paid_on is distinct from p_paid_on
     or row_data.method is distinct from p_method or row_data.note is distinct from cleaned_note
     or row_data.receipt_extension is distinct from p_receipt_extension then
    raise exception 'Payment submission not available' using errcode = '42501';
  end if;
  return row_data.status;
end;
$$;

create function public.finish_payment(p_id uuid) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  item public.payment_submissions%rowtype;
begin
  select * into item from public.payment_submissions where id = p_id for update;
  if not found or item.submitted_by is distinct from auth.uid() or not app_private.active_user()
     or not exists (select 1 from public.registrations r where r.id = item.registration_id and r.participant_id = auth.uid()) then
    raise exception 'Payment submission not allowed' using errcode = '42501';
  end if;
  if item.status <> 'draft' then return; end if;
  if not exists (select 1 from storage.objects o where o.bucket_id = 'payment-receipts' and o.name = item.receipt_path) then
    raise exception 'Receipt not uploaded' using errcode = '22023';
  end if;
  update public.payment_submissions set status = 'pending' where id = p_id;
  insert into app_private.payment_audit (submission_id,actor_id,action) values (p_id,auth.uid(),'submitted');
end;
$$;

create function public.review_payment(p_id uuid,p_decision text,p_reason text) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  item public.payment_submissions%rowtype;
  reason text := nullif(trim(p_reason),'');
begin
  if p_decision is null or p_decision not in ('confirmed','rejected')
     or (p_decision = 'rejected' and (reason is null or length(reason) > 500)) then
    raise exception 'Invalid payment decision' using errcode = '22023';
  end if;
  select * into item from public.payment_submissions where id = p_id for update;
  if not found or item.submitted_by = auth.uid() or not exists (
    select 1 from public.registrations r where r.id = item.registration_id and app_private.leads(r.group_id)
  ) then
    raise exception 'Payment review not allowed' using errcode = '42501';
  end if;

  if item.status = p_decision then return; end if;
  if item.status <> 'pending' then
    raise exception 'Payment is not pending' using errcode = '22023';
  end if;

  if p_decision = 'confirmed' then
    insert into public.confirmed_payments (submission_id,amount_cents,confirmed_by)
    values (p_id,item.amount_cents,auth.uid());
  end if;
  update public.payment_submissions
    set status = p_decision, reviewed_at = now(), reviewed_by = auth.uid(),
        rejection_reason = case when p_decision = 'rejected' then reason end
    where id = p_id;
  insert into app_private.payment_audit (submission_id,actor_id,action) values (p_id,auth.uid(),p_decision);
end;
$$;

revoke all on function public.prepare_payment(uuid,uuid,integer,date,text,text,text),
  public.finish_payment(uuid), public.review_payment(uuid,text,text) from public, anon, authenticated;
grant execute on function public.prepare_payment(uuid,uuid,integer,date,text,text,text),
  public.finish_payment(uuid), public.review_payment(uuid,text,text) to authenticated;

commit;
