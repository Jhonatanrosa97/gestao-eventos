begin;
set local lock_timeout='5s';

alter table public.events drop constraint events_status_check;
alter table public.events add constraint events_status_check check (status in ('draft','open','closed'));

-- Preserva o escopo de leitura existente e inclui gestores vinculados ao rascunho.
create function app_private.leads_event(p_event uuid) returns boolean
language sql stable security definer set search_path=''
as $$
  select app_private.active_user() and exists (
    select 1 from public.event_groups g join public.group_leaders l on l.group_id=g.id
    where g.event_id=p_event and l.user_id=auth.uid()
  );
$$;
revoke all on function app_private.leads_event(uuid) from public,anon,authenticated;
grant execute on function app_private.leads_event(uuid) to authenticated;
alter policy draft_events_are_administrator_only on public.events
  using (status<>'draft' or app_private.administers(organization_id) or app_private.leads_event(id));
alter policy draft_events_are_administrator_only on public.events rename to draft_events_are_internal;

drop trigger block_draft_event_group on public.event_groups;
drop trigger protect_event_groups_from_draft on public.events;
drop function app_private.block_draft_event_group();
drop function app_private.protect_event_groups_from_draft();

-- O aceite de convites individuais e as aprovações atualizam o cadastro do líder.
create or replace function app_private.sync_prepared_leader_account() returns trigger
language plpgsql security definer set search_path=''
as $$
begin
  if new.active and new.user_id is not null and exists (
    select 1 from public.organization_leaders o
    join public.profiles p on p.id=o.user_id and p.active
    join auth.users u on u.id=p.id and u.email_confirmed_at is not null
    where o.organization_id=new.organization_id and o.user_id=new.user_id
  ) then
    insert into public.event_groups(event_id,church_id,name)
    select e.id,c.id,c.name
    from app_private.event_leader_roster r
    join public.events e on e.id=r.event_id and e.organization_id=new.organization_id and e.status<>'closed'
    join public.churches c on c.id=new.church_id and c.organization_id=e.organization_id and c.active
    where r.directory_leader_id=new.id
    on conflict (event_id,church_id) do nothing;
    insert into public.group_leaders(group_id,user_id)
    select g.id,new.user_id
    from app_private.event_leader_roster r
    join public.events e on e.id=r.event_id and e.organization_id=new.organization_id and e.status<>'closed'
    join public.event_groups g on g.event_id=e.id and g.church_id=new.church_id
    join public.churches c on c.id=g.church_id and c.active
    where r.directory_leader_id=new.id
    on conflict do nothing;
  end if;
  return new;
end;
$$;

-- Preenche grupos somente para pessoas já vinculadas e confirmadas na lista do evento.
with eligible as (
  select e.id as event_id,c.id as church_id,c.name,l.user_id
  from app_private.event_leader_roster r
  join public.events e on e.id=r.event_id and e.status='draft'
  join public.congregation_leaders l on l.id=r.directory_leader_id and l.active and l.organization_id=e.organization_id
  join public.churches c on c.id=l.church_id and c.active and c.organization_id=e.organization_id
  join public.organization_leaders o on o.organization_id=e.organization_id and o.user_id=l.user_id
  join public.profiles p on p.id=o.user_id and p.active
  join auth.users u on u.id=p.id and u.email_confirmed_at is not null
), added as (
  insert into public.event_groups(event_id,church_id,name)
  select distinct event_id,church_id,name from eligible
  on conflict (event_id,church_id) do nothing returning id,event_id,church_id
), roster_groups as (
  select id,event_id,church_id from added
  union all
  select g.id,g.event_id,g.church_id from public.event_groups g
  where exists(select 1 from eligible l where l.event_id=g.event_id and l.church_id=g.church_id)
)
insert into public.group_leaders(group_id,user_id)
select g.id,l.user_id from eligible l join roster_groups g using(event_id,church_id)
on conflict do nothing;

create function public.read_financial_write_pause() returns boolean
language sql stable security invoker set search_path=''
as $$
  select exists (
    select 1 from pg_catalog.pg_trigger t
    join pg_catalog.pg_proc p on p.oid=t.tgfoid
    join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname='eed_release_pause' and t.tgname='eed_release_write_pause' and t.tgenabled in ('O','A')
  );
$$;
revoke all on function public.read_financial_write_pause() from public,anon,authenticated;
grant execute on function public.read_financial_write_pause() to authenticated;

