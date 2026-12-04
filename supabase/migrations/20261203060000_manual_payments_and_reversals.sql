begin;

alter table public.payment_submissions
  drop constraint payment_submissions_status_check,
  add constraint payment_submissions_status_check
    check (status in ('draft','pending','confirmed','rejected','reversed')),
  add column origin text not null default 'participant' check (origin in ('participant','manual')),
  add column reversed_by uuid references public.profiles(id),
  add column reversed_at timestamptz,
  add column reversal_reason text check (length(trim(reversal_reason)) between 1 and 500),
  add constraint payment_submissions_manual_source_check
    check (origin = 'participant' or (receipt_extension is null and status in ('confirmed','reversed'))),
  add constraint payment_submissions_reversal_details_check
    check ((status = 'reversed' and reversed_by is not null and reversed_at is not null and reversal_reason is not null)
      or (status <> 'reversed' and reversed_by is null and reversed_at is null and reversal_reason is null));

alter table app_private.payment_audit
  drop constraint payment_audit_action_check,
  add constraint payment_audit_action_check
    check (action in ('submitted','confirmed','rejected','manual_confirmed','reversed'));

create function public.record_manual_payment(
  p_id uuid, p_registration_id uuid, p_amount_cents integer, p_paid_on date,
  p_method text, p_note text, p_acknowledged boolean
) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.payment_submissions%rowtype;
  cleaned_note text := nullif(trim(p_note),'');
begin
  if not exists (
    select 1 from public.registrations r where r.id = p_registration_id
      and r.participant_id <> actor and app_private.leads(r.group_id)
  ) then
    raise exception 'Manual payment not allowed' using errcode = '42501';
  end if;
  if p_acknowledged is distinct from true or p_id is null or p_amount_cents is null or p_amount_cents <= 0
     or p_paid_on is null or p_paid_on > (now() at time zone 'America/Sao_Paulo')::date
     or p_method is null or p_method not in ('pix','cash','transfer','other')
     or length(cleaned_note) > 500 then
    raise exception 'Invalid manual payment details' using errcode = '22023';
  end if;

  insert into public.payment_submissions (
    id,registration_id,submitted_by,amount_cents,paid_on,method,note,status,origin,reviewed_by,reviewed_at
  ) values (
    p_id,p_registration_id,actor,p_amount_cents,p_paid_on,p_method,cleaned_note,'confirmed','manual',actor,now()
  ) on conflict (id) do nothing returning * into item;
  if found then
    insert into public.confirmed_payments (submission_id,amount_cents,confirmed_by)
    values (p_id,p_amount_cents,actor);
    insert into app_private.payment_audit (submission_id,actor_id,action)
    values (p_id,actor,'manual_confirmed');
    return;
  end if;

  select * into item from public.payment_submissions where id = p_id;
  if item.origin is distinct from 'manual' or item.submitted_by is distinct from actor
     or item.registration_id is distinct from p_registration_id or item.amount_cents is distinct from p_amount_cents
     or item.paid_on is distinct from p_paid_on or item.method is distinct from p_method
     or item.note is distinct from cleaned_note then
    raise exception 'Manual payment not available' using errcode = '42501';
  end if;
end;
$$;

create function public.reverse_payment(p_id uuid,p_reason text,p_acknowledged boolean) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.payment_submissions%rowtype;
  reason text := nullif(trim(p_reason),'');
begin
  if p_acknowledged is distinct from true or reason is null or length(reason) > 500 then
    raise exception 'Invalid reversal details' using errcode = '22023';
  end if;

  select * into item from public.payment_submissions where id = p_id for update;
  if not found or not exists (
    select 1 from public.registrations r where r.id = item.registration_id
      and r.participant_id <> actor and app_private.leads(r.group_id)
  ) then
    raise exception 'Payment reversal not allowed' using errcode = '42501';
  end if;
  if item.status = 'reversed' then return; end if;
  if item.status <> 'confirmed' then
    raise exception 'Only a confirmed payment can be reversed' using errcode = '22023';
  end if;

  update public.payment_submissions
  set status = 'reversed',reversed_at = now(),reversed_by = actor,reversal_reason = reason
  where id = p_id;
  insert into app_private.payment_audit (submission_id,actor_id,action)
  values (p_id,actor,'reversed');
end;
$$;

revoke all on function public.record_manual_payment(uuid,uuid,integer,date,text,text,boolean),
  public.reverse_payment(uuid,text,boolean) from public, anon, authenticated;
grant execute on function public.record_manual_payment(uuid,uuid,integer,date,text,text,boolean),
  public.reverse_payment(uuid,text,boolean) to authenticated;

create or replace view public.registration_balances with (security_invoker = true) as
select r.id as registration_id, r.price_cents,
  totals.confirmed_cents, totals.pending_cents,
  greatest(r.price_cents - totals.confirmed_cents, 0) as balance_cents,
  greatest(totals.confirmed_cents - r.price_cents, 0) as excess_cents
from public.registrations r
cross join lateral (
  select coalesce(sum(c.amount_cents),0) as confirmed_cents,
    coalesce(sum(s.amount_cents) filter (where s.status = 'pending'),0) as pending_cents
  from public.payment_submissions s
  left join public.confirmed_payments c on c.submission_id = s.id and s.status = 'confirmed'
  where s.registration_id = r.id
) totals;

create or replace view public.confirmed_payment_report_rows with (security_invoker = true) as
select c.submission_id, f.organization_id, f.organization_name, f.event_id, f.event_name,
  f.group_id, f.group_name, f.participant_name, c.amount_cents, p.paid_on, p.method, c.confirmed_at
from public.confirmed_payments c
join public.payment_submissions p on p.id = c.submission_id
join public.financial_report_rows f on f.registration_id = p.registration_id
where p.status = 'confirmed';

commit;
