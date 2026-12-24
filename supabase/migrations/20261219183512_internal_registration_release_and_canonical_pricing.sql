begin;
set local lock_timeout='5s';

-- A operação de cadastro tem liberação explícita por evento, inclusive fora da pausa.
-- Esta migration instala os controles fechados e não cadastra lotes.
create table app_private.event_operation_releases (
  event_id uuid primary key references public.events(id),
  internal_registration boolean not null default false,
  calendar_setup boolean not null default false,
  calendar_published boolean not null default false,
  check (not internal_registration or calendar_published)
);
alter table app_private.event_operation_releases enable row level security;
revoke all on app_private.event_operation_releases from public,anon,authenticated;

-- Permissão consumida pelo gatilho durante a instrução emitida pela RPC interna.
-- A operação, a transação e a conexão são registradas pelo banco.
create table app_private.event_write_permits (
  transaction_id bigint not null,
  backend_pid integer not null,
  relation_id oid not null,
  operation text not null,
  actor_id uuid not null,
  primary key(transaction_id,backend_pid,relation_id,operation,actor_id)
);
alter table app_private.event_write_permits enable row level security;
revoke all on app_private.event_write_permits from public,anon,authenticated;

create function app_private.permit_event_write(p_relation regclass,p_operation text)
returns void language sql set search_path=''
as $$
  insert into app_private.event_write_permits
  values(pg_catalog.txid_current(),pg_catalog.pg_backend_pid(),p_relation,p_operation,auth.uid())
  on conflict do nothing;
$$;
create function app_private.consume_event_write(p_relation oid,p_operation text)
returns boolean language sql set search_path=''
as $$
  with consumed as (
    delete from app_private.event_write_permits
    where transaction_id=pg_catalog.txid_current() and backend_pid=pg_catalog.pg_backend_pid()
      and relation_id=p_relation and operation=p_operation and actor_id=auth.uid()
    returning 1
  ) select exists(select 1 from consumed);
$$;
revoke all on function app_private.permit_event_write(regclass,text),
  app_private.consume_event_write(oid,text) from public,anon,authenticated;

-- Conserva os mesmos gatilhos instalados. O guard do Storage permanece idêntico.
-- DELETE e TRUNCATE continuam bloqueados. Pagamentos, saldos e repasses não entram na lista.
do $$
begin
  if to_regprocedure('eed_release_pause.reject_app_write()') is not null then
    execute $definition$
      create or replace function eed_release_pause.reject_app_write() returns trigger
      language plpgsql security definer set search_path='' as $guard$
      begin
        if ((tg_op='INSERT' and tg_relid in ('public.registrations'::regclass,'app_private.financial_lot_audit'::regclass))
          or (tg_op in ('INSERT','UPDATE') and tg_relid in (
            'app_private.event_participant_details'::regclass,'app_private.financial_lots'::regclass)))
          and app_private.consume_event_write(tg_relid,tg_op) then
          return null;
        end if;
        raise exception using errcode='PT503',message='EED_WRITES_PAUSED';
      end;
      $guard$
    $definition$;
  end if;
end;
$$;

-- Valores legados continuam referenciados pelos registros anteriores.
alter table app_private.financial_lots
  add column balance_due_on date,
  add column credit_installments boolean not null default false,
  add constraint financial_lots_event_and_id unique(event_id,id);
-- A condição original não trata uma agenda aprovada sem entrada.
alter table app_private.financial_lots alter column official_deposit_cents drop not null;
alter table app_private.financial_lots alter column minimum_deposit_cents drop not null;
alter table app_private.financial_lots add constraint financial_lots_deposit_pair
  check ((official_deposit_cents is null)=(minimum_deposit_cents is null)
    and (balance_due_on is null or (official_deposit_cents is not null
      and balance_due_on >= (starts_at at time zone 'America/Sao_Paulo')::date)));
alter table public.registrations
  add column initial_financial_lot_id uuid,
  add constraint registrations_initial_financial_lot_fkey
    foreign key(event_id,initial_financial_lot_id) references app_private.financial_lots(event_id,id);

