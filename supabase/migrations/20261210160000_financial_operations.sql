begin;

create table app_private.financial_operations (
  id uuid primary key,
  group_id uuid not null references public.event_groups(id),
  submitted_by uuid not null references public.profiles(id),
  kind text not null check (kind in ('payment','remittance')),
  destination text not null check (destination in ('congregation','organization')),
  amount_cents integer not null check (amount_cents > 0),
  method text not null check (method in ('pix','cash','transfer','other')),
  reported_at timestamptz not null,
  effective_at timestamptz,
  receiver text check (length(receiver) between 2 and 120),
  note text check (length(note) <= 500),
  receipt_extension text check (receipt_extension in ('png','jpg','pdf')),
  receipt_path text generated always as (id::text || '.' || receipt_extension) stored,
  status text not null default 'draft' check (status in ('draft','pending','confirmed','rejected','reversed')),
  created_at timestamptz not null default now(),
  check (method <> 'cash' or receiver is not null),
  check (kind <> 'remittance' or destination='organization')
);
create index financial_operations_group_idx on app_private.financial_operations(group_id,created_at desc);

create table app_private.financial_allocations (
  operation_id uuid not null references app_private.financial_operations(id),
  registration_id uuid not null references public.registrations(id),
  amount_cents integer not null check (amount_cents > 0),
  submission_id uuid not null default gen_random_uuid() unique,
  primary key (operation_id,registration_id)
);
create index financial_allocations_registration_idx on app_private.financial_allocations(registration_id);

create table app_private.financial_operation_history (
  id bigint generated always as identity primary key,
  operation_id uuid not null references app_private.financial_operations(id),
  actor_id uuid not null references public.profiles(id),
  action text not null check (action in ('submitted','confirmed','rejected','reversed')),
  reason text check (length(reason) <= 500),
  recorded_at timestamptz not null default now()
);
create index financial_operation_history_operation_idx on app_private.financial_operation_history(operation_id,id);

alter table app_private.financial_operations enable row level security;
alter table app_private.financial_allocations enable row level security;
alter table app_private.financial_operation_history enable row level security;
revoke all on app_private.financial_operations,app_private.financial_allocations,app_private.financial_operation_history
  from public,anon,authenticated;

create function app_private.administers_financial_group(p_group uuid)
returns boolean language sql stable security definer set search_path=''
as $$
  select exists(select 1 from public.event_groups g join public.events e on e.id=g.event_id
    where g.id=p_group and app_private.administers(e.organization_id));
$$;

create function app_private.reads_financial_operation(p_id uuid)
returns boolean language sql stable security definer set search_path=''
as $$
  select exists(select 1 from app_private.financial_operations o where o.id=p_id and (
    app_private.administers_financial_group(o.group_id) or
    (app_private.leads(o.group_id) and (o.submitted_by=auth.uid() or o.kind='remittance' or
      (o.status <> 'draft' and not exists (
        select 1 from app_private.financial_allocations a join public.registrations r on r.id=a.registration_id
        where a.operation_id=o.id and not app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id)
      ))))
  ));
$$;

create function app_private.accesses_financial_receipt(p_path text,p_upload boolean)
returns boolean language sql stable security definer set search_path=''
as $$
  select exists(select 1 from app_private.financial_operations o
    where o.receipt_path=p_path and (case when p_upload then
      o.status='draft' and o.submitted_by=auth.uid() and app_private.leads(o.group_id)
    else app_private.reads_financial_operation(o.id) end));
$$;
revoke all on function app_private.administers_financial_group(uuid),
  app_private.reads_financial_operation(uuid),app_private.accesses_financial_receipt(text,boolean)
  from public,anon,authenticated;
grant execute on function app_private.accesses_financial_receipt(text,boolean) to authenticated;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('financial-receipts','financial-receipts',false,5242880,array['image/jpeg','image/png','application/pdf']);
create policy upload_financial_receipt on storage.objects for insert to authenticated
  with check(bucket_id='financial-receipts' and app_private.accesses_financial_receipt(name,true));
create policy read_financial_receipt on storage.objects for select to authenticated
  using(bucket_id='financial-receipts' and app_private.accesses_financial_receipt(name,false));

