begin;

-- A leitura anônima é limitada à posse do token privado, somente enquanto o
-- convite individual estiver válido. Convites de participantes e o primeiro
-- acesso reservado da administração continuam nos fluxos existentes.
create function public.read_congregation_leader_invitation(p_token text)
returns table (status text, email text, church_name text)
language sql stable security definer set search_path=''
as $function$
  with candidate as (
    select i.email, c.name as church_name,
      case
        when i.revoked_at is not null or i.expires_at <= now() or not l.active or not c.active
          then 'unavailable'
        when i.accepted_by = auth.uid() and l.user_id = auth.uid() then 'accepted'
        when i.accepted_by is null and l.user_id is null
          and exists (
            select 1 from public.organization_admins a
            join public.profiles p on p.id = a.user_id and p.active
            where a.organization_id = i.organization_id and a.user_id = i.issuer_id
          )
          and not exists (
            select 1 from app_private.initial_administrator_claims reservation
            where reservation.directory_leader_id = l.id and reservation.claimed_at is null
          )
          then 'available'
        else 'unavailable'
      end as status
    from app_private.invitations i
    join public.congregation_leaders l on l.id = i.directory_leader_id and l.organization_id = i.organization_id
    join public.churches c on c.id = l.church_id and c.organization_id = i.organization_id
    where p_token ~ '^[a-f0-9]{64}$' and i.token_hash = sha256(convert_to(p_token,'UTF8'))
      and i.group_id is null and i.issuer_id is not null and i.email is not null
      and not i.email_on_first_access
  )
  select candidate.status,
    case when candidate.status = 'available' then candidate.email end,
    case when candidate.status = 'available' then candidate.church_name end
  from candidate;
$function$;

create function public.accept_congregation_leader_onboarding(p_token text)
returns text
language plpgsql security definer set search_path=''
as $function$
declare
  invite record;
  confirmed_address text;
begin
  -- Não confia no formulário, nos metadados do perfil ou na sessão do cliente
  -- para comprovar o destinatário ou definir a congregação.
  select lower(u.email) into confirmed_address
  from auth.users u where u.id = auth.uid() and u.email_confirmed_at is not null;
  if confirmed_address is null then
    raise exception 'Verified email required' using errcode='42501';
  end if;

  select * into invite from public.read_congregation_leader_invitation(p_token);
  if not found or invite.status = 'unavailable' then
    raise exception 'Leader invitation unavailable' using errcode='22023';
  end if;
  if invite.status = 'accepted' then
    return 'leader';
  end if;
  if invite.email is distinct from confirmed_address then
    raise exception 'Leader invitation unavailable' using errcode='42501';
  end if;

  perform public.complete_account_profile();
  -- O aceite existente revalida o token, o estado da congregação e o emissor
  -- sob bloqueio. Qualquer falha desfaz também a criação do perfil.
  return public.accept_invitation(p_token);
end;
$function$;

revoke all on function public.read_congregation_leader_invitation(text),
  public.accept_congregation_leader_onboarding(text) from public, anon, authenticated;
grant execute on function public.read_congregation_leader_invitation(text) to anon, authenticated;
grant execute on function public.accept_congregation_leader_onboarding(text) to authenticated;

notify pgrst, 'reload schema';
commit;
