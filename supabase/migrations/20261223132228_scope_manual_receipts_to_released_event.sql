begin;
set local lock_timeout='5s';
set local statement_timeout='60s';

alter table app_private.event_operation_releases
  add column manual_receipts boolean not null default false,
  add constraint manual_receipts_requires_calendar check (not manual_receipts or calendar_published);

-- Tracks the authenticated caller and an active RPC on this database connection.
create table app_private.manual_receipt_context (
  transaction_id bigint not null,
  backend_pid integer not null,
  actor_id uuid not null,
  review boolean not null,
  primary key (transaction_id,backend_pid,actor_id)
);
alter table app_private.manual_receipt_context enable row level security;
revoke all on app_private.manual_receipt_context from public,anon,authenticated;

create function app_private.operates_manual_receipts_as(p_group uuid,p_actor uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from public.event_groups g
    join public.events e on e.id=g.event_id
    join app_private.event_operation_releases r on r.event_id=e.id
    join auth.users u on u.id=p_actor and u.email_confirmed_at is not null
    join public.profiles p on p.id=u.id and p.active
    where g.id=p_group and e.participant_portal_key='alta-frequencia-2027'
      and e.status<>'closed' and r.manual_receipts and r.calendar_published
      and (exists (select 1 from public.organization_admins a
          where a.organization_id=e.organization_id and a.user_id=p_actor)
        or (exists (select 1 from public.group_leaders m where m.group_id=g.id and m.user_id=p_actor)
          and exists (select 1 from public.congregation_leaders l join public.churches c on c.id=l.church_id and c.active
            where l.organization_id=e.organization_id and l.church_id=g.church_id and l.user_id=p_actor and l.active)))
  );
$$;

create function app_private.operates_manual_receipts(p_group uuid) returns boolean
language sql stable set search_path='' as $$
  select app_private.operates_manual_receipts_as(p_group,auth.uid());
$$;

create function app_private.open_manual_receipt_context(p_group uuid,p_review boolean) returns void
language plpgsql set search_path='' as $$
begin
  perform 1 from public.events e
  join public.event_groups g on g.event_id=e.id
  join app_private.event_operation_releases r on r.event_id=e.id
  where g.id=p_group and r.manual_receipts and e.status<>'closed' for share of e,g,r;
  if not found or not app_private.operates_manual_receipts(p_group)
    or (p_review and not app_private.administers_financial_group(p_group)) then
    raise exception using errcode='42501',message='Manual receipt operation unavailable';
  end if;
  insert into app_private.manual_receipt_context
  values(pg_catalog.txid_current(),pg_catalog.pg_backend_pid(),auth.uid(),p_review);
end;
$$;

create function app_private.close_manual_receipt_context() returns void
language sql set search_path='' as $$
  delete from app_private.manual_receipt_context
  where transaction_id=pg_catalog.txid_current() and backend_pid=pg_catalog.pg_backend_pid()
    and actor_id=auth.uid();
$$;

create function public.read_manual_receipt_release(p_group uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select app_private.operates_manual_receipts(p_group);
$$;
revoke all on function public.read_manual_receipt_release(uuid) from public,anon,authenticated;
grant execute on function public.read_manual_receipt_release(uuid) to authenticated;
revoke all on function app_private.operates_manual_receipts_as(uuid,uuid),app_private.operates_manual_receipts(uuid),
  app_private.open_manual_receipt_context(uuid,boolean),app_private.close_manual_receipt_context()
  from public,anon,authenticated;

create or replace function eed_release_pause.reject_app_write() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  in_review boolean;
begin
  if ((tg_op='INSERT' and tg_relid in ('public.registrations'::regclass,'app_private.financial_lot_audit'::regclass))
    or (tg_op in ('INSERT','UPDATE') and tg_relid in (
      'app_private.event_participant_details'::regclass,'app_private.financial_lots'::regclass)))
    and app_private.consume_event_write(tg_relid,tg_op) then
    return null;
  end if;

  select review into in_review from app_private.manual_receipt_context
  where transaction_id=pg_catalog.txid_current() and backend_pid=pg_catalog.pg_backend_pid() and actor_id=auth.uid();
  if found and (
    (not in_review and (
      (tg_relid='app_private.financial_operations'::regclass and tg_op in ('INSERT','UPDATE'))
      or (tg_relid='app_private.financial_allocations'::regclass and tg_op in ('INSERT','DELETE'))
      or (tg_relid='app_private.financial_operation_history'::regclass and tg_op='INSERT')
    )) or (in_review and (
      (tg_relid in ('public.payment_submissions'::regclass,'app_private.financial_price_guarantees'::regclass)
        and tg_op in ('INSERT','UPDATE'))
      or (tg_relid='app_private.financial_operations'::regclass and tg_op='UPDATE')
      or (tg_relid in ('public.confirmed_payments'::regclass,'app_private.payment_audit'::regclass,
        'app_private.financial_operation_history'::regclass,'app_private.financial_payment_evidence'::regclass,
        'app_private.financial_guarantee_history'::regclass) and tg_op='INSERT')
    ))
  ) then return null; end if;

  raise exception using errcode='PT503', message='EED_WRITES_PAUSED';
end;
$$;

-- Keep the existing SELECT rule for both released and historical receipts.
create or replace function app_private.accesses_financial_receipt(p_path text,p_upload boolean)
returns boolean language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from app_private.financial_operations o where o.receipt_path=p_path and (
      case when p_upload then o.status='draft' and o.submitted_by=auth.uid() and o.kind='payment'
        and o.method in ('pix','card') and app_private.operates_manual_receipts(o.group_id)
      else app_private.reads_financial_operation(o.id) end)
  );
