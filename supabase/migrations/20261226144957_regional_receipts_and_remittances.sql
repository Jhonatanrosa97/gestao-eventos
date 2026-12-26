begin;
set local lock_timeout='5s';

-- Keep the existing ledger, custody lock, projected-price checks and audit writes.
do $migration$
declare
  target regprocedure;
  original text;
  revised text;
begin
  target:='app_private.review_financial_operation(uuid,text,timestamp,text)'::regprocedure;
  original:=pg_get_functiondef(target);
  revised:=replace(original,
    'not app_private.administers_financial_group(item.group_id) or item.submitted_by=auth.uid()',
    $rule$not (
      (p_decision='confirmed' and item.kind='payment' and item.destination='congregation'
        and app_private.operates_manual_receipts(item.group_id))
      or (app_private.administers_financial_group(item.group_id) and item.submitted_by<>auth.uid())
    )$rule$);
  if revised=original then raise exception 'Contrato de revisão divergente'; end if;
  execute revised;

  foreach target in array array[
    'app_private.manual_payment_group(uuid)'::regprocedure,
    'app_private.accesses_financial_receipt(text,boolean)'::regprocedure,
    'eed_release_pause.reject_receipt_write()'::regprocedure
  ] loop
    original:=pg_get_functiondef(target);
    revised:=replace(original,$old$o.kind='payment' and o.method in ('pix','card','cash')$old$,
      $new$((o.kind='payment' and o.method in ('pix','card','cash')) or (o.kind='remittance' and o.method='pix' and o.destination='organization'))$new$);
    -- One Storage policy formats the method check on the next line.
    revised:=replace(revised,$old$o.kind='payment'
        and o.method in ('pix','card','cash')$old$,
      $new$((o.kind='payment' and o.method in ('pix','card','cash')) or (o.kind='remittance' and o.method='pix' and o.destination='organization'))$new$);
    if revised=original then raise exception 'Contrato de escopo ou Storage divergente: %',target; end if;
    execute revised;
  end loop;

  target:='app_private.minimum_entry_candidate(uuid,timestamptz,integer)'::regprocedure;
  original:=pg_get_functiondef(target);
  revised:=replace(original,$old$p.method in ('pix','card')$old$,$new$p.method in ('pix','card','cash')$new$);
  if revised=original then raise exception 'Contrato da entrada mínima divergente'; end if;
  execute revised;
end;
$migration$;

-- Promote the existing transaction context to review only for a verified
-- congregation confirmation. All other reviews use the administrative gate.
create or replace function public.review_financial_operation(
  p_id uuid,p_decision text,p_effective timestamp,p_reason text
) returns void language plpgsql security definer set search_path='' as $$
declare
  target_group uuid:=app_private.manual_payment_group(p_id);
begin
  if p_decision='confirmed' and exists (
    select from app_private.financial_operations
    where id=p_id and kind='payment' and destination='congregation'
  ) then
    perform app_private.open_manual_receipt_context(target_group,false);
    update app_private.manual_receipt_context set review=true
    where transaction_id=pg_catalog.txid_current() and backend_pid=pg_catalog.pg_backend_pid()
      and actor_id=auth.uid();
  else
    perform app_private.open_manual_receipt_context(target_group,true);
  end if;
  perform app_private.review_financial_operation(p_id,p_decision,p_effective,p_reason);
  perform app_private.close_manual_receipt_context();
end;
$$;

-- The same transaction identity may never credit custody twice.
create unique index financial_remittance_bank_reference_unique
on app_private.financial_operations (lower(note))
where kind='remittance' and note like 'Referência bancária: %';

create function public.create_congregation_remittance(
  p_id uuid,p_group uuid,p_amount integer,p_reported timestamp,p_reference text,p_extension text
) returns text language plpgsql security definer set search_path='' as $$
declare
  reference text:=upper(regexp_replace(btrim(coalesce(p_reference,'')),'[[:space:]-]+','','g'));
  path text;
begin
  if reference !~ '^[A-Z0-9]{8,100}$' or p_extension is null
    or p_extension not in ('png','jpg','pdf') or p_amount is null or p_amount<=0 then
    raise exception using errcode='22023',message='Bank reference, amount and receipt required';
  end if;
  perform app_private.open_manual_receipt_context(p_group,false);
  perform pg_advisory_xact_lock(hashtextextended('financial_custody:'||p_group::text,0));
  if not exists(select from app_private.financial_operations where id=p_id)
    and p_amount>app_private.financial_group_custody(p_group) then
    raise exception using errcode='22023',message='Insufficient available custody';
  end if;
  path:=app_private.create_financial_operation(p_id,p_group,'remittance','organization',p_amount,'pix',
    p_reported,null,'Referência bancária: '||reference,p_extension,'[]'::jsonb);
  perform app_private.close_manual_receipt_context();
  return path;
end;
$$;
revoke all on function public.create_congregation_remittance(uuid,uuid,integer,timestamp,text,text) from public,anon,authenticated;
grant execute on function public.create_congregation_remittance(uuid,uuid,integer,timestamp,text,text) to authenticated;

create table app_private.regional_administrator_audit (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id),
  actor_id uuid not null references public.profiles(id),
  administrator_id uuid not null references public.profiles(id),
  granted_at timestamptz not null default now(),
  reason text not null check (length(btrim(reason)) between 1 and 500)
);
alter table app_private.regional_administrator_audit enable row level security;
revoke all on app_private.regional_administrator_audit from public,anon,authenticated;

-- Operator-only grant. Run separately after verifying both account IDs.
create function app_private.grant_regional_administrator(p_org uuid,p_actor uuid,p_target uuid,p_reason text)
returns void language plpgsql set search_path='' as $$
begin
  if p_actor=p_target
    or not exists(select from public.organization_admins a join public.profiles p on p.id=a.user_id and p.active
      join auth.users u on u.id=p.id and u.email_confirmed_at is not null where a.organization_id=p_org and a.user_id=p_actor)
    or not exists(select from public.congregation_leaders l join public.profiles p on p.id=l.user_id and p.active
      join auth.users u on u.id=p.id and u.email_confirmed_at is not null
      where l.organization_id=p_org and l.user_id=p_target and l.active) then
    raise exception using errcode='42501',message='Verified existing administrator and leader required';
  end if;
  insert into public.organization_admins(organization_id,user_id) values(p_org,p_target)
    on conflict do nothing;
  if found then
    insert into app_private.regional_administrator_audit(organization_id,actor_id,administrator_id,reason)
    values(p_org,p_actor,p_target,btrim(p_reason));
  end if;
end;
$$;
revoke all on function app_private.grant_regional_administrator(uuid,uuid,uuid,text) from public,anon,authenticated,service_role;

notify pgrst,'reload schema';
commit;
