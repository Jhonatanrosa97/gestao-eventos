begin;

create table app_private.event_leader_roster (
  event_id uuid not null references public.events(id),
  directory_leader_id uuid not null references public.congregation_leaders(id),
  primary key(event_id,directory_leader_id)
);

create table app_private.event_pricing_lots (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  starts_on date not null,
  price_cents integer not null check(price_cents>=0),
  pix_deposit_cents integer,
  balance_due_on date,
  credit_installments boolean not null default false,
  unique(event_id,starts_on),
  unique(event_id,id),
  check ((pix_deposit_cents is null)=(balance_due_on is null)),
  check (pix_deposit_cents between 1 and price_cents and balance_due_on>=starts_on)
);

revoke all on app_private.event_leader_roster,app_private.event_pricing_lots from public,anon,authenticated;

alter table public.registrations
  add column assigned_directory_leader_id uuid references public.congregation_leaders(id),
  add column pricing_lot_id uuid,
  add foreign key(event_id,pricing_lot_id) references app_private.event_pricing_lots(event_id,id),
  add check (assigned_leader_id is null or assigned_directory_leader_id is null);

alter table app_private.invitations add column use_standard_price boolean not null default false;

create function app_private.event_lot_at(target_event uuid, local_day date)
returns app_private.event_pricing_lots language sql stable security definer set search_path=''
as $$
  select l.* from app_private.event_pricing_lots l
    where l.event_id=target_event and l.starts_on<=local_day order by l.starts_on desc limit 1;
$$;

create function app_private.event_signup_price(target_event uuid, fallback integer)
returns integer language sql stable security definer set search_path=''
as $$
  select case when exists(select 1 from app_private.event_pricing_lots l where l.event_id=target_event)
    then (app_private.event_lot_at(target_event,(statement_timestamp() at time zone 'America/Sao_Paulo')::date)).price_cents
    else fallback end;
$$;

create function public.read_event_lots(p_key text)
returns table(lot_number integer,starts_on date,ends_on date,price_cents integer,pix_deposit_cents integer,
  balance_due_on date,credit_installments boolean,active_today boolean)
language sql stable security definer set search_path=''
as $$
  select (row_number() over w)::integer,l.starts_on,(lead(l.starts_on) over w) - 1,l.price_cents,
    l.pix_deposit_cents,l.balance_due_on,l.credit_installments,
    l.id=(app_private.event_lot_at(e.id,(statement_timestamp() at time zone 'America/Sao_Paulo')::date)).id
  from app_private.event_pricing_lots l join public.events e on e.id=l.event_id
  where e.participant_portal_key=p_key
  window w as (order by l.starts_on)
  order by l.starts_on;
$$;
revoke all on function public.read_event_lots(text) from public,anon,authenticated;
grant execute on function public.read_event_lots(text) to anon,authenticated;

create function public.read_prepared_event_roster(p_event uuid)
returns table(church_id uuid,church_name text,leader_name text,linked boolean)
language sql stable security definer set search_path=''
as $$
  select c.id,c.name,l.full_name,coalesce(p.active,false)
  from app_private.event_leader_roster r join public.events e on e.id=r.event_id
  join public.congregation_leaders l on l.id=r.directory_leader_id and l.organization_id=e.organization_id and l.active
  join public.churches c on c.id=l.church_id and c.active
  left join public.profiles p on p.id=l.user_id
  where e.id=p_event and app_private.administers(e.organization_id)
  order by c.name,l.full_name;
$$;
revoke all on function public.read_prepared_event_roster(uuid) from public,anon,authenticated;
grant execute on function public.read_prepared_event_roster(uuid) to authenticated;