create function public.read_event_operation_status(p_event uuid)
returns table (participant_writes boolean,current_lot_ready boolean,calendar_writes boolean)
language sql stable security definer set search_path=''
as $$
  select e.status<>'closed' and coalesce(s.internal_registration,false),
    coalesce(s.calendar_published,false) and (app_private.financial_lot_for(e.id,statement_timestamp())).id is not null,
    e.status<>'closed' and app_private.administers(e.organization_id)
      and (not public.read_financial_write_pause() or coalesce(s.calendar_setup,false))
  from public.events e left join app_private.event_operation_releases s on s.event_id=e.id
  where e.id=p_event and (app_private.administers(e.organization_id) or app_private.leads_event(e.id));
$$;
revoke all on function public.read_event_operation_status(uuid) from public,anon,authenticated;
grant execute on function public.read_event_operation_status(uuid) to authenticated;

create or replace function public.read_event_lots(p_key text)
returns table(lot_number integer,starts_on date,ends_on date,price_cents integer,pix_deposit_cents integer,
  balance_due_on date,credit_installments boolean,active_today boolean)
language sql stable security definer set search_path=''
as $$
  select row_number() over (order by l.starts_at)::integer,
    (l.starts_at at time zone 'America/Sao_Paulo')::date,
    ((l.ends_at-interval '1 microsecond') at time zone 'America/Sao_Paulo')::date,
    l.price_cents,l.official_deposit_cents,l.balance_due_on,l.credit_installments,
    e.status<>'closed' and l.starts_at<=statement_timestamp() and statement_timestamp()<l.ends_at
  from public.events e
  join app_private.event_operation_releases s on s.event_id=e.id and s.calendar_published
  join app_private.financial_lots l on l.event_id=e.id
  where e.participant_portal_key=p_key
  order by l.starts_at;
$$;

-- Compatibilidade de leitura com o frontend anterior. O status do evento não abre autoinscrição.
create or replace function public.event_portal_is_open(p_key text) returns boolean
language sql stable set search_path='' as $$ select false $$;

revoke execute on function public.save_portal_participant(text,integer,uuid,uuid,integer),
  public.save_retreat_participant_profile(text,integer,uuid,uuid,integer,text,text,text,text),
  public.create_standard_price_invitation(text,text,uuid,uuid),
  public.list_portal_leaders(text)
  from public,anon,authenticated;

-- Vale para todos os eventos e conserva as inscrições antigas.
create or replace function app_private.require_managed_retreat_registration()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
  if not exists(select 1 from public.profiles p where p.id=new.participant_id and p.managed_participant) then
    raise exception 'Registration must be created by an authorized manager' using errcode='42501';
  end if;
  return new;
end;
$$;

-- O frontend só exibe formulário para um convite de líder que o banco reconhece.
create function public.is_active_leader_invitation(p_token text) returns boolean
language sql stable security definer set search_path=''
as $$
  select exists (
    select 1 from app_private.invitations i
    join public.organization_admins a on a.organization_id=i.organization_id and a.user_id=i.issuer_id
    join public.profiles p on p.id=a.user_id and p.active
    where p_token ~ '^[a-f0-9]{64}$' and i.token_hash=sha256(convert_to(p_token,'UTF8'))
      and i.group_id is null and i.revoked_at is null and i.expires_at>statement_timestamp()
      and i.accepted_by is null and i.email is not null
  );
$$;
revoke all on function public.is_active_leader_invitation(text) from public,anon,authenticated;
grant execute on function public.is_active_leader_invitation(text) to anon,authenticated;

create or replace function public.create_invitation(
  p_email text, p_name text, p_organization_id uuid, p_group_id uuid, p_price_cents integer
) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  email text := lower(trim(p_email));
  display_name text := trim(p_name);
  token text;
begin
  if email is null or email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
     or length(email) > 254 or display_name is null or length(display_name) not between 1 and 120
     or p_organization_id is null or (p_group_id is null) <> (p_price_cents is null)
     or coalesce(p_price_cents < 0, false) then
    raise exception 'Invalid invitation' using errcode = '22023';
  end if;

  if p_group_id is not null or not app_private.administers(p_organization_id) then
    raise exception 'Only leader invitations are available' using errcode='42501';
  end if;

  token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into app_private.invitations (token_hash, email, display_name, organization_id,
    group_id, price_cents, issuer_id, expires_at)
  values (sha256(convert_to(token,'UTF8')), email, display_name, p_organization_id,
    p_group_id, p_price_cents, auth.uid(), now() + interval '7 days');
  return token;