create function public.create_financial_operation(p_id uuid,p_group uuid,p_kind text,p_destination text,
  p_amount integer,p_method text,p_reported timestamp,p_receiver text,p_note text,p_extension text,
  p_allocations jsonb)
returns text language plpgsql security definer set search_path=''
as $$
declare
  item app_private.financial_operations%rowtype;
  submitted_time timestamptz:=p_reported at time zone 'America/Sao_Paulo';
begin
  if not app_private.leads(p_group) then raise exception 'Group required' using errcode='42501'; end if;
  if submitted_time is null or not isfinite(submitted_time) or submitted_time>now() or
     jsonb_typeof(p_allocations) is distinct from 'array' or jsonb_array_length(p_allocations)>200
     or (p_kind='remittance' and jsonb_array_length(p_allocations)<>0)
     or (p_method='pix' and p_extension is null) then
    raise exception 'Invalid operation details' using errcode='22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('financial_operation:'||p_id::text,0));
  select * into item from app_private.financial_operations where id=p_id;
  if found then
    if item.submitted_by is distinct from auth.uid() or item.group_id is distinct from p_group
      or item.kind is distinct from p_kind or item.destination is distinct from p_destination
      or item.amount_cents is distinct from p_amount or item.method is distinct from p_method
      or item.reported_at is distinct from submitted_time or item.receipt_extension is distinct from p_extension
      or item.receiver is distinct from nullif(trim(p_receiver),'') or item.note is distinct from nullif(trim(p_note),'')
      or exists (
        (select registration_id,amount_cents from app_private.financial_allocations where operation_id=p_id
        except all select registration_id,amount_cents from jsonb_to_recordset(p_allocations) a(registration_id uuid,amount_cents integer))
        union all
        (select registration_id,amount_cents from jsonb_to_recordset(p_allocations) a(registration_id uuid,amount_cents integer)
        except all select registration_id,amount_cents from app_private.financial_allocations where operation_id=p_id)
      ) then raise exception 'Operation ID is already in use' using errcode='23505'; end if;
    return item.receipt_path;
  end if;
  if exists(select 1 from jsonb_to_recordset(p_allocations) a(registration_id uuid,amount_cents integer)
    left join public.registrations r on r.id=a.registration_id
    where r.group_id is distinct from p_group or not app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id))
    then raise exception 'Invalid registration scope' using errcode='42501'; end if;
  insert into app_private.financial_operations(id,group_id,submitted_by,kind,destination,amount_cents,method,
    reported_at,receiver,note,receipt_extension)
  values(p_id,p_group,auth.uid(),p_kind,p_destination,p_amount,p_method,submitted_time,
    nullif(trim(p_receiver),''),nullif(trim(p_note),''),p_extension) returning * into item;
  insert into app_private.financial_allocations(operation_id,registration_id,amount_cents)
    select p_id,registration_id,amount_cents from jsonb_to_recordset(p_allocations) a(registration_id uuid,amount_cents integer);
  return item.receipt_path;
end;
$$;

create function public.update_financial_distribution(p_id uuid,p_allocations jsonb)
returns void language plpgsql security definer set search_path=''
as $$
declare item app_private.financial_operations%rowtype;
begin
  select * into item from app_private.financial_operations where id=p_id for update;
  if not found or item.submitted_by is distinct from auth.uid() or not app_private.leads(item.group_id)
    or item.status<>'draft' or item.kind<>'payment' then raise exception 'Draft unavailable' using errcode='42501'; end if;
  if jsonb_typeof(p_allocations) is distinct from 'array' or jsonb_array_length(p_allocations)>200
    then raise exception 'Invalid distribution' using errcode='22023'; end if;
  if exists(select 1 from jsonb_to_recordset(p_allocations) a(registration_id uuid,amount_cents integer)
    left join public.registrations r on r.id=a.registration_id
    where r.group_id is distinct from item.group_id or not app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id))
    then raise exception 'Invalid registration scope' using errcode='42501'; end if;
  delete from app_private.financial_allocations where operation_id=p_id;
  insert into app_private.financial_allocations(operation_id,registration_id,amount_cents)
    select p_id,registration_id,amount_cents from jsonb_to_recordset(p_allocations) a(registration_id uuid,amount_cents integer);
