begin;

CREATE OR REPLACE FUNCTION public.decide_leader_access_request(p_user_id uuid, p_action text, p_church_id uuid DEFAULT NULL::uuid, p_directory_leader_id uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  req app_private.leader_access_requests%rowtype;
  target_event public.events%rowtype;
  leader public.congregation_leaders%rowtype;
  approved_church uuid;
begin
  select * into req from app_private.leader_access_requests where user_id=p_user_id for update;
  if not found then raise exception 'Request unavailable' using errcode='42501'; end if;
  select * into target_event from public.events where id=req.event_id for share;
  if not app_private.administers(target_event.organization_id) or auth.uid() = p_user_id then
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
    -- Em rascunho, o vínculo e a lista do evento ficam preparados.
    -- O gatilho de abertura já cria os grupos quando o evento é liberado.
    if target_event.status = 'open' then
      insert into public.event_groups(event_id,church_id,name)
        select req.event_id,c.id,c.name from public.churches c where c.id=approved_church
        on conflict(event_id,church_id) do nothing;
      insert into public.group_leaders(group_id,user_id)
        select g.id,p_user_id from public.event_groups g where g.event_id=req.event_id and g.church_id=approved_church
        on conflict do nothing;
    end if;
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
$function$;

commit;