end;
$$;

create or replace function public.accept_invitation(p_token text) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  invitation app_private.invitations%rowtype;
  recipient uuid := auth.uid();
  recipient_email text;
  leader_id uuid;
  leader public.congregation_leaders%rowtype;
begin
  if recipient is null or p_token is null or p_token !~ '^[a-f0-9]{64}$' then
    raise exception 'Invitation unavailable' using errcode = '22023';
  end if;

  select lower(u.email) into recipient_email from auth.users u
  where u.id = recipient and u.email_confirmed_at is not null;
  -- Acquire directory and invitation locks in the same order as issuance.
  select i.directory_leader_id into leader_id from app_private.invitations i
    where i.token_hash=sha256(convert_to(p_token,'UTF8'));
  if leader_id is not null then
    select * into leader from public.congregation_leaders l where l.id=leader_id for update;
  end if;
  select * into invitation from app_private.invitations i
  where i.token_hash = sha256(convert_to(p_token,'UTF8')) for update;
  if not found or invitation.group_id is not null or recipient_email is null or recipient_email is distinct from invitation.email
     or invitation.revoked_at is not null
     or invitation.expires_at <= now()
     or (invitation.accepted_by is not null and invitation.accepted_by <> recipient) then
    raise exception 'Invitation unavailable' using errcode = '22023';
  end if;

  if exists (select 1 from public.profiles where id = recipient and not active) then
    raise exception 'Account unavailable' using errcode = '42501';
  end if;
  if invitation.accepted_by = recipient then
    return 'leader';
  end if;
  if not exists (select 1 from public.profiles where id=invitation.issuer_id and active)
     or not exists(select 1 from public.organization_admins a
       where a.organization_id=invitation.organization_id and a.user_id=invitation.issuer_id) then
    raise exception 'Invitation unavailable' using errcode = '22023';
  end if;

  insert into public.profiles (id, display_name)
  values (recipient, invitation.display_name) on conflict (id) do nothing;

  insert into public.organization_leaders (organization_id, user_id)
  values (invitation.organization_id, recipient) on conflict do nothing;
  if invitation.directory_leader_id is not null then
    if leader.id is null or leader.organization_id<>invitation.organization_id or not leader.active
       or (leader.user_id is not null and leader.user_id<>recipient)
       or not exists(select 1 from public.churches c where c.id=leader.church_id and c.active) then
      raise exception 'Congregation leader unavailable' using errcode='42501';
    end if;
    update public.congregation_leaders set user_id=recipient where id=leader.id;
  end if;

  update app_private.invitations set accepted_by = recipient where token_hash = invitation.token_hash;
  return 'leader';
end;
$$;

create or replace function public.read_event_portal(p_key text)
returns table(event_id uuid,event_status text,declared_age integer,participant_form boolean,leader_name text,signup_price_cents integer)
language sql stable security definer set search_path=''
as $$
  select e.id,e.status,
    d.declared_age,false,
    coalesce(staged.display_name,staged.full_name,l.display_name,l.full_name,p.display_name),null::integer
  from public.events e
  left join app_private.event_participant_details d on d.event_id=e.id and d.participant_id=auth.uid()
  left join public.registrations r on r.event_id=e.id and r.participant_id=auth.uid()
  left join public.event_groups g on g.id=r.group_id
  left join public.profiles p on p.id=r.assigned_leader_id
  left join public.congregation_leaders l on l.church_id=g.church_id and l.user_id=p.id
  left join public.congregation_leaders staged on staged.id=r.assigned_directory_leader_id
  where e.participant_portal_key=p_key and app_private.active_user();
$$;

create or replace function public.register_managed_participant(
  p_id uuid,p_group_id uuid,p_name text,p_age integer,p_phone text,
  p_emergency_name text,p_emergency_phone text,p_emergency_relationship text
)
returns uuid language plpgsql security definer set search_path=''
as $$
declare
  actor uuid := auth.uid();
  group_event public.events%rowtype;
  directory_leader uuid;
  initial_lot app_private.financial_lots%rowtype;
  normalized_phone text := app_private.retreat_phone(p_phone);
  emergency_phone text := app_private.retreat_phone(p_emergency_phone);
  participant_name text := trim(p_name);
