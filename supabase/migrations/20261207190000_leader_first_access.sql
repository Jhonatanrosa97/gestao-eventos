begin;

alter table app_private.invitations alter column email drop not null,
  add column email_on_first_access boolean not null default false,
  alter column issuer_id drop not null;
alter table app_private.invitations add constraint operator_invitation_requires_reserved_email
  check (issuer_id is not null or (email_on_first_access and email is not null));
alter table app_private.invitations add constraint invitation_email_or_directory_leader
  check ((email is not null or email_on_first_access)
    and (not email_on_first_access or directory_leader_id is not null));

create function public.create_leader_first_access(p_directory_leader_id uuid)
returns text language plpgsql security definer set search_path=''
as $$
declare
  leader public.congregation_leaders%rowtype;
  token text := replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','');
begin
  select * into leader from public.congregation_leaders where id=p_directory_leader_id for update;
  if not found or not app_private.administers(leader.organization_id)
    or not leader.active or leader.user_id is not null
    or not exists(select 1 from public.churches where id=leader.church_id and active) then
    raise exception 'Leader invitation unavailable' using errcode='42501';
  end if;
  update app_private.invitations set revoked_at=now()
    where directory_leader_id=leader.id and accepted_by is null and revoked_at is null;
  insert into app_private.invitations(token_hash,display_name,organization_id,issuer_id,expires_at,directory_leader_id,email_on_first_access)
  values(sha256(convert_to(token,'UTF8')),leader.full_name,leader.organization_id,auth.uid(),now()+interval '7 days',leader.id,true);
  return token;
end;
$$;

-- Only the project operator can issue the initial administrator link.
create function app_private.issue_reserved_admin_first_access(p_directory_leader_id uuid)
returns text language plpgsql security definer set search_path=''
as $$
declare
  reservation app_private.initial_administrator_claims%rowtype;
  leader public.congregation_leaders%rowtype;
  token text := replace(gen_random_uuid()::text || gen_random_uuid()::text,'-','');
begin
  select * into reservation from app_private.initial_administrator_claims
    where directory_leader_id=p_directory_leader_id and claimed_by is null for update;
  if not found or exists (
    select 1 from public.organization_admins where organization_id=reservation.organization_id
  ) then
    raise exception 'Initial administrator invitation unavailable' using errcode='42501';
  end if;
  select * into leader from public.congregation_leaders
    where id=p_directory_leader_id and organization_id=reservation.organization_id
      and active and user_id is null for update;
  if not found then
    raise exception 'Initial administrator invitation unavailable' using errcode='42501';
  end if;
  update app_private.invitations set revoked_at=now()
    where directory_leader_id=leader.id and accepted_by is null and revoked_at is null;
  insert into app_private.invitations(token_hash,email,display_name,organization_id,expires_at,directory_leader_id,email_on_first_access)
  values(sha256(convert_to(token,'UTF8')),reservation.email,leader.full_name,leader.organization_id,now()+interval '7 days',leader.id,true);
  return token;
end;
$$;
revoke all on function app_private.issue_reserved_admin_first_access(uuid) from public,anon,authenticated;

create function public.is_leader_first_access(p_token text)
returns boolean language sql stable security definer set search_path=''
as $$
  select exists (
    select 1 from app_private.invitations i
    join public.congregation_leaders l on l.id=i.directory_leader_id
    where p_token ~ '^[a-f0-9]{64}$' and i.token_hash=sha256(convert_to(p_token,'UTF8'))
      and i.email_on_first_access and i.revoked_at is null and i.expires_at>now() and l.active
      and (((i.email is null or i.issuer_id is null) and i.accepted_by is null and l.user_id is null)
        or (i.accepted_by=auth.uid() and l.user_id=auth.uid()))
  );
$$;

create function public.read_leader_first_access(p_token text)
returns table(leader_name text,church_name text)
language sql stable security definer set search_path=''
as $$
  select l.full_name,c.name
  from app_private.invitations i
  join public.congregation_leaders l on l.id=i.directory_leader_id
  join public.churches c on c.id=l.church_id and c.active
  where i.token_hash=sha256(convert_to(p_token,'UTF8'))
    and public.is_leader_first_access(p_token);
$$;

create function public.accept_leader_first_access(p_token text)
returns text language plpgsql security definer set search_path=''
as $$
declare
  actor uuid := auth.uid();
  verified_email text;
  invitation app_private.invitations%rowtype;
  key_hash bytea := sha256(convert_to(p_token,'UTF8'));
begin
  if p_token is null or p_token !~ '^[a-f0-9]{64}$' then
    raise exception 'Leader invitation unavailable' using errcode='22023';
  end if;
  select lower(email) into verified_email from auth.users
    where id=actor and email_confirmed_at is not null;
  if verified_email is null then
    raise exception 'Verified email required' using errcode='42501';
  end if;
  select * into invitation from app_private.invitations
    where token_hash=key_hash and email_on_first_access;
  if not found then
    raise exception 'Leader invitation unavailable' using errcode='22023';
  end if;
  if invitation.issuer_id is null then
    if invitation.email<>verified_email then
      raise exception 'Leader invitation unavailable' using errcode='42501';
    end if;
    perform 1 from app_private.initial_administrator_claims
      where organization_id=invitation.organization_id for update;
    perform 1 from public.organizations where id=invitation.organization_id for update;
    perform 1 from public.congregation_leaders where id=invitation.directory_leader_id for update;
    select * into invitation from app_private.invitations where token_hash=key_hash for update;
    if invitation.revoked_at is not null or invitation.expires_at<=now()
      or (invitation.accepted_by is not null and invitation.accepted_by<>actor) then
      raise exception 'Leader invitation unavailable' using errcode='22023';
    end if;
    perform public.complete_account_profile();
    if not exists (
      select 1 from public.organization_admins a join public.congregation_leaders l
        on l.organization_id=a.organization_id and l.user_id=a.user_id and l.active
      where a.organization_id=invitation.organization_id and a.user_id=actor
        and l.id=invitation.directory_leader_id
    ) then
      raise exception 'Initial administrator invitation unavailable' using errcode='42501';
    end if;
    update app_private.invitations set accepted_by=actor where token_hash=key_hash;
    return 'leader';
  end if;
  perform 1 from public.congregation_leaders where id=invitation.directory_leader_id for update;
  if exists (
    select 1 from app_private.initial_administrator_claims where directory_leader_id=invitation.directory_leader_id
      and email<>verified_email
  ) then
    raise exception 'Leader invitation unavailable' using errcode='42501';
  end if;
  update app_private.invitations set email=verified_email
    where token_hash=key_hash and email is null and accepted_by is null
      and expires_at>now() and revoked_at is null;
  return public.accept_invitation(p_token);
end;
$$;

revoke all on function public.create_leader_first_access(uuid),
  public.is_leader_first_access(text),public.read_leader_first_access(text),public.accept_leader_first_access(text)
  from public,anon,authenticated;
grant execute on function public.create_leader_first_access(uuid),public.accept_leader_first_access(text) to authenticated;
grant execute on function public.is_leader_first_access(text),public.read_leader_first_access(text) to anon,authenticated;
notify pgrst, 'reload schema';
commit;