create function app_private.prepare_open_event_roster() returns trigger
language plpgsql security definer set search_path=''
as $$
begin
  insert into public.event_groups(event_id,church_id,name)
  select distinct new.id,c.id,c.name
  from app_private.event_leader_roster r
  join public.congregation_leaders l on l.id=r.directory_leader_id and l.active and l.organization_id=new.organization_id
  join public.churches c on c.id=l.church_id and c.active
  where r.event_id=new.id
  on conflict (event_id,church_id) do nothing;

  insert into public.group_leaders(group_id,user_id)
  select g.id,l.user_id
  from app_private.event_leader_roster r
  join public.congregation_leaders l on l.id=r.directory_leader_id and l.active and l.organization_id=new.organization_id
  join public.churches c on c.id=l.church_id and c.active
  join public.event_groups g on g.event_id=new.id and g.church_id=c.id
  join public.profiles p on p.id=l.user_id and p.active
  where r.event_id=new.id
  on conflict do nothing;
  return new;
end;
$$;

create trigger prepare_open_event_roster after update of status on public.events for each row
  when (old.status is distinct from new.status and new.status='open')
  execute function app_private.prepare_open_event_roster();

create function app_private.sync_prepared_leader_account() returns trigger
language plpgsql security definer set search_path=''
as $$
begin
  if new.active and new.user_id is not null then
    insert into public.group_leaders(group_id,user_id)
    select g.id,p.id
    from app_private.event_leader_roster r
    join public.events e on e.id=r.event_id and e.status='open' and e.organization_id=new.organization_id
    join public.event_groups g on g.event_id=e.id and g.church_id=new.church_id
    join public.churches c on c.id=g.church_id and c.active
    join public.profiles p on p.id=new.user_id and p.active
    where r.directory_leader_id=new.id
    on conflict do nothing;
  end if;
  return new;
end;
$$;
create trigger sync_prepared_leader_account after update of user_id,active on public.congregation_leaders for each row
  execute function app_private.sync_prepared_leader_account();

revoke all on function app_private.prepare_open_event_roster(),app_private.sync_prepared_leader_account(),
  app_private.event_lot_at(uuid,date),app_private.event_signup_price(uuid,integer) from public,anon,authenticated;

create function app_private.leads_registration(target_group uuid, assigned_leader uuid, directory_leader uuid) returns boolean
language sql stable security definer set search_path=''
as $$
  select app_private.leads(target_group) and case when directory_leader is null
    then (assigned_leader is null or assigned_leader=auth.uid())
    else exists (
      select 1 from public.congregation_leaders l join public.event_groups g on g.church_id=l.church_id
      where l.id=directory_leader and l.active and l.user_id=auth.uid() and g.id=target_group
    ) end;
