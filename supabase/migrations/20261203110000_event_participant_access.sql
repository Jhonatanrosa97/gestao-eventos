begin;

alter table public.events
  add column participant_portal_key text unique
    check (participant_portal_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$');

alter table public.registrations
  add column assigned_leader_id uuid references public.profiles(id);

create table app_private.event_participant_details (
  event_id uuid not null references public.events(id),
  participant_id uuid not null references public.profiles(id),
  declared_age integer not null check (declared_age between 0 and 120),
  primary key (event_id,participant_id)
);
revoke all on app_private.event_participant_details from public, anon, authenticated;

create function app_private.leads_registration(target_group uuid, assigned_leader uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select (assigned_leader is null or assigned_leader = auth.uid())
    and app_private.leads(target_group);
$$;
revoke all on function app_private.leads_registration(uuid,uuid) from public, anon, authenticated;
grant execute on function app_private.leads_registration(uuid,uuid) to authenticated;

alter policy read_registrations on public.registrations
  using ((select app_private.active_user()) and (
    participant_id = (select auth.uid()) or app_private.leads_registration(group_id,assigned_leader_id)
    or exists (select 1 from public.events e where e.id=event_id and app_private.administers(e.organization_id))
  ));

create or replace function app_private.manages_participant(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.registrations r join public.events e on e.id = r.event_id
    where r.participant_id = target
      and (app_private.leads_registration(r.group_id,r.assigned_leader_id) or app_private.administers(e.organization_id))
  );
$$;

create function app_private.participates_by_signup(target_event uuid,target_org uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select app_private.active_user()
    and not app_private.administers(target_org)
    and not exists (select 1 from public.organization_leaders l
      where l.organization_id=target_org and l.user_id=auth.uid())
    and not exists (select 1 from public.event_groups g where g.event_id=target_event and app_private.leads(g.id));
$$;
revoke all on function app_private.participates_by_signup(uuid,uuid) from public, anon, authenticated;

create function public.event_portal_is_open(p_key text) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists(select 1 from public.events e where e.participant_portal_key=p_key and e.status='open');
$$;
revoke all on function public.event_portal_is_open(text) from public, anon, authenticated;
grant execute on function public.event_portal_is_open(text) to anon, authenticated;

create function public.read_event_portal(p_key text)
returns table(event_id uuid,event_status text,declared_age integer,participant_form boolean,leader_name text,signup_price_cents integer)
language sql stable security definer set search_path = ''
as $$
  select e.id,e.status,d.declared_age,app_private.participates_by_signup(e.id,e.organization_id),
    coalesce(l.display_name,l.full_name,p.display_name),
    case when e.status='open' then e.default_price_cents end
  from public.events e
  left join app_private.event_participant_details d on d.event_id=e.id and d.participant_id=auth.uid()
  left join public.registrations r on r.event_id=e.id and r.participant_id=auth.uid()
  left join public.event_groups g on g.id=r.group_id
  left join public.profiles p on p.id=r.assigned_leader_id
  left join public.congregation_leaders l on l.church_id=g.church_id and l.user_id=p.id
  where e.participant_portal_key=p_key and app_private.active_user();
$$;

create function public.read_group_participant_ages(p_group uuid)
returns table(registration_id uuid,declared_age integer)
language sql stable security definer set search_path = ''
as $$
  select r.id,d.declared_age
  from public.registrations r
  join public.events e on e.id=r.event_id
  join app_private.event_participant_details d on d.event_id=r.event_id and d.participant_id=r.participant_id
  where r.group_id=p_group
    and (app_private.administers(e.organization_id) or app_private.leads_registration(r.group_id,r.assigned_leader_id));
$$;
revoke all on function public.read_group_participant_ages(uuid) from public, anon, authenticated;
grant execute on function public.read_group_participant_ages(uuid) to authenticated;

create function public.list_portal_leaders(p_key text)
returns table(church_id uuid,church_name text,group_id uuid,leader_id uuid,leader_name text)
language sql stable security definer set search_path = ''
as $$
  select c.id,c.name,g.id,gl.user_id,coalesce(cl.display_name,cl.full_name,p.display_name)
  from public.events e
  join public.organizations o on o.id=e.organization_id
  join public.event_groups g on g.event_id=e.id
  join public.churches c on c.id=g.church_id and c.organization_id=o.id and c.active
  join public.group_leaders gl on gl.group_id=g.id
  join public.profiles p on p.id=gl.user_id and p.active
  left join public.congregation_leaders cl on cl.church_id=c.id and cl.user_id=p.id and cl.active
  where e.participant_portal_key=p_key and e.status='open'
    and (o.denomination_id is null or cl.id is not null)
    and app_private.participates_by_signup(e.id,o.id)
  order by c.name,coalesce(cl.display_name,cl.full_name,p.display_name),gl.user_id;
$$;

create function public.save_portal_participant(
  p_key text, p_age integer, p_group uuid default null, p_leader uuid default null, p_expected_price integer default null
) returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  event_row public.events%rowtype;
  registration_id uuid;
begin
  if p_age is null or p_age not between 0 and 120
     or (p_group is null) <> (p_leader is null) then
    raise exception 'Invalid participant details' using errcode='22023';
  end if;

  select * into event_row from public.events where participant_portal_key=p_key for share;
  if not found or not app_private.participates_by_signup(event_row.id,event_row.organization_id) then
    raise exception 'Participant details unavailable' using errcode='42501';
  end if;

  if p_group is not null then
    if event_row.status <> 'open' then
      raise exception 'Registrations are closed' using errcode='22023';
    end if;
    if event_row.default_price_cents is distinct from p_expected_price then
      raise exception 'Registration price changed' using errcode='22023';
    end if;
    perform 1
      from public.event_groups g
      join public.churches c on c.id=g.church_id
      join public.group_leaders gl on gl.group_id=g.id
      join public.profiles p on p.id=gl.user_id
      where g.event_id=event_row.id and g.id=p_group and gl.user_id=p_leader and c.active and p.active
      for share of g,c,gl,p;
    if not found or not exists (
      select 1 from public.list_portal_leaders(p_key) l where l.group_id=p_group and l.leader_id=p_leader
    ) then
      raise exception 'Leader is unavailable for this event and congregation' using errcode='42501';
    end if;

    insert into public.registrations(event_id,group_id,participant_id,price_cents,assigned_leader_id)
      values (event_row.id,p_group,actor,event_row.default_price_cents,p_leader)
      on conflict (event_id,participant_id) do nothing
      returning id into registration_id;
    if registration_id is null then
      select id into registration_id from public.registrations
        where event_id=event_row.id and participant_id=actor and group_id=p_group and assigned_leader_id=p_leader;
      if registration_id is null then
        raise exception 'Participant already enrolled with a different assignment' using errcode='23505';
      end if;
    end if;
  end if;

  insert into app_private.event_participant_details(event_id,participant_id,declared_age)
    values (event_row.id,actor,p_age)
    on conflict (event_id,participant_id) do update set declared_age=excluded.declared_age;
  return registration_id;
end;
$$;

revoke all on function public.read_event_portal(text), public.list_portal_leaders(text),
  public.save_portal_participant(text,integer,uuid,uuid,integer) from public, anon, authenticated;
grant execute on function public.read_event_portal(text), public.list_portal_leaders(text),
  public.save_portal_participant(text,integer,uuid,uuid,integer) to authenticated;

-- Restrict write paths that execute with owner privileges as well as the read policies.

create or replace function public.review_payment(p_id uuid,p_decision text,p_reason text) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  item public.payment_submissions%rowtype;
  reason text := nullif(trim(p_reason),'');
begin
  if p_decision is null or p_decision not in ('confirmed','rejected')
     or (p_decision = 'rejected' and (reason is null or length(reason) > 500)) then
    raise exception 'Invalid payment decision' using errcode = '22023';
  end if;
  select * into item from public.payment_submissions where id = p_id for update;
  if not found or item.submitted_by = auth.uid() or not exists (
    select 1 from public.registrations r where r.id = item.registration_id and app_private.leads_registration(r.group_id,r.assigned_leader_id)
  ) then
    raise exception 'Payment review not allowed' using errcode = '42501';
  end if;

  if item.status = p_decision then return; end if;
  if item.status <> 'pending' then
    raise exception 'Payment is not pending' using errcode = '22023';
  end if;

  if p_decision = 'confirmed' then
    insert into public.confirmed_payments (submission_id,amount_cents,confirmed_by)
    values (p_id,item.amount_cents,auth.uid());
  end if;
  update public.payment_submissions
    set status = p_decision, reviewed_at = now(), reviewed_by = auth.uid(),
        rejection_reason = case when p_decision = 'rejected' then reason end
    where id = p_id;
  insert into app_private.payment_audit (submission_id,actor_id,action) values (p_id,auth.uid(),p_decision);
end;
$$;

create or replace function public.record_manual_payment(
  p_id uuid, p_registration_id uuid, p_amount_cents integer, p_paid_on date,
  p_method text, p_note text, p_acknowledged boolean
) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.payment_submissions%rowtype;
  cleaned_note text := nullif(trim(p_note),'');
begin
  if not exists (
    select 1 from public.registrations r where r.id = p_registration_id
      and r.participant_id <> actor and app_private.leads_registration(r.group_id,r.assigned_leader_id)
  ) then
    raise exception 'Manual payment not allowed' using errcode = '42501';
  end if;
  if p_acknowledged is distinct from true or p_id is null or p_amount_cents is null or p_amount_cents <= 0
     or p_paid_on is null or p_paid_on > (now() at time zone 'America/Sao_Paulo')::date
     or p_method is null or p_method not in ('pix','cash','transfer','other')
     or length(cleaned_note) > 500 then
    raise exception 'Invalid manual payment details' using errcode = '22023';
  end if;

  insert into public.payment_submissions (
    id,registration_id,submitted_by,amount_cents,paid_on,method,note,status,origin,reviewed_by,reviewed_at
  ) values (
    p_id,p_registration_id,actor,p_amount_cents,p_paid_on,p_method,cleaned_note,'confirmed','manual',actor,now()
  ) on conflict (id) do nothing returning * into item;
  if found then
    insert into public.confirmed_payments (submission_id,amount_cents,confirmed_by)
    values (p_id,p_amount_cents,actor);
    insert into app_private.payment_audit (submission_id,actor_id,action)
    values (p_id,actor,'manual_confirmed');
    return;
  end if;

  select * into item from public.payment_submissions where id = p_id;
  if item.origin is distinct from 'manual' or item.submitted_by is distinct from actor
     or item.registration_id is distinct from p_registration_id or item.amount_cents is distinct from p_amount_cents
     or item.paid_on is distinct from p_paid_on or item.method is distinct from p_method
     or item.note is distinct from cleaned_note then
    raise exception 'Manual payment not available' using errcode = '42501';
  end if;
end;
$$;

create or replace function public.reverse_payment(p_id uuid,p_reason text,p_acknowledged boolean) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.payment_submissions%rowtype;
  reason text := nullif(trim(p_reason),'');
begin
  if p_acknowledged is distinct from true or reason is null or length(reason) > 500 then
    raise exception 'Invalid reversal details' using errcode = '22023';
  end if;

  select * into item from public.payment_submissions where id = p_id for update;
  if not found or not exists (
    select 1 from public.registrations r where r.id = item.registration_id
      and r.participant_id <> actor and app_private.leads_registration(r.group_id,r.assigned_leader_id)
  ) then
    raise exception 'Payment reversal not allowed' using errcode = '42501';
  end if;
  if item.status = 'reversed' then return; end if;
  if item.status <> 'confirmed' then
    raise exception 'Only a confirmed payment can be reversed' using errcode = '22023';
  end if;

  update public.payment_submissions
  set status = 'reversed',reversed_at = now(),reversed_by = actor,reversal_reason = reason
  where id = p_id;
  insert into app_private.payment_audit (submission_id,actor_id,action)
  values (p_id,actor,'reversed');
end;
$$;

create or replace function public.change_registration_price(p_registration_id uuid,p_price_cents integer,p_reason text)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  item public.registrations%rowtype;
  reason text := nullif(trim(p_reason),'');
begin
  if p_price_cents is null or p_price_cents < 0 or reason is null or length(reason)>500 then
    raise exception 'Invalid registration price adjustment' using errcode='22023';
  end if;

  select * into item from public.registrations where id=p_registration_id for update;
  if not found or item.participant_id=actor or not exists (
    select 1 from public.events e where e.id=item.event_id
      and (app_private.administers(e.organization_id) or app_private.leads_registration(item.group_id,item.assigned_leader_id))
  ) then
    raise exception 'Registration adjustment not allowed' using errcode='42501';
  end if;
  if item.price_cents=p_price_cents then return; end if;

  update public.registrations set price_cents=p_price_cents where id=item.id;
  insert into app_private.registration_price_audit (registration_id,actor_id,previous_cents,new_cents,reason)
    values (item.id,actor,item.price_cents,p_price_cents,reason);
end;
$$;

commit;
