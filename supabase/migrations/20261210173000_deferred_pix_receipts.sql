begin;

alter table public.payment_submissions drop constraint payment_submissions_status_check,
  add constraint payment_submissions_status_check
    check (status in ('draft','awaiting_receipt','pending','confirmed','rejected','reversed')),
  add constraint payment_awaiting_pix_receipt_check
    check (status <> 'awaiting_receipt' or (origin='participant' and method='pix'));

alter table app_private.payment_audit drop constraint payment_audit_action_check,
  add constraint payment_audit_action_check
    check (action in ('submitted','confirmed','rejected','manual_confirmed','reversed','awaiting_receipt','receipt_attached'));

alter policy upload_own_draft_receipt on storage.objects
  with check (bucket_id='payment-receipts' and exists (
    select 1 from public.payment_submissions s where s.receipt_path = name
      and s.submitted_by=(select auth.uid()) and s.status in ('draft','awaiting_receipt')
  ));
alter policy read_visible_payment_receipts on storage.objects
  using (bucket_id='payment-receipts' and exists (
    select 1 from public.payment_submissions s where s.receipt_path=name
      and (s.status <> 'awaiting_receipt' or s.submitted_by=(select auth.uid()))
  ));

create or replace function public.prepare_payment(
  p_id uuid, p_registration_id uuid, p_amount_cents integer, p_paid_on date,
  p_method text, p_note text, p_receipt_extension text
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  row_data public.payment_submissions%rowtype;
  cleaned_note text := nullif(trim(p_note),'');
  initial_status text := case when p_method='pix' then 'awaiting_receipt'
    when p_receipt_extension is null then 'pending' else 'draft' end;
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
    if initial_status <> 'draft' then
      insert into app_private.payment_audit (submission_id,actor_id,action)
        values (p_id,actor,case when initial_status='awaiting_receipt' then 'awaiting_receipt' else 'submitted' end);
    end if;
    return initial_status;
  end if;

  select * into row_data from public.payment_submissions where id = p_id;
  if row_data.submitted_by is distinct from actor or row_data.registration_id is distinct from p_registration_id
     or row_data.amount_cents is distinct from p_amount_cents or row_data.paid_on is distinct from p_paid_on
     or row_data.method is distinct from p_method or row_data.note is distinct from cleaned_note
     or (row_data.receipt_extension is distinct from p_receipt_extension
       and not (p_method='pix' and p_receipt_extension is null)) then
    raise exception 'Payment submission not available' using errcode = '42501';
  end if;
  return row_data.status;
end;
$$;

create or replace function public.finish_payment(p_id uuid) returns void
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
  if item.status not in ('draft','awaiting_receipt') then return; end if;
  if not exists (select 1 from storage.objects o where o.bucket_id = 'payment-receipts' and o.name = item.receipt_path) then
    raise exception 'Receipt not uploaded' using errcode = '22023';
  end if;
  update public.payment_submissions set status = 'pending' where id = p_id;
  insert into app_private.payment_audit (submission_id,actor_id,action)
    values (p_id,auth.uid(),case when item.status='awaiting_receipt' then 'receipt_attached' else 'submitted' end);
end;
$$;

create function public.prepare_pix_receipt(p_id uuid,p_extension text)
returns text language plpgsql security definer set search_path=''
as $$
declare item public.payment_submissions%rowtype;
begin
  select * into item from public.payment_submissions where id=p_id for update;
  if not found or item.method<>'pix' or item.origin<>'participant' or item.submitted_by is distinct from auth.uid()
    or not app_private.active_user() or not exists(select 1 from public.registrations r
      where r.id=item.registration_id and r.participant_id=auth.uid()) then
    raise exception 'Payment submission not allowed' using errcode='42501';
  end if;
  if p_extension is null or p_extension not in ('png','jpg','pdf') then
    raise exception 'Invalid receipt type' using errcode='22023';
  end if;
  if item.status='pending' and item.receipt_path is not null and item.receipt_extension=p_extension then
    return item.receipt_path;
  end if;
  if item.status<>'awaiting_receipt' and not (item.status='pending' and item.receipt_extension is null) then
    raise exception 'Payment is not awaiting proof' using errcode='22023';
  end if;
  if item.receipt_extension is not null and item.receipt_extension<>p_extension then
    raise exception 'Retry the reserved receipt format' using errcode='22023';
  end if;
  if item.status='pending' then
    insert into app_private.payment_audit(submission_id,actor_id,action) values(p_id,auth.uid(),'awaiting_receipt');
  end if;
  update public.payment_submissions set status='awaiting_receipt',receipt_extension=p_extension
    where id=p_id returning * into item;
  return item.receipt_path;
end;
$$;
revoke all on function public.prepare_pix_receipt(uuid,text) from public,anon,authenticated;
grant execute on function public.prepare_pix_receipt(uuid,text) to authenticated;
notify pgrst,'reload schema';
commit;