begin
  select e.* into group_event from public.events e
  join public.event_groups g on g.event_id=e.id
  where g.id=p_group_id for share of e;
  if not found or not app_private.leads(p_group_id) then
    raise exception 'Group authorization required' using errcode='42501';
  end if;
  select l.id into directory_leader from public.congregation_leaders l
  join public.event_groups g on g.church_id=l.church_id
  where g.id=p_group_id and l.organization_id=group_event.organization_id
    and l.user_id=actor and l.active for share of l;
  if directory_leader is null and (
    group_event.participant_portal_key='alta-frequencia-2027' or exists (
      select 1 from app_private.event_leader_roster r
      join public.congregation_leaders l on l.id=r.directory_leader_id
      join public.event_groups g on g.id=p_group_id and g.church_id=l.church_id
      where r.event_id=group_event.id and l.organization_id=group_event.organization_id
    )
  ) then
    raise exception 'Congregation authorization required' using errcode='42501';
  end if;
  if group_event.status='closed' then
    raise exception 'Event is closed for new registrations' using errcode='22023';
  end if;
  if p_id is null or p_age is null or p_age not between 0 and 120
    or participant_name is null or length(participant_name) not between 2 and 120
    or normalized_phone is null or normalized_phone !~ '^\+?[0-9]{10,15}$'
    or emergency_phone is null or emergency_phone !~ '^\+?[0-9]{10,15}$'
    or p_emergency_name is null or length(trim(p_emergency_name)) not between 2 and 120
    or p_emergency_relationship is null or p_emergency_relationship not in ('responsavel','familiar','amizade','outro')
  then
    raise exception 'Invalid participant details' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_id::text,0));
  if exists (select 1 from public.registrations where id=p_id) then
    if exists (
      select 1 from public.registrations r
      join public.profiles p on p.id=r.participant_id
      join app_private.event_participant_details d on d.participant_id=p.id and d.event_id=r.event_id
      where r.id=p_id and p.managed_participant and r.group_id=p_group_id
        and r.assigned_directory_leader_id is not distinct from directory_leader
        and r.assigned_leader_id is not distinct from (case when directory_leader is null then actor end)
        and p.display_name=participant_name
        and d.declared_age=p_age and d.participant_phone=normalized_phone
        and d.emergency_contact_name=trim(p_emergency_name)
        and d.emergency_contact_phone=emergency_phone
        and d.emergency_contact_relationship=p_emergency_relationship
    ) then return p_id; end if;
    raise exception 'Registration reference already in use' using errcode='23505';
  end if;

  perform 1 from app_private.event_operation_releases
  where event_id=group_event.id and internal_registration and calendar_published for share;
  if not found then
    raise exception 'Internal registrations are not released' using errcode='PT503';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('financial_lots:'||group_event.id::text,0));
  initial_lot := app_private.financial_lot_for(group_event.id,statement_timestamp());
  if initial_lot.id is null then
    raise exception 'No approved current financial lot' using errcode='22023';
  end if;

  insert into public.profiles(id,display_name,managed_participant) values (p_id,participant_name,true);
  perform app_private.permit_event_write('public.registrations','INSERT');
  insert into public.registrations(id,event_id,group_id,participant_id,price_cents,initial_financial_lot_id,assigned_directory_leader_id,assigned_leader_id)
  values (p_id,group_event.id,p_group_id,p_id,initial_lot.price_cents,initial_lot.id,directory_leader,
    case when directory_leader is null then actor end);
  perform app_private.consume_event_write('public.registrations'::regclass,'INSERT');

  perform app_private.permit_event_write('app_private.event_participant_details','INSERT');
  insert into app_private.event_participant_details(
    event_id,participant_id,declared_age,participant_phone,
    emergency_contact_name,emergency_contact_phone,emergency_contact_relationship
  ) values (group_event.id,p_id,p_age,normalized_phone,trim(p_emergency_name),emergency_phone,p_emergency_relationship);
  perform app_private.consume_event_write('app_private.event_participant_details'::regclass,'INSERT');
  return p_id;
end;
$$;

create or replace function public.update_managed_participant(
  p_registration uuid,p_name text,p_age integer,p_phone text,
  p_emergency_name text,p_emergency_phone text,p_emergency_relationship text
) returns void
language plpgsql security definer set search_path=''
as $$
declare
  item public.registrations%rowtype;
  target_event public.events%rowtype;
  normalized_phone text := app_private.retreat_phone(p_phone);
  emergency_phone text := app_private.retreat_phone(p_emergency_phone);
