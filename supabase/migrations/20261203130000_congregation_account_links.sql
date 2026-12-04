begin;

alter table app_private.invitations
  add column directory_leader_id uuid references public.congregation_leaders(id),
  add column revoked_at timestamptz,
  add check (directory_leader_id is null or group_id is null);

create unique index pending_directory_invitation
  on app_private.invitations(directory_leader_id)
  where directory_leader_id is not null and accepted_by is null and revoked_at is null;

create function public.create_congregation_leader_invitation(p_directory_leader_id uuid,p_email text)
returns text language plpgsql security definer set search_path=''
as $$
declare
  leader public.congregation_leaders%rowtype;
  token text;
begin
  select * into leader from public.congregation_leaders l where l.id=p_directory_leader_id for update;
  if not found or not app_private.administers(leader.organization_id) or not leader.active or leader.user_id is not null
     or not exists(select 1 from public.churches c where c.id=leader.church_id and c.active) then
    raise exception 'Leader invitation unavailable' using errcode='42501';
  end if;
  token := public.create_invitation(p_email,leader.full_name,leader.organization_id,null,null);
  update app_private.invitations set revoked_at=now()
    where directory_leader_id=leader.id and accepted_by is null and revoked_at is null;
  update app_private.invitations set directory_leader_id=leader.id
    where token_hash=sha256(convert_to(token,'UTF8'));
  return token;
end;
$$;
revoke all on function public.create_congregation_leader_invitation(uuid,text) from public,anon,authenticated;
grant execute on function public.create_congregation_leader_invitation(uuid,text) to authenticated;

create function public.read_pending_congregation_invites(p_church_id uuid)
returns table(directory_leader_id uuid,expires_at timestamptz)
language sql stable security definer set search_path=''
as $$
  select i.directory_leader_id,i.expires_at
  from app_private.invitations i join public.congregation_leaders l on l.id=i.directory_leader_id
  where l.church_id=p_church_id and l.user_id is null and l.active
    and i.accepted_by is null and i.revoked_at is null and i.expires_at>now()
    and app_private.administers(l.organization_id);
$$;
revoke all on function public.read_pending_congregation_invites(uuid) from public,anon,authenticated;
grant execute on function public.read_pending_congregation_invites(uuid) to authenticated;