$$;
revoke all on function app_private.leads_registration(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function app_private.leads_registration(uuid,uuid,uuid) to authenticated;

alter policy read_registrations on public.registrations
  using ((select app_private.active_user()) and (
    participant_id = (select auth.uid()) or app_private.leads_registration(group_id,assigned_leader_id,assigned_directory_leader_id)
    or exists(select 1 from public.events e where e.id=event_id and app_private.administers(e.organization_id))
  ));

create or replace function public.list_portal_leaders(p_key text)
returns table(church_id uuid,church_name text,group_id uuid,leader_id uuid,leader_name text)
language sql stable security definer set search_path=''
as $$
  with available_event as (
    select e.id,e.organization_id,o.denomination_id from public.events e
    join public.organizations o on o.id=e.organization_id
    where e.participant_portal_key=p_key and e.status='open'
      and app_private.event_signup_price(e.id,e.default_price_cents) is not null
      and app_private.participates_by_signup(e.id,o.id)
  )
  select c.id,c.name,g.id,l.id,coalesce(l.display_name,l.full_name)
  from available_event e
  join app_private.event_leader_roster r on r.event_id=e.id
  join public.congregation_leaders l on l.id=r.directory_leader_id and l.organization_id=e.organization_id and l.active
  join public.churches c on c.id=l.church_id and c.active
  join public.event_groups g on g.event_id=e.id and g.church_id=c.id
  union all
  select c.id,c.name,g.id,gl.user_id,coalesce(cl.display_name,cl.full_name,p.display_name)
  from available_event e
  join public.event_groups g on g.event_id=e.id
  join public.churches c on c.id=g.church_id and c.organization_id=e.organization_id and c.active
  join public.group_leaders gl on gl.group_id=g.id
  join public.profiles p on p.id=gl.user_id and p.active
  left join public.congregation_leaders cl on cl.church_id=c.id and cl.user_id=p.id and cl.active
  where (e.denomination_id is null or cl.id is not null)
    and not exists(select 1 from app_private.event_leader_roster r where r.event_id=e.id)
  order by 2,5,4;
$$;

create or replace function public.event_portal_is_open(p_key text) returns boolean
language sql stable security definer set search_path=''
as $$
  select exists(select 1 from public.events e where e.participant_portal_key=p_key and e.status='open'
    and app_private.event_signup_price(e.id,e.default_price_cents) is not null);
$$;

create or replace function public.read_event_portal(p_key text)
returns table(event_id uuid,event_status text,declared_age integer,participant_form boolean,leader_name text,signup_price_cents integer)
language sql stable security definer set search_path=''
as $$
  select e.id,case when price.signup_price is null then 'draft' else e.status end,
    d.declared_age,app_private.participates_by_signup(e.id,e.organization_id),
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

create or replace function public.save_portal_participant(
  p_key text, p_age integer, p_group uuid default null, p_leader uuid default null, p_expected_price integer default null
) returns uuid language plpgsql security definer set search_path=''
as $$
declare
  actor uuid := auth.uid();
  event_row public.events%rowtype;
  registration_id uuid;
  directory_leader uuid;
  account_leader uuid;
  price integer;
  lot uuid;
begin
  if p_age is null or p_age not between 0 and 120 or (p_group is null) <> (p_leader is null) then
    raise exception 'Invalid participant details' using errcode='22023';
  end if;
  select * into event_row from public.events where participant_portal_key=p_key for share;
  if not found or not app_private.participates_by_signup(event_row.id,event_row.organization_id) then
    raise exception 'Participant details unavailable' using errcode='42501';
  end if;

  if p_group is not null then
    if event_row.status<>'open' then raise exception 'Registrations are closed' using errcode='22023'; end if;

    if exists(select 1 from app_private.event_leader_roster r where r.event_id=event_row.id) then
      select l.id into directory_leader
      from app_private.event_leader_roster r
      join public.congregation_leaders l on l.id=r.directory_leader_id and l.organization_id=event_row.organization_id and l.active
      join public.churches c on c.id=l.church_id and c.active
      join public.event_groups g on g.event_id=r.event_id and g.church_id=c.id
      where r.event_id=event_row.id and r.directory_leader_id=p_leader and g.id=p_group
      for share of l,c,g;
    else
      select gl.user_id into account_leader
      from public.event_groups g join public.churches c on c.id=g.church_id and c.active
      join public.group_leaders gl on gl.group_id=g.id
      join public.profiles p on p.id=gl.user_id and p.active
      where g.event_id=event_row.id and g.id=p_group and gl.user_id=p_leader
        and exists(select 1 from public.list_portal_leaders(p_key) l where l.group_id=p_group and l.leader_id=p_leader)
      for share of g,c,gl,p;
    end if;
    if directory_leader is null and account_leader is null then
      raise exception 'Leader is unavailable for this event and congregation' using errcode='42501';
    end if;

    select id into registration_id from public.registrations
    where event_id=event_row.id and participant_id=actor and group_id=p_group
      and assigned_leader_id is not distinct from account_leader and assigned_directory_leader_id is not distinct from directory_leader;
    if registration_id is null then
      price := app_private.event_signup_price(event_row.id,event_row.default_price_cents);
      if price is null or price is distinct from p_expected_price then
        raise exception 'Registration price changed or registrations have not opened' using errcode='22023';
      end if;
      lot := (app_private.event_lot_at(event_row.id,(statement_timestamp() at time zone 'America/Sao_Paulo')::date)).id;
      insert into public.registrations(event_id,group_id,participant_id,price_cents,assigned_leader_id,assigned_directory_leader_id,pricing_lot_id)
        values (event_row.id,p_group,actor,price,account_leader,directory_leader,lot)
        on conflict (event_id,participant_id) do nothing
        returning id into registration_id;
      if registration_id is null then
        select id into registration_id from public.registrations
        where event_id=event_row.id and participant_id=actor and group_id=p_group
          and assigned_leader_id is not distinct from account_leader and assigned_directory_leader_id is not distinct from directory_leader;
        if registration_id is null then
          raise exception 'Participant already enrolled with a different assignment' using errcode='23505';
        end if;
      end if;
    end if;
  end if;

  insert into app_private.event_participant_details(event_id,participant_id,declared_age)
    values (event_row.id,actor,p_age)
    on conflict (event_id,participant_id) do update set declared_age=excluded.declared_age;
  return registration_id;
end;
$$;

create function public.create_standard_price_invitation(
  p_email text,p_name text,p_organization_id uuid,p_group_id uuid
) returns text
language plpgsql security definer set search_path=''
as $$
declare
  token text;
  current_price integer;
begin
  select app_private.event_signup_price(e.id,e.default_price_cents) into current_price
  from public.event_groups g join public.events e on e.id=g.event_id
  where g.id=p_group_id and e.organization_id=p_organization_id and e.status='open';
  if current_price is null then raise exception 'Registrations unavailable' using errcode='22023'; end if;
  token := public.create_invitation(p_email,p_name,p_organization_id,p_group_id,current_price);
  update app_private.invitations set use_standard_price=true
  where token_hash=sha256(convert_to(token,'UTF8'));
  return token;
end;
$$;
revoke all on function public.create_standard_price_invitation(text,text,uuid,uuid) from public,anon,authenticated;
grant execute on function public.create_standard_price_invitation(text,text,uuid,uuid) to authenticated;

create or replace function app_private.manages_participant(target uuid) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.registrations r join public.events e on e.id = r.event_id
    where r.participant_id = target
      and (app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id) or app_private.administers(e.organization_id))
  );