begin
  select r.* into item from public.registrations r
  join public.profiles p on p.id=r.participant_id and p.managed_participant
  where r.id=p_registration for update of r;
  if not found then
    raise exception 'Participant management not allowed' using errcode='42501';
  end if;
  select * into target_event from public.events where id=item.event_id for share;
  if not (app_private.administers(target_event.organization_id)
      or app_private.leads_registration(item.group_id,item.assigned_leader_id,item.assigned_directory_leader_id)) then
    raise exception 'Participant management not allowed' using errcode='42501';
  end if;
  if target_event.status='closed' then
    raise exception 'Event is closed for participant edits' using errcode='22023';
  end if;
  if p_age is null or p_age not between 0 and 120
      or p_name is null or length(trim(p_name)) not between 2 and 120
      or normalized_phone is null or normalized_phone !~ '^\+?[0-9]{10,15}$'
      or emergency_phone is null or emergency_phone !~ '^\+?[0-9]{10,15}$'
      or p_emergency_name is null or length(trim(p_emergency_name)) not between 2 and 120
      or p_emergency_relationship is null or p_emergency_relationship not in ('responsavel','familiar','amizade','outro') then
    raise exception 'Invalid participant details' using errcode='22023';
  end if;

  perform 1 from app_private.event_operation_releases
  where event_id=target_event.id and internal_registration for share;
  if not found then
    raise exception 'Internal registrations are not released' using errcode='PT503';
  end if;
  perform app_private.permit_event_write('app_private.event_participant_details','UPDATE');

  -- Uma falha na escrita dos contatos conserva também o nome anterior.
  update app_private.event_participant_details
  set declared_age=p_age,participant_phone=normalized_phone,
    emergency_contact_name=trim(p_emergency_name),emergency_contact_phone=emergency_phone,
    emergency_contact_relationship=p_emergency_relationship
  where event_id=item.event_id and participant_id=item.participant_id;
  if not found then
    raise exception 'Managed participant contacts unavailable' using errcode='22023';
  end if;
  perform app_private.consume_event_write('app_private.event_participant_details'::regclass,'UPDATE');
  update public.profiles set display_name=trim(p_name) where id=item.participant_id and managed_participant;
end;
$$;

drop function public.read_financial_lot_schedule(uuid);
drop function public.save_financial_lot(uuid,uuid,text,timestamp,timestamp,integer,integer,integer,text);

create function public.read_financial_lot_schedule(p_event uuid)
returns table(id uuid,name text,starts_at timestamptz,ends_at timestamptz,price_cents integer,
  official_deposit_cents integer,minimum_deposit_cents integer,notes text,status text,history jsonb,balance_due_on date,credit_installments boolean)
language sql stable security definer set search_path=''
as $$
  select l.id,l.name,l.starts_at,l.ends_at,l.price_cents,l.official_deposit_cents,l.minimum_deposit_cents,l.notes,
    case when statement_timestamp()<l.starts_at then 'programado'
      when statement_timestamp()<l.ends_at then 'vigente' else 'encerrado' end,
    coalesce((select jsonb_agg(jsonb_build_object('at',a.recorded_at,'actor',p.display_name,
      'previous',a.previous_values,'current',a.new_values) order by a.id desc)
      from app_private.financial_lot_audit a join public.profiles p on p.id=a.actor_id
      where a.lot_id=l.id),'[]'::jsonb),l.balance_due_on,l.credit_installments
  from app_private.financial_lots l join public.events e on e.id=l.event_id
  where l.event_id=p_event and app_private.administers(e.organization_id)
  order by l.starts_at;
$$;

create function public.save_financial_lot(p_event uuid,p_id uuid,p_name text,p_start timestamp,
  p_end timestamp,p_price integer,p_official integer,p_minimum integer,p_notes text,
  p_balance_due date default null,p_installments boolean default false)
returns uuid language plpgsql security definer set search_path=''
as $$
declare
  target_org uuid;
  event_status text;
  prior app_private.financial_lots%rowtype;
  saved app_private.financial_lots%rowtype;
  start_time timestamptz:=p_start at time zone 'America/Sao_Paulo';
  end_time timestamptz:=p_end at time zone 'America/Sao_Paulo';
