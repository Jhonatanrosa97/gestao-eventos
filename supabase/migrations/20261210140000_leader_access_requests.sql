begin;

create table app_private.leader_access_requests (
  user_id uuid primary key references auth.users(id),
  event_id uuid not null references public.events(id),
  requested_church_id uuid not null references public.churches(id),
  full_name text not null check(length(full_name) between 2 and 120),
  display_name text check(display_name is null or length(display_name) between 2 and 120),
  phone text not null check(phone ~ '^\+?[0-9]{10,15}$'),
  notes text check(length(notes)<=500),
  status text not null default 'pending' check(status in ('pending','approved','rejected','revoked')),
  directory_leader_id uuid references public.congregation_leaders(id),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create table app_private.leader_access_history (
  id bigint generated always as identity primary key,
  user_id uuid not null references app_private.leader_access_requests(user_id),
  actor_id uuid not null references public.profiles(id),
  action text not null check(action in ('approved','rejected','revoked')),
  church_id uuid references public.churches(id),
  recorded_at timestamptz not null default now()
);
alter table app_private.leader_access_requests enable row level security;
alter table app_private.leader_access_history enable row level security;
revoke all on app_private.leader_access_requests,app_private.leader_access_history from public,anon,authenticated;

create function public.list_leader_access_churches()
returns table(id uuid,name text)
language sql stable security definer set search_path=''
as $$
  select distinct c.id,c.name from public.churches c
  join public.congregation_leaders l on l.church_id=c.id and l.active
  join app_private.event_leader_roster r on r.directory_leader_id=l.id
  join public.events e on e.id=r.event_id and e.organization_id=c.organization_id
  where e.participant_portal_key='alta-frequencia-2027' and c.active
  order by c.name,c.id;
$$;

create function public.submit_leader_access_request(
  p_church_id uuid,p_full_name text,p_display_name text,p_phone text,p_notes text
) returns void language plpgsql security definer set search_path=''
as $$
declare
  actor uuid:=auth.uid();
  target_event uuid;
begin
  if not exists (select 1 from auth.users where id=actor and email_confirmed_at is not null) then
    raise exception 'Verified email required' using errcode='42501';
  end if;
  if exists (select 1 from public.profiles where id=actor and not active) then
    raise exception 'Account disabled' using errcode='42501';
  end if;
  select id into target_event from public.events where participant_portal_key='alta-frequencia-2027';
  if not exists (select 1 from public.list_leader_access_churches() c where c.id=p_church_id) then
    raise exception 'Congregation unavailable' using errcode='22023';
  end if;
  insert into app_private.leader_access_requests(user_id,event_id,requested_church_id,full_name,display_name,phone,notes)
  values(actor,target_event,p_church_id,trim(p_full_name),nullif(trim(p_display_name),''),
    app_private.retreat_phone(p_phone),nullif(trim(p_notes),''))
  on conflict(user_id) do nothing;
end;
$$;

create function public.read_my_leader_access_request()
returns table(status text,church_name text)
language sql stable security definer set search_path=''
as $$
  select r.status,c.name
  from app_private.leader_access_requests r
  left join public.congregation_leaders l on l.id=r.directory_leader_id
  join public.churches c on c.id=coalesce(l.church_id,r.requested_church_id)
  where r.user_id=auth.uid();
$$;

create function public.read_leader_access_requests()
returns table(user_id uuid,requested_church_id uuid,church_name text,full_name text,display_name text,
  phone text,notes text,email text,email_confirmed boolean,status text,created_at timestamptz,decided_at timestamptz,history jsonb)
language sql stable security definer set search_path=''
as $$
  select r.user_id,r.requested_church_id,c.name,r.full_name,r.display_name,r.phone,r.notes,
    u.email::text,u.email_confirmed_at is not null,r.status,r.created_at,r.decided_at,
    coalesce((select jsonb_agg(jsonb_build_object('action',h.action,'actor',p.display_name,
      'at',h.recorded_at,'church',hc.name) order by h.id)
      from app_private.leader_access_history h join public.profiles p on p.id=h.actor_id
      left join public.churches hc on hc.id=h.church_id where h.user_id=r.user_id),'[]'::jsonb)
  from app_private.leader_access_requests r
  join public.events e on e.id=r.event_id
  left join public.congregation_leaders l on l.id=r.directory_leader_id
  join public.churches c on c.id=coalesce(l.church_id,r.requested_church_id)
  join auth.users u on u.id=r.user_id
  where app_private.administers(e.organization_id)
  order by (r.status='pending') desc,r.created_at desc;
$$;

create function public.decide_leader_access_request(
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
  if not app_private.administers(target_event.organization_id) then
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
      select req.event_id,c.id,c.name from public.churches c where c.id=approved_church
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

revoke all on function public.list_leader_access_churches(),
 public.submit_leader_access_request(uuid,text,text,text,text),public.read_my_leader_access_request(),
 public.read_leader_access_requests(),public.decide_leader_access_request(uuid,text,uuid,uuid) from public,anon,authenticated;
grant execute on function public.list_leader_access_churches() to anon,authenticated;
grant execute on function public.submit_leader_access_request(uuid,text,text,text,text),
 public.read_my_leader_access_request(),public.read_leader_access_requests(),
 public.decide_leader_access_request(uuid,text,uuid,uuid) to authenticated;

create function public.read_my_event_leaders(p_event_id uuid)
returns table(group_id uuid,leader_name text)
language sql stable security definer set search_path=''
as $$
  select g.id,coalesce(l.display_name,l.full_name)
  from public.event_groups g
  join public.events e on e.id=g.event_id
  join public.congregation_leaders l on l.church_id=g.church_id and l.organization_id=e.organization_id
  join public.group_leaders a on a.group_id=g.id and a.user_id=l.user_id
  join public.profiles p on p.id=l.user_id and p.active
  where g.event_id=p_event_id and l.active
    and (app_private.leads(g.id) or app_private.administers(e.organization_id))
  order by g.id,2;
$$;

create function public.read_my_leader_name()
returns text language sql stable security definer set search_path=''
as $$
  select p.display_name from public.profiles p where p.id=auth.uid() and p.active
    and exists(select 1 from public.congregation_leaders l where l.user_id=p.id and l.active);
$$;

create function public.save_my_leader_name(p_display_name text)
returns void language plpgsql security definer set search_path=''
as $$
declare
  label text := trim(p_display_name);
begin
  if label is null or length(label) not between 2 and 120
    or not app_private.active_user()
    or not exists(select 1 from public.congregation_leaders l where l.user_id=auth.uid() and l.active) then
    raise exception 'Leader profile unavailable' using errcode='42501';
  end if;
  update public.profiles set display_name=label where id=auth.uid();
  update public.congregation_leaders set display_name=label where user_id=auth.uid() and active;
end;
$$;

revoke all on function public.read_my_event_leaders(uuid),public.read_my_leader_name(),
 public.save_my_leader_name(text) from public,anon,authenticated;
grant execute on function public.read_my_event_leaders(uuid),public.read_my_leader_name(),
 public.save_my_leader_name(text) to authenticated;

notify pgrst,'reload schema';
commit;