$$;

create or replace function public.read_group_participant_ages(p_group uuid)
returns table(registration_id uuid,declared_age integer)
language sql stable security definer set search_path = ''
as $$
  select r.id,d.declared_age
  from public.registrations r
  join public.events e on e.id=r.event_id
  join app_private.event_participant_details d on d.event_id=r.event_id and d.participant_id=r.participant_id
  where r.group_id=p_group
    and (app_private.administers(e.organization_id) or app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id));
$$;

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
    select 1 from public.registrations r where r.id = item.registration_id and app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id)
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
      and r.participant_id <> actor and app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id)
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
      and r.participant_id <> actor and app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id)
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
      and (app_private.administers(e.organization_id) or app_private.leads_registration(item.group_id,item.assigned_leader_id,item.assigned_directory_leader_id))
  ) then
    raise exception 'Registration adjustment not allowed' using errcode='42501';
  end if;
  if item.price_cents=p_price_cents then return; end if;

  update public.registrations set price_cents=p_price_cents where id=item.id;
  insert into app_private.registration_price_audit (registration_id,actor_id,previous_cents,new_cents,reason)
    values (item.id,actor,item.price_cents,p_price_cents,reason);
end;
$$;

create or replace function public.accept_invitation(p_token text) returns text
language plpgsql security definer set search_path = ''
as $$
declare
  invitation app_private.invitations%rowtype;
  recipient uuid := auth.uid();
  recipient_email text;
  target_event public.events%rowtype;
  standard_price integer;
  lot uuid;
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
    select e.* into target_event from public.event_groups g
      join public.events e on e.id=g.event_id
      where g.id=invitation.group_id and e.organization_id=invitation.organization_id and e.status='open'
      for share of e;
    standard_price := app_private.event_signup_price(target_event.id,target_event.default_price_cents);
    if standard_price is null then
      raise exception 'Registrations are closed' using errcode='22023';
    end if;
    lot := (app_private.event_lot_at(target_event.id,(statement_timestamp() at time zone 'America/Sao_Paulo')::date)).id;
    insert into public.registrations (event_id,group_id,participant_id,price_cents,pricing_lot_id)
    values (target_event.id,invitation.group_id,recipient,
      case when invitation.use_standard_price then standard_price else invitation.price_cents end,lot);
  end if;

  update app_private.invitations set accepted_by = recipient where token_hash = invitation.token_hash;
  return case when invitation.group_id is null then 'leader' else 'participant' end;
end;
$$;

notify pgrst, 'reload schema';
commit;