begin
  select e.organization_id,e.status into target_org,event_status from public.events e where e.id=p_event for share;
  if not found or not app_private.administers(target_org) then
    raise exception 'Administrator required' using errcode='42501';
  end if;

  if event_status='closed' then
    raise exception 'Closed event schedule is read-only' using errcode='22023';
  end if;
  if public.read_financial_write_pause() then
    perform 1 from app_private.event_operation_releases
    where event_id=p_event and calendar_setup for share;
    if not found then raise exception 'Financial calendar setup is paused' using errcode='PT503'; end if;
  end if;

  -- Serialize schedule changes for the same event before checking overlap.
  perform pg_advisory_xact_lock(hashtextextended('financial_lots:'||p_event::text,0));
  if p_id is not null then
    select * into prior from app_private.financial_lots where id=p_id and event_id=p_event;
    if not found then raise exception 'Lot unavailable' using errcode='22023'; end if;
  end if;
  if exists (select 1 from app_private.financial_lots l where l.event_id=p_event
      and l.id is distinct from p_id and l.starts_at<end_time and start_time<l.ends_at) then
    raise exception 'Overlapping lots' using errcode='23P01';
  end if;

  if p_id is null then
    perform app_private.permit_event_write('app_private.financial_lots','INSERT');
    insert into app_private.financial_lots(event_id,name,starts_at,ends_at,price_cents,
      official_deposit_cents,minimum_deposit_cents,notes,balance_due_on,credit_installments)
    values(p_event,trim(p_name),start_time,end_time,p_price,p_official,p_minimum,nullif(trim(p_notes),''),p_balance_due,p_installments)
    returning * into saved;
    perform app_private.consume_event_write('app_private.financial_lots'::regclass,'INSERT');
  else
    perform app_private.permit_event_write('app_private.financial_lots','UPDATE');
    update app_private.financial_lots set name=trim(p_name),starts_at=start_time,ends_at=end_time,
      price_cents=p_price,official_deposit_cents=p_official,minimum_deposit_cents=p_minimum,notes=nullif(trim(p_notes),''),
      balance_due_on=p_balance_due,credit_installments=p_installments
    where id=p_id returning * into saved;
    perform app_private.consume_event_write('app_private.financial_lots'::regclass,'UPDATE');
    if saved is not distinct from prior then return saved.id; end if;
  end if;
  perform app_private.permit_event_write('app_private.financial_lot_audit','INSERT');
  insert into app_private.financial_lot_audit(lot_id,actor_id,previous_values,new_values)
    values(saved.id,auth.uid(),case when p_id is not null then to_jsonb(prior) end,to_jsonb(saved));
  perform app_private.consume_event_write('app_private.financial_lot_audit'::regclass,'INSERT');
  return saved.id;
end;
$$;

create or replace function public.create_financial_operation(p_id uuid,p_group uuid,p_kind text,p_destination text,
  p_amount integer,p_method text,p_reported timestamp,p_receiver text,p_note text,p_extension text,
  p_allocations jsonb)
returns text language plpgsql security definer set search_path=''
as $$
declare
  item app_private.financial_operations%rowtype;
  submitted_time timestamptz:=p_reported at time zone 'America/Sao_Paulo';
begin
  if not app_private.leads(p_group) then raise exception 'Group required' using errcode='42501'; end if;
  if p_kind='payment' and p_method not in ('pix','card') then
    raise exception 'External participant receipts must use Pix or card' using errcode='22023';
  end if;
  if exists(select 1 from public.event_groups g join public.events e on e.id=g.event_id
      where g.id=p_group and e.status='closed') then
    raise exception 'Closed event is read-only for new financial operations' using errcode='22023';
  end if;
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

revoke all on function public.read_financial_lot_schedule(uuid),
  public.save_financial_lot(uuid,uuid,text,timestamp,timestamp,integer,integer,integer,text,date,boolean)
  from public,anon,authenticated;
grant execute on function public.read_financial_lot_schedule(uuid),
  public.save_financial_lot(uuid,uuid,text,timestamp,timestamp,integer,integer,integer,text,date,boolean)
  to authenticated;

notify pgrst,'reload schema';
commit;