-- The project operator provisions this one-time claim independently of leader invitations.
create table app_private.initial_administrator_claims (
  organization_id uuid primary key references public.organizations(id),
  directory_leader_id uuid not null references public.congregation_leaders(id),
  email text not null check (email=lower(trim(email)) and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  claimed_by uuid references public.profiles(id),
  claimed_at timestamptz,
  check ((claimed_by is null)=(claimed_at is null))
);
revoke all on app_private.initial_administrator_claims from public,anon,authenticated;

create or replace function public.complete_account_profile()
returns void language plpgsql security definer set search_path=''
as $$
declare
  actor_id uuid := auth.uid();
  full_name text;
  confirmed_email text;
  pending app_private.initial_administrator_claims%rowtype;
  leader public.congregation_leaders%rowtype;
begin
  select nullif(trim(u.raw_user_meta_data->>'account_display_name'),''),lower(u.email)
  into full_name,confirmed_email from auth.users u where u.id=actor_id and u.email_confirmed_at is not null;
  if confirmed_email is null then return; end if;

  if full_name is not null and length(full_name)<=120 then
    insert into public.profiles(id,display_name) values (actor_id,full_name) on conflict(id) do nothing;
  end if;

  for pending in select * from app_private.initial_administrator_claims a
    where a.email=confirmed_email and a.claimed_by is null order by a.organization_id for update
  loop
    perform 1 from public.organizations o where o.id=pending.organization_id for update;
    if exists(select 1 from public.organization_admins a where a.organization_id=pending.organization_id and a.user_id<>actor_id) then
      continue;
    end if;
    select * into leader from public.congregation_leaders l
      where l.id=pending.directory_leader_id and l.organization_id=pending.organization_id and l.active
        and (l.user_id is null or l.user_id=actor_id)
        and exists(select 1 from public.churches c where c.id=l.church_id and c.active)
      for update;
    if not found then continue; end if;

    insert into public.profiles(id,display_name) values (actor_id,leader.full_name) on conflict(id) do nothing;
    if not app_private.active_user() then continue; end if;

    insert into public.organization_leaders(organization_id,user_id) values (pending.organization_id,actor_id) on conflict do nothing;
    update public.congregation_leaders l set user_id=actor_id where l.id=leader.id;
    insert into public.organization_admins(organization_id,user_id) values (pending.organization_id,actor_id) on conflict do nothing;
    update app_private.initial_administrator_claims set claimed_by=actor_id,claimed_at=now()
      where organization_id=pending.organization_id;
  end loop;
end;
$$;

-- Legacy groups share unassigned registrations. Prepared events require a responsible leader.
create or replace function app_private.leads_registration(target_group uuid,assigned_leader uuid,directory_leader uuid)
returns boolean language sql stable security definer set search_path=''
as $$
  select app_private.leads(target_group) and case
    when directory_leader is not null then exists (
      select 1 from public.congregation_leaders l join public.event_groups g on g.church_id=l.church_id
      where l.id=directory_leader and l.active and l.user_id=auth.uid() and g.id=target_group
    )
    when assigned_leader is not null then assigned_leader=auth.uid()
    else not exists (
      select 1 from public.event_groups g join app_private.event_leader_roster r on r.event_id=g.event_id
      where g.id=target_group
    ) end;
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
  target_event public.events%rowtype;
  standard_price integer;
  lot uuid;
  responsible_leader uuid;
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
  if not found or recipient_email is null or recipient_email is distinct from invitation.email
     or invitation.revoked_at is not null
     or invitation.expires_at <= now()
     or (invitation.accepted_by is not null and invitation.accepted_by <> recipient) then
    raise exception 'Invitation unavailable' using errcode = '22023';
  end if;

  if exists (select 1 from public.profiles where id = recipient and not active) then
    raise exception 'Account unavailable' using errcode = '42501';
  end if;
  if invitation.accepted_by = recipient then
    return case when invitation.group_id is null then 'leader' else 'participant' end;
  end if;
  if not exists (select 1 from public.profiles where id = invitation.issuer_id and active)
     or not (
       exists (select 1 from public.organization_admins a where a.organization_id = invitation.organization_id and a.user_id = invitation.issuer_id)
       or exists (select 1 from public.group_leaders l where l.group_id = invitation.group_id and l.user_id = invitation.issuer_id)
     ) then
    raise exception 'Invitation unavailable' using errcode = '22023';
  end if;

  insert into public.profiles (id, display_name)
  values (recipient, invitation.display_name) on conflict (id) do nothing;

  if invitation.group_id is null then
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
  else
    select e.* into target_event from public.event_groups g
      join public.events e on e.id=g.event_id
      where g.id=invitation.group_id and e.organization_id=invitation.organization_id and e.status='open'
      for share of e;
    standard_price := app_private.event_signup_price(target_event.id,target_event.default_price_cents);
    if standard_price is null then
      raise exception 'Registrations are closed' using errcode='22023';
    end if;
    lot := (app_private.event_lot_at(target_event.id,(statement_timestamp() at time zone 'America/Sao_Paulo')::date)).id;
    select l.id into responsible_leader
      from app_private.event_leader_roster r
      join public.congregation_leaders l on l.id=r.directory_leader_id and l.active and l.user_id=invitation.issuer_id
      join public.event_groups g on g.event_id=r.event_id and g.church_id=l.church_id
      join public.group_leaders gl on gl.group_id=g.id and gl.user_id=l.user_id
      where r.event_id=target_event.id and g.id=invitation.group_id;
    insert into public.registrations (event_id,group_id,participant_id,price_cents,pricing_lot_id,assigned_directory_leader_id)
    values (target_event.id,invitation.group_id,recipient,
      case when invitation.use_standard_price then standard_price else invitation.price_cents end,lot,responsible_leader);
  end if;

  update app_private.invitations set accepted_by = recipient where token_hash = invitation.token_hash;
  return case when invitation.group_id is null then 'leader' else 'participant' end;
end;
$$;

notify pgrst, 'reload schema';
commit;