create or replace function public.decide_leader_access_request(
  p_user_id uuid,p_action text,p_church_id uuid default null,p_directory_leader_id uuid default null
) returns void language plpgsql security definer set search_path=''
as $$
declare
  req app_private.leader_access_requests%rowtype;
  target_event public.events%rowtype;
  leader public.congregation_leaders%rowtype;
  approved_church uuid;
begin
  select * into req from app_private.leader_access_requests where user_id=p_user_id for update;
  if not found then raise exception 'Request unavailable' using errcode='42501'; end if;
  select * into target_event from public.events where id=req.event_id for share;
  if not app_private.administers(target_event.organization_id) or auth.uid()=p_user_id then
    raise exception 'Administrator required' using errcode='42501';
  end if;
  if p_action='approved' and req.status='pending' then
    approved_church:=coalesce(p_church_id,req.requested_church_id);
    if not exists (select 1 from public.list_leader_access_churches() where id=approved_church)
      or not exists (select 1 from auth.users where id=p_user_id and email_confirmed_at is not null)
      or exists (select 1 from public.profiles where id=p_user_id and not active) then
      raise exception 'Request unavailable' using errcode='22023';
    end if;
    if p_directory_leader_id is not null then
      select * into leader from public.congregation_leaders
        where id=p_directory_leader_id and church_id=approved_church
          and organization_id=target_event.organization_id and active
          and user_id is null for update;
      if not found then raise exception 'Leader entry unavailable' using errcode='22023'; end if;
      if exists (select 1 from app_private.initial_administrator_claims
        where directory_leader_id=leader.id and claimed_by is distinct from p_user_id) then
        raise exception 'Reserved administrator entry' using errcode='42501';
      end if;
    else
      insert into public.congregation_leaders(church_id,organization_id,full_name,display_name)
      values(approved_church,target_event.organization_id,req.full_name,req.display_name)
      returning * into leader;
    end if;
    perform 1 from auth.users where id=p_user_id for update;
    if exists (select 1 from public.congregation_leaders
      where user_id=p_user_id and active and organization_id=target_event.organization_id and id<>leader.id) then
      raise exception 'Account already linked' using errcode='23505';
    end if;
    insert into public.profiles(id,display_name) values(p_user_id,coalesce(req.display_name,req.full_name))
      on conflict(id) do nothing;
    insert into public.organization_leaders(organization_id,user_id)
      values(target_event.organization_id,p_user_id) on conflict do nothing;
    insert into app_private.event_leader_roster(event_id,directory_leader_id)
      values(req.event_id,leader.id) on conflict do nothing;
    update public.congregation_leaders set user_id=p_user_id where id=leader.id;
    insert into public.event_groups(event_id,church_id,name)
      select req.event_id,c.id,c.name from public.churches c where c.id=approved_church and c.organization_id=target_event.organization_id and c.active
      on conflict(event_id,church_id) do nothing;
    insert into public.group_leaders(group_id,user_id)
      select g.id,p_user_id from public.event_groups g where g.event_id=req.event_id and g.church_id=approved_church
      on conflict do nothing;
  elsif p_action='revoked' and req.status='approved' then
    select * into leader from public.congregation_leaders where id=req.directory_leader_id for update;
    approved_church:=leader.church_id;
    update public.congregation_leaders set user_id=null where id=leader.id and user_id=p_user_id;
    if found then
      delete from public.group_leaders a using public.event_groups g, public.events e
      where a.group_id=g.id and g.event_id=e.id and a.user_id=p_user_id
        and e.organization_id=target_event.organization_id and g.church_id=leader.church_id;
    end if;
    delete from public.organization_leaders o
    where o.organization_id=target_event.organization_id and o.user_id=p_user_id
      and not exists (select 1 from public.congregation_leaders c
        where c.organization_id=o.organization_id and c.user_id=o.user_id and c.active)
      and not exists (select 1 from public.group_leaders a join public.event_groups g on g.id=a.group_id
        join public.events e on e.id=g.event_id where e.organization_id=o.organization_id and a.user_id=o.user_id);
  elsif p_action='rejected' and req.status='pending' then
    approved_church:=req.requested_church_id;
  else
    raise exception 'Action unavailable for this request' using errcode='22023';
  end if;
  update app_private.leader_access_requests set status=p_action,
    directory_leader_id=coalesce(leader.id,req.directory_leader_id),decided_at=now() where user_id=p_user_id;
  insert into app_private.leader_access_history(user_id,actor_id,action,church_id)
    values(p_user_id,auth.uid(),p_action,approved_church);