end;
$$;
revoke all on function public.update_financial_distribution(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.update_financial_distribution(uuid,jsonb) to authenticated;

create function public.submit_financial_operation(p_id uuid)
returns void language plpgsql security definer set search_path=''
as $$
declare item app_private.financial_operations%rowtype;
begin
  select * into item from app_private.financial_operations where id=p_id for update;
  if not found or item.submitted_by is distinct from auth.uid() or not app_private.leads(item.group_id)
    then raise exception 'Operation unavailable' using errcode='42501'; end if;
  if item.status='pending' then return; end if;
  if item.status<>'draft' or (item.kind='payment' and item.amount_cents is distinct from
    (select sum(amount_cents) from app_private.financial_allocations where operation_id=p_id))
    or (item.receipt_path is not null and not exists (select 1 from storage.objects where
      bucket_id='financial-receipts' and name=item.receipt_path))
    then raise exception 'Incomplete operation' using errcode='22023'; end if;
  update app_private.financial_operations set status='pending' where id=p_id;
  insert into app_private.financial_operation_history(operation_id,actor_id,action) values(p_id,auth.uid(),'submitted');
end;
$$;

create function app_private.financial_group_custody(p_group uuid)
returns bigint language sql stable security definer set search_path=''
as $$
  select coalesce(sum(case when o.kind='remittance' then -o.amount_cents else o.amount_cents end),0)
    from app_private.financial_operations o where o.group_id=p_group and o.status='confirmed'
      and (o.kind='remittance' or o.destination='congregation');
$$;
revoke all on function app_private.financial_group_custody(uuid) from public,anon,authenticated;

create function public.read_financial_custody()
returns table(group_id uuid,group_name text,custody_cents bigint,remitted_cents bigint)
language sql stable security definer set search_path=''
as $$
  select g.id,g.name,app_private.financial_group_custody(g.id),
    coalesce((select sum(o.amount_cents) from app_private.financial_operations o
      where o.group_id=g.id and o.kind='remittance' and o.status='confirmed'),0)
  from public.event_groups g
  where app_private.administers_financial_group(g.id) or app_private.leads(g.id)
  order by g.name,g.id;
$$;
revoke all on function public.read_financial_custody() from public,anon,authenticated;
grant execute on function public.read_financial_custody() to authenticated;

create function public.review_financial_operation(p_id uuid,p_decision text,p_effective timestamp,p_reason text)
returns void language plpgsql security definer set search_path=''
as $$
declare
  item app_private.financial_operations%rowtype;
  actual timestamptz:=p_effective at time zone 'America/Sao_Paulo';
  reason text:=nullif(trim(p_reason),'');
  available bigint;
begin
  select * into item from app_private.financial_operations where id=p_id for update;
  if not found or not app_private.administers_financial_group(item.group_id) or item.submitted_by=auth.uid()
    then raise exception 'Independent administrator required' using errcode='42501'; end if;
  if p_decision is null or p_decision not in ('confirmed','rejected','reversed') or reason is null
    then raise exception 'Decision and justification required' using errcode='22023'; end if;
  if item.status=p_decision then return; end if;
  if (p_decision='reversed' and item.status<>'confirmed') or
    (p_decision<>'reversed' and item.status<>'pending') then
    raise exception 'Operation is not in the expected state' using errcode='22023';
  end if;

  -- Serialize custody changes per group and credits per enrollment.
  perform pg_advisory_xact_lock(hashtextextended('financial_custody:'||item.group_id::text,0));
  perform r.id from public.registrations r join app_private.financial_allocations a on a.registration_id=r.id
    where a.operation_id=p_id order by r.id for update of r;

  if p_decision='confirmed' then
    if actual is null or not isfinite(actual) or actual>now() then
      raise exception 'Verified effective date required' using errcode='22023';
    end if;
    if item.kind='payment' then
      if exists(select 1 from app_private.financial_allocations a
          join public.registration_balances b on b.registration_id=a.registration_id
          join public.registrations r on r.id=a.registration_id
          where a.operation_id=p_id and (a.amount_cents>b.balance_cents or r.group_id<>item.group_id)) then
        raise exception 'Allocation exceeds balance or changed group' using errcode='22023';
      end if;
      insert into public.payment_submissions(id,registration_id,submitted_by,amount_cents,paid_on,method,note,
        status,origin,reviewed_by,reviewed_at)
      select a.submission_id,a.registration_id,item.submitted_by,a.amount_cents,(actual at time zone 'America/Sao_Paulo')::date,
        item.method,item.note,'confirmed','manual',auth.uid(),now()
      from app_private.financial_allocations a where a.operation_id=p_id;
      insert into public.confirmed_payments(submission_id,amount_cents,confirmed_by)
        select submission_id,amount_cents,auth.uid() from app_private.financial_allocations where operation_id=p_id;
      insert into app_private.payment_audit(submission_id,actor_id,action)
        select submission_id,auth.uid(),'manual_confirmed' from app_private.financial_allocations where operation_id=p_id;
    end if;
  end if;
  if (p_decision='confirmed' and item.kind='remittance') or
     (p_decision='reversed' and item.kind='payment' and item.destination='congregation') then
    available:=app_private.financial_group_custody(item.group_id);
    if item.amount_cents>available then raise exception 'Insufficient available custody' using errcode='22023'; end if;
  end if;
  update app_private.financial_operations set status=p_decision,
    effective_at=case when p_decision='confirmed' then actual else effective_at end where id=p_id;
  if p_decision='reversed' then
    update public.payment_submissions p set status='reversed',reversed_at=now(),reversed_by=auth.uid(),reversal_reason=reason
      from app_private.financial_allocations a where a.operation_id=p_id and p.id=a.submission_id;
    insert into app_private.payment_audit(submission_id,actor_id,action)
      select submission_id,auth.uid(),'reversed' from app_private.financial_allocations where operation_id=p_id;
  end if;
  insert into app_private.financial_operation_history(operation_id,actor_id,action,reason)
    values(p_id,auth.uid(),p_decision,reason);
end;
$$;

create function public.read_financial_operations(p_group uuid default null)
returns table(id uuid,group_id uuid,group_name text,kind text,destination text,amount_cents integer,method text,
  reported_at timestamptz,effective_at timestamptz,receiver text,note text,status text,receipt_path text,
  submitted_by uuid,submitted_by_name text,created_at timestamptz,distributed_cents bigint,history jsonb,allocations jsonb)
language sql stable security definer set search_path=''
as $$
  select o.id,o.group_id,g.name,o.kind,o.destination,o.amount_cents,o.method,o.reported_at,o.effective_at,
    o.receiver,o.note,o.status,o.receipt_path,o.submitted_by,p.display_name,o.created_at,
    coalesce((select sum(a.amount_cents) from app_private.financial_allocations a where a.operation_id=o.id),0),
    coalesce((select jsonb_agg(jsonb_build_object('action',h.action,'reason',h.reason,'at',h.recorded_at,'actor',hp.display_name)
      order by h.id) from app_private.financial_operation_history h join public.profiles hp on hp.id=h.actor_id
      where h.operation_id=o.id),'[]'::jsonb),
    coalesce((select jsonb_agg(jsonb_build_object('registration_id',a.registration_id,'amount_cents',a.amount_cents))
      from app_private.financial_allocations a where a.operation_id=o.id),'[]'::jsonb)
  from app_private.financial_operations o join public.event_groups g on g.id=o.group_id
    join public.profiles p on p.id=o.submitted_by
  where (p_group is null or o.group_id=p_group) and app_private.reads_financial_operation(o.id)
  order by o.created_at desc,o.id;
$$;
revoke all on function public.create_financial_operation(uuid,uuid,text,text,integer,text,timestamp,text,text,text,jsonb),
 public.submit_financial_operation(uuid),public.review_financial_operation(uuid,text,timestamp,text),
 public.read_financial_operations(uuid) from public,anon,authenticated;
grant execute on function public.create_financial_operation(uuid,uuid,text,text,integer,text,timestamp,text,text,text,jsonb),
 public.submit_financial_operation(uuid),public.review_financial_operation(uuid,text,timestamp,text),
 public.read_financial_operations(uuid) to authenticated;

notify pgrst,'reload schema';
commit;