$$;

create or replace function eed_release_pause.reject_receipt_write() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='INSERT' and new.bucket_id='financial-receipts' then
    if app_private.accesses_financial_receipt(new.name,true) then return new; end if;

    -- Storage first checks the caller's INSERT policy. It then persists the
    -- file metadata as service_role, retaining the uploader in owner_id.
    if current_setting('role',true)='service_role' and auth.uid() is null and new.version is not null then
      perform 1 from app_private.financial_operations o
      join public.event_groups g on g.id=o.group_id
      join app_private.event_operation_releases r on r.event_id=g.event_id
      join public.events e on e.id=g.event_id
      where o.receipt_path=new.name and o.submitted_by::text=new.owner_id
        and o.status='draft' and o.kind='payment' and o.method in ('pix','card')
        and app_private.operates_manual_receipts_as(o.group_id,o.submitted_by)
      for share of o,r,e;
      if found then return new; end if;
    end if;
  end if;
  if (tg_op<>'INSERT' and old.bucket_id in ('payment-receipts','financial-receipts'))
    or (tg_op<>'DELETE' and new.bucket_id in ('payment-receipts','financial-receipts')) then
    raise exception using errcode='PT503', message='EED_WRITES_PAUSED';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;

-- Move the reviewed implementation under the same owner into the private schema.
alter function public.create_financial_operation(uuid,uuid,text,text,integer,text,timestamp,text,text,text,jsonb)
  set schema app_private;
alter function public.update_financial_distribution(uuid,jsonb) set schema app_private;
alter function public.submit_financial_operation(uuid) set schema app_private;
alter function public.review_financial_operation(uuid,text,timestamp,text) set schema app_private;
revoke all on function app_private.create_financial_operation(uuid,uuid,text,text,integer,text,timestamp,text,text,text,jsonb),
  app_private.update_financial_distribution(uuid,jsonb),app_private.submit_financial_operation(uuid),
  app_private.review_financial_operation(uuid,text,timestamp,text) from public,anon,authenticated;

-- Keep the original validation and permit administrators to record for their own groups.
do $admin_receipts$
declare
  target regprocedure;
  source text;
  amended text;
begin
  foreach target in array array[
    'app_private.create_financial_operation(uuid,uuid,text,text,integer,text,timestamp,text,text,text,jsonb)'::regprocedure,
    'app_private.update_financial_distribution(uuid,jsonb)'::regprocedure,
    'app_private.submit_financial_operation(uuid)'::regprocedure
  ] loop
    source:=pg_get_functiondef(target);
    amended:=replace(replace(source,
      'not app_private.leads(p_group)','not (app_private.leads(p_group) or app_private.administers_financial_group(p_group))'),
      'not app_private.leads(item.group_id)','not (app_private.leads(item.group_id) or app_private.administers_financial_group(item.group_id))');
    amended:=replace(amended,
      'not app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id)',
      'not (app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id) or app_private.administers_financial_group(r.group_id))');
    if amended=source then raise exception 'Contrato inesperado no RPC financeiro'; end if;
    execute amended;
  end loop;
end;
$admin_receipts$;

create function public.create_financial_operation(p_id uuid,p_group uuid,p_kind text,p_destination text,
  p_amount integer,p_method text,p_reported timestamp,p_receiver text,p_note text,p_extension text,p_allocations jsonb)
returns text language plpgsql security definer set search_path='' as $$
declare receipt text;
begin
  if p_kind is distinct from 'payment' or p_method is null or p_method not in ('pix','card') then
    raise exception using errcode='22023',message='External Pix or card receipt required';
  end if;
  perform app_private.open_manual_receipt_context(p_group,false);
  receipt:=app_private.create_financial_operation(p_id,p_group,p_kind,p_destination,p_amount,p_method,
    p_reported,p_receiver,p_note,p_extension,p_allocations);
  perform app_private.close_manual_receipt_context();
  return receipt;