end;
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
  signup_price integer;
  lot_id uuid;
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

  signup_price := app_private.event_signup_price(group_event.id,group_event.default_price_cents);
  lot_id := (app_private.event_lot_at(group_event.id,(statement_timestamp() at time zone 'America/Sao_Paulo')::date)).id;
  if group_event.status='draft' and signup_price is null then
    signup_price := group_event.default_price_cents;
  end if;
  if signup_price is null then
    raise exception 'No current registration price' using errcode='22023';
  end if;

  insert into public.profiles(id,display_name,managed_participant) values (p_id,participant_name,true);
  insert into public.registrations(id,event_id,group_id,participant_id,price_cents,pricing_lot_id,assigned_directory_leader_id,assigned_leader_id)
  values (p_id,group_event.id,p_group_id,p_id,signup_price,lot_id,directory_leader,
    case when directory_leader is null then actor end);
  insert into app_private.event_participant_details(
    event_id,participant_id,declared_age,participant_phone,
    emergency_contact_name,emergency_contact_phone,emergency_contact_relationship
  ) values (group_event.id,p_id,p_age,normalized_phone,trim(p_emergency_name),emergency_phone,p_emergency_relationship);
  return p_id;
end;
$$;

create or replace function public.read_event_portal(p_key text)
returns table(event_id uuid,event_status text,declared_age integer,participant_form boolean,leader_name text,signup_price_cents integer)
language sql stable security definer set search_path=''
as $$
  select e.id,e.status,
    d.declared_age,e.status<>'closed' and app_private.participates_by_signup(e.id,e.organization_id),
    coalesce(staged.display_name,staged.full_name,l.display_name,l.full_name,p.display_name),price.signup_price
  from public.events e
  cross join lateral (select case when e.status='open' then app_private.event_signup_price(e.id,e.default_price_cents) end as signup_price) price
  left join app_private.event_participant_details d on d.event_id=e.id and d.participant_id=auth.uid()
  left join public.registrations r on r.event_id=e.id and r.participant_id=auth.uid()
  left join public.event_groups g on g.id=r.group_id
  left join public.profiles p on p.id=r.assigned_leader_id
  left join public.congregation_leaders l on l.church_id=g.church_id and l.user_id=p.id
  left join public.congregation_leaders staged on staged.id=r.assigned_directory_leader_id
  where e.participant_portal_key=p_key and app_private.active_user();
$$;

-- Cartão é uma forma declarada de recebimento externo.
alter table public.payment_submissions drop constraint payment_submissions_method_check;
alter table public.payment_submissions add constraint payment_submissions_method_check
  check (method in ('pix','card','cash','transfer','other'));
alter table app_private.financial_operations drop constraint financial_operations_method_check;
alter table app_private.financial_operations add constraint financial_operations_method_check
  check (method in ('pix','card','cash','transfer','other'));


create function public.update_managed_participant(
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

  -- Uma falha na escrita dos contatos conserva também o nome anterior.
  update app_private.event_participant_details
  set declared_age=p_age,participant_phone=normalized_phone,
    emergency_contact_name=trim(p_emergency_name),emergency_contact_phone=emergency_phone,
    emergency_contact_relationship=p_emergency_relationship
  where event_id=item.event_id and participant_id=item.participant_id;
  if not found then
    raise exception 'Managed participant contacts unavailable' using errcode='22023';
  end if;
  update public.profiles set display_name=trim(p_name) where id=item.participant_id and managed_participant;
end;
$$;
revoke all on function public.update_managed_participant(uuid,text,integer,text,text,text,text) from public,anon,authenticated;
grant execute on function public.update_managed_participant(uuid,text,integer,text,text,text,text) to authenticated;

-- Preserva a leitura dos pagamentos anteriores e encerra a entrada pelo participante.
revoke execute on function public.prepare_payment(uuid,uuid,integer,date,text,text,text),
  public.finish_payment(uuid),public.prepare_pix_receipt(uuid,text) from public,anon,authenticated;
drop policy upload_own_draft_receipt on storage.objects;

notify pgrst, 'reload schema';
commit;
