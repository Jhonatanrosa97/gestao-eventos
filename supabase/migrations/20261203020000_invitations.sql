begin;

create table app_private.invitations (
  token_hash bytea primary key,
  email text not null,
  display_name text not null,
  organization_id uuid not null references public.organizations(id),
  group_id uuid references public.event_groups(id),
  price_cents integer check (price_cents >= 0),
  issuer_id uuid not null references public.profiles(id),
  expires_at timestamptz not null,
  accepted_by uuid references public.profiles(id),
  check ((group_id is null) = (price_cents is null))
);
revoke all on app_private.invitations from public, anon, authenticated;

create function public.create_invitation(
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

  if p_group_id is null then
    if not app_private.administers(p_organization_id) then
      raise exception 'Invitation not allowed' using errcode = '42501';
    end if;
  elsif not exists (
    select 1 from public.event_groups g join public.events e on e.id = g.event_id
    where g.id = p_group_id and e.organization_id = p_organization_id
      and (app_private.administers(e.organization_id) or app_private.leads(g.id))
  ) then
    raise exception 'Invitation not allowed' using errcode = '42501';
  end if;

  token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into app_private.invitations (token_hash, email, display_name, organization_id,
    group_id, price_cents, issuer_id, expires_at)
  values (sha256(convert_to(token,'UTF8')), email, display_name, p_organization_id,
    p_group_id, p_price_cents, auth.uid(), now() + interval '7 days');
  return token;
end;
$$;

create function public.accept_invitation(p_token text) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  invitation app_private.invitations%rowtype;
  recipient uuid := auth.uid();
  recipient_email text;
  target_event uuid;
begin
  if recipient is null or p_token is null or p_token !~ '^[a-f0-9]{64}$' then
    raise exception 'Invitation unavailable' using errcode = '22023';
  end if;

  select lower(u.email) into recipient_email from auth.users u
  where u.id = recipient and u.email_confirmed_at is not null;
  select * into invitation from app_private.invitations i
  where i.token_hash = sha256(convert_to(p_token,'UTF8')) for update;
  if not found or recipient_email is distinct from invitation.email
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
  else
    select g.event_id into target_event from public.event_groups g
      join public.events e on e.id = g.event_id
      where g.id = invitation.group_id and e.organization_id = invitation.organization_id;
    insert into public.registrations (event_id, group_id, participant_id, price_cents)
    values (target_event, invitation.group_id, recipient, invitation.price_cents);
  end if;

  update app_private.invitations set accepted_by = recipient where token_hash = invitation.token_hash;
  return case when invitation.group_id is null then 'leader' else 'participant' end;
end;
$$;

revoke all on function public.create_invitation(text,text,uuid,uuid,integer),
  public.accept_invitation(text) from public, anon, authenticated;
grant execute on function public.create_invitation(text,text,uuid,uuid,integer),
  public.accept_invitation(text) to authenticated;

create policy read_own_leader_eligibility on public.organization_leaders for select to authenticated
  using (user_id = (select auth.uid()) and (select app_private.active_user()));

create function app_private.manages_participant(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.registrations r join public.events e on e.id = r.event_id
    where r.participant_id = target
      and (app_private.leads(r.group_id) or app_private.administers(e.organization_id))
  );
$$;
revoke all on function app_private.manages_participant(uuid) from public, anon, authenticated;
grant execute on function app_private.manages_participant(uuid) to authenticated;
create policy read_managed_participant_profiles on public.profiles for select to authenticated
  using (app_private.manages_participant(id));

commit;