end;
$$;

create function app_private.manual_payment_group(p_id uuid) returns uuid
language sql stable set search_path='' as $$
  select o.group_id from app_private.financial_operations o where o.id=p_id
    and o.kind='payment' and o.method in ('pix','card');
$$;
revoke all on function app_private.manual_payment_group(uuid) from public,anon,authenticated;

create function public.update_financial_distribution(p_id uuid,p_allocations jsonb) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform app_private.open_manual_receipt_context(app_private.manual_payment_group(p_id),false);
  perform app_private.update_financial_distribution(p_id,p_allocations);
  perform app_private.close_manual_receipt_context();
end;
$$;
create function public.submit_financial_operation(p_id uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform app_private.open_manual_receipt_context(app_private.manual_payment_group(p_id),false);
  perform app_private.submit_financial_operation(p_id);
  perform app_private.close_manual_receipt_context();
end;
$$;
create function public.review_financial_operation(p_id uuid,p_decision text,p_effective timestamp,p_reason text) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform app_private.open_manual_receipt_context(app_private.manual_payment_group(p_id),true);
  perform app_private.review_financial_operation(p_id,p_decision,p_effective,p_reason);
  perform app_private.close_manual_receipt_context();
end;
$$;
revoke all on function public.create_financial_operation(uuid,uuid,text,text,integer,text,timestamp,text,text,text,jsonb),
  public.update_financial_distribution(uuid,jsonb),public.submit_financial_operation(uuid),
  public.review_financial_operation(uuid,text,timestamp,text) from public,anon,authenticated;
grant execute on function public.create_financial_operation(uuid,uuid,text,text,integer,text,timestamp,text,text,text,jsonb),
  public.update_financial_distribution(uuid,jsonb),public.submit_financial_operation(uuid),
  public.review_financial_operation(uuid,text,timestamp,text) to authenticated;

-- Official registrations made by an administrator are shared with approved
-- leaders of their group. Individual leader assignments keep their old scope.
do $registration$
declare
  source text;
  amended text;
begin
  if exists (select 1 from public.registrations r join public.events e on e.id=r.event_id
    where e.participant_portal_key='alta-frequencia-2027'
      and r.assigned_directory_leader_id is null and r.assigned_leader_id is null) then
    raise exception 'Inscrições oficiais sem vínculo precisam ser conferidas antes da liberação';
  end if;
  source:=pg_get_functiondef('public.register_managed_participant(uuid,uuid,text,integer,text,text,text,text)'::regprocedure);
  amended:=replace(source,'directory_leader uuid;', 'directory_leader uuid; group_admin boolean;');
  amended:=replace(amended,'if not found or not app_private.leads(p_group_id) then',
    'if not found then raise exception ''Group authorization required'' using errcode=''42501''; end if;
  group_admin := group_event.participant_portal_key=''alta-frequencia-2027'' and app_private.administers(group_event.organization_id);
  if not coalesce(group_admin,false) and not app_private.leads(p_group_id) then');
  amended:=replace(amended,'if directory_leader is null and (',
    'if coalesce(group_admin,false) then directory_leader:=null; end if;
  if not coalesce(group_admin,false) and directory_leader is null and (');
  amended:=replace(amended,'case when directory_leader is null then actor end',
    'case when directory_leader is null and not coalesce(group_admin,false) then actor end');
  if position('group_admin boolean' in amended)=0 or position('group_admin :=' in amended)=0
    or position('directory_leader:=null' in amended)=0
    or position('case when directory_leader is null then actor end' in amended)>0 then
    raise exception 'Contrato inesperado no cadastro interno';
  end if;
  execute amended;
end;
$registration$;

create or replace function app_private.leads_registration(target_group uuid, assigned_leader uuid, directory_leader uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select app_private.leads(target_group) and case
    when directory_leader is not null then exists (
      select 1 from public.congregation_leaders l join public.event_groups g on g.church_id=l.church_id
      where l.id=directory_leader and l.active and l.user_id=auth.uid() and g.id=target_group
    )
    when assigned_leader is not null then assigned_leader=auth.uid()
    else exists (select 1 from public.event_groups g join public.events e on e.id=g.event_id
        where g.id=target_group and e.participant_portal_key='alta-frequencia-2027')
      or not exists (select 1 from public.event_groups g join app_private.event_leader_roster r on r.event_id=g.event_id
        where g.id=target_group)
    end;
$$;

notify pgrst,'reload schema';
commit;
