begin;
set local lock_timeout='5s';

-- Datas completas no fuso America/Sao_Paulo. O fim, quando existe, é exclusivo.
alter table app_private.financial_lots alter column ends_at drop not null;
alter table app_private.financial_lots drop constraint financial_lots_check;
alter table app_private.financial_lots add constraint financial_lots_finite_bounds
  check (isfinite(starts_at) and (ends_at is null or (isfinite(ends_at) and starts_at < ends_at)));


create or replace function app_private.financial_lot_for(p_event uuid,p_time timestamptz)
returns app_private.financial_lots language sql stable security definer set search_path=''
as $$
  select l.* from app_private.financial_lots l where event_id=p_event
    and tstzrange(starts_at,ends_at,'[)') @> p_time order by starts_at desc limit 1;
$$;

create or replace function public.read_event_lots(p_key text)
returns table(lot_number integer,starts_on date,ends_on date,price_cents integer,pix_deposit_cents integer,
  balance_due_on date,credit_installments boolean,active_today boolean)
language sql stable security definer set search_path=''
as $$
  select row_number() over (order by l.starts_at)::integer,
    (l.starts_at at time zone 'America/Sao_Paulo')::date,
    ((l.ends_at-interval '1 microsecond') at time zone 'America/Sao_Paulo')::date,
    l.price_cents,l.official_deposit_cents,l.balance_due_on,l.credit_installments,
    e.status<>'closed' and (tstzrange(l.starts_at,l.ends_at,'[)') @> statement_timestamp())
  from public.events e
  join app_private.event_operation_releases s on s.event_id=e.id and s.calendar_published
  join app_private.financial_lots l on l.event_id=e.id
  where e.participant_portal_key=p_key
  order by l.starts_at;
$$;

create or replace function public.read_financial_lot_schedule(p_event uuid)
returns table(id uuid,name text,starts_at timestamptz,ends_at timestamptz,price_cents integer,
  official_deposit_cents integer,minimum_deposit_cents integer,notes text,status text,history jsonb,balance_due_on date,credit_installments boolean)
language sql stable security definer set search_path=''
as $$
  select l.id,l.name,l.starts_at,l.ends_at,l.price_cents,l.official_deposit_cents,l.minimum_deposit_cents,l.notes,
    case when e.status='closed' then 'encerrado'
      when statement_timestamp()<l.starts_at then 'programado'
      when tstzrange(l.starts_at,l.ends_at,'[)') @> statement_timestamp() then 'vigente'
      else 'encerrado' end,
    coalesce((select jsonb_agg(jsonb_build_object('at',a.recorded_at,'actor',p.display_name,
      'previous',a.previous_values,'current',a.new_values) order by a.id desc)
      from app_private.financial_lot_audit a join public.profiles p on p.id=a.actor_id
      where a.lot_id=l.id),'[]'::jsonb),l.balance_due_on,l.credit_installments
  from app_private.financial_lots l join public.events e on e.id=l.event_id
  where l.event_id=p_event and app_private.administers(e.organization_id)
  order by l.starts_at;
$$;

create or replace function public.save_financial_lot(p_event uuid,p_id uuid,p_name text,p_start timestamp,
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

  if start_time is null or not isfinite(start_time)
    or (end_time is not null and (not isfinite(end_time) or end_time<=start_time)) then
    raise exception 'Valid lot dates required' using errcode='22023';
  end if;

  -- Serializa a agenda durante a conferência de sobreposição.
  perform pg_advisory_xact_lock(hashtextextended('financial_lots:'||p_event::text,0));
  if p_id is not null then
    select * into prior from app_private.financial_lots where id=p_id and event_id=p_event;
    if not found then raise exception 'Lot unavailable' using errcode='22023'; end if;
  end if;
  if exists (select 1 from app_private.financial_lots l where l.event_id=p_event
      and l.id is distinct from p_id
      and tstzrange(l.starts_at,l.ends_at,'[)') && tstzrange(start_time,end_time,'[)')) then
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

create or replace function app_private.evaluate_financial_guarantee(p_registration uuid)
returns void language plpgsql security definer set search_path=''
as $$
declare
  registration public.registrations%rowtype;
  assigned app_private.financial_lots%rowtype;
  guarantee app_private.financial_price_guarantees%rowtype;
  candidate record;
begin
  select * into registration from public.registrations where id=p_registration for update;
  if not found or not registration.financial_lot_eligible then return; end if;
  select * into guarantee from app_private.financial_price_guarantees
    where registration_id=p_registration and status<>'cancelled';
  if found then
    if guarantee.status='guaranteed' and coalesce((select sum(p.amount_cents)
      from public.payment_submissions p where p.status='confirmed' and p.id=any(guarantee.payment_ids)),0)<guarantee.minimum_cents then
      update app_private.financial_price_guarantees set status='review' where id=guarantee.id;
      insert into app_private.financial_guarantee_history(guarantee_id,actor_id,action,reason)
        values(guarantee.id,auth.uid(),'review','Estorno reduziu a entrada comprovada abaixo do mínimo contratado.');
    end if;
    return;
  end if;

  if registration.initial_financial_lot_id is not null then
    select * into assigned from app_private.financial_lots where id=registration.initial_financial_lot_id;
    if assigned.minimum_deposit_cents is null then return; end if;
  elsif exists (select 1 from public.events e where e.id=registration.event_id
    and e.participant_portal_key='alta-frequencia-2027') then
    return;
  end if;

  -- Nos cadastros com lote atribuído, somente Pix comprovados dentro do próprio lote
  -- entram na garantia. A confirmação financeira pode ocorrer depois da data efetiva.
  with accumulated as (
    select ev.effective_at,p.id,sum(p.amount_cents) over chronological as total,
      array_agg(p.id) over chronological as payment_ids
    from public.payment_submissions p join app_private.financial_payment_evidence ev on ev.submission_id=p.id
    where p.registration_id=p_registration and p.status='confirmed'
      and (assigned.id is null or (p.method='pix'
        and tstzrange(assigned.starts_at,assigned.ends_at,'[)') @> ev.effective_at))
    window chronological as(order by ev.effective_at,p.id rows between unbounded preceding and current row)
  )
  select l.id,l.price_cents,l.minimum_deposit_cents,a.effective_at,a.payment_ids into candidate
  from accumulated a cross join lateral app_private.financial_lot_for(registration.event_id,a.effective_at) l
  where a.total>=l.minimum_deposit_cents and (assigned.id is null or l.id=assigned.id)
  order by a.effective_at,a.id limit 1;
  if not found then return; end if;

  insert into app_private.financial_price_guarantees(registration_id,lot_id,price_cents,minimum_cents,
    previous_price_cents,effective_at,payment_ids,validated_by,origin)
  values(p_registration,candidate.id,case when assigned.id is null then candidate.price_cents else registration.price_cents end,
    candidate.minimum_deposit_cents,
    registration.price_cents,candidate.effective_at,candidate.payment_ids,auth.uid(),'automatic') returning * into guarantee;
  -- O preço dos cadastros com lote atribuído permanece aquele da inscrição.
  if assigned.id is null then
    update public.registrations set price_cents=candidate.price_cents where id=p_registration;
  end if;
  insert into app_private.financial_guarantee_history(guarantee_id,actor_id,action,reason)
    values(guarantee.id,auth.uid(),'guaranteed',case when assigned.id is null
      then 'Entrada mínima atingida com pagamentos confirmados.'
      else 'Entrada mínima atingida com Pix confirmados dentro do lote atribuído.' end);
end;
$$;

create or replace function app_private.guard_financial_credit()
returns trigger language plpgsql security definer set search_path=''
as $$
declare
  payment public.payment_submissions%rowtype;
  registration public.registrations%rowtype;
  lot app_private.financial_lots%rowtype;
  price_limit integer;
  total bigint;
begin
  select * into payment from public.payment_submissions where id=new.submission_id;
  select * into registration from public.registrations where id=payment.registration_id for update;
  if payment.origin='manual' and not exists(select 1 from app_private.financial_allocations a
    where a.submission_id=payment.id) and exists(select 1 from app_private.financial_lots l where l.event_id=registration.event_id) then
    raise exception 'Use independent financial review' using errcode='42501';
  end if;
  if not registration.financial_lot_eligible then return new; end if;
  price_limit:=registration.price_cents;
  if registration.initial_financial_lot_id is null and not exists (
    select 1 from public.events e where e.id=registration.event_id and e.participant_portal_key='alta-frequencia-2027'
  ) then
    select * into lot from app_private.financial_lot_for(registration.event_id,statement_timestamp());
    select g.price_cents into price_limit from app_private.financial_price_guarantees g
      where g.registration_id=registration.id and g.status<>'cancelled';
    price_limit:=coalesce(price_limit,lot.price_cents,registration.price_cents);
  end if;
  select coalesce(sum(c.amount_cents),0) into total from public.confirmed_payments c
    join public.payment_submissions p on p.id=c.submission_id where p.registration_id=registration.id and p.status<>'reversed';
  if total+new.amount_cents>price_limit then raise exception 'Credit exceeds balance' using errcode='22023'; end if;
  if payment.origin='participant' and not exists(select 1 from app_private.financial_payment_evidence ev
    where ev.submission_id=payment.id) then
    raise exception 'Verified payment evidence is required' using errcode='42501';
  end if;
  return new;
end;
$$;

create or replace function public.read_registration_lot(p_registration uuid)
returns table(status text,lot_name text,price_cents integer,minimum_cents integer,effective_at timestamptz)
language sql stable security definer set search_path=''
as $$
  select case when ga.id is not null then ga.status when not r.financial_lot_eligible
    or (assigned.id is null and e.participant_portal_key='alta-frequencia-2027') then 'legacy'
    when assigned.id is not null then case when assigned.minimum_deposit_cents is null then 'assigned' else 'awaiting_deposit' end
    when live.id is null then 'unavailable' else 'provisional' end,
    coalesce(locked.name,assigned.name,live.name),
    case when ga.id is not null or not r.financial_lot_eligible or assigned.id is not null
      or e.participant_portal_key='alta-frequencia-2027' then r.price_cents else live.price_cents end,
    coalesce(ga.minimum_cents,assigned.minimum_deposit_cents,live.minimum_deposit_cents),ga.effective_at
  from public.registrations r
  join public.events e on e.id=r.event_id
  left join app_private.financial_price_guarantees ga on ga.registration_id=r.id and ga.status<>'cancelled'
  left join app_private.financial_lots locked on locked.id=ga.lot_id
  left join app_private.financial_lots assigned on assigned.id=r.initial_financial_lot_id
  left join lateral app_private.financial_lot_for(r.event_id,statement_timestamp()) live
    on r.financial_lot_eligible and assigned.id is null and e.participant_portal_key is distinct from 'alta-frequencia-2027'
  where r.id=p_registration and (r.participant_id=auth.uid() or app_private.administers(e.organization_id)
    or app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id));
$$;

create or replace function public.grant_price_exception(p_registration uuid,p_lot uuid,p_minimum integer,p_reason text)
returns void language plpgsql security definer set search_path=''
as $$
declare
  entry public.registrations%rowtype;
  lot app_private.financial_lots%rowtype;
  proof record;
  guarantee_id uuid;
  reason text:=nullif(trim(p_reason),'');
begin
  select r.* into entry from public.registrations r join public.events e on e.id=r.event_id
    where r.id=p_registration and app_private.administers(e.organization_id) for update of r;
  if not found then raise exception 'Administrator required' using errcode='42501'; end if;
  select * into lot from app_private.financial_lots where id=p_lot and event_id=entry.event_id;
  if not found or not entry.financial_lot_eligible or entry.initial_financial_lot_id is not null
    or exists (select 1 from public.events e where e.id=entry.event_id and e.participant_portal_key='alta-frequencia-2027')
    or lot.minimum_deposit_cents is null or reason is null or p_minimum is null or
    p_minimum<1 or p_minimum>=lot.minimum_deposit_cents then
    raise exception 'Valid lot, lower minimum and justification required' using errcode='22023';
  end if;
  select array_agg(p.id order by ev.effective_at,p.id) as payment_ids,max(ev.effective_at) as effective_at,
    sum(p.amount_cents) as total into proof
    from public.payment_submissions p join app_private.financial_payment_evidence ev on ev.submission_id=p.id
    where p.registration_id=entry.id and p.status='confirmed' and (lot.ends_at is null or ev.effective_at<lot.ends_at);
  if coalesce(proof.total,0)<p_minimum then raise exception 'Verified entry is insufficient' using errcode='22023'; end if;
  insert into app_private.financial_price_guarantees(registration_id,lot_id,price_cents,minimum_cents,previous_price_cents,
    effective_at,payment_ids,validated_by,origin)
    values(entry.id,lot.id,lot.price_cents,p_minimum,entry.price_cents,greatest(proof.effective_at,lot.starts_at),
      proof.payment_ids,auth.uid(),'exception') returning id into guarantee_id;
  update public.registrations set price_cents=lot.price_cents where id=entry.id;
  insert into app_private.financial_guarantee_history(guarantee_id,actor_id,action,reason)
    values(guarantee_id,auth.uid(),'exception',reason);
end;
$$;

-- O prazo é acompanhado pela data efetiva comprovada. Atraso não altera o preço.
create function app_private.financial_balance_deadline_status(
  p_registration uuid,p_due_on date,p_price integer,p_as_of timestamptz
) returns text language sql stable set search_path='' as $$
  with deadline as (
    select (p_due_on+1)::timestamp at time zone 'America/Sao_Paulo' as cutoff
  ), paid as (
    select coalesce(sum(c.amount_cents) filter (where ev.effective_at<d.cutoff),0) as on_time,
      coalesce(sum(c.amount_cents),0) as total
    from public.payment_submissions p
    join public.confirmed_payments c on c.submission_id=p.id
    join app_private.financial_payment_evidence ev on ev.submission_id=p.id
    cross join deadline d
    where p.registration_id=p_registration and p.status='confirmed' and ev.effective_at<=p_as_of
  )
  select case when p_due_on is null then null
    when paid.on_time>=p_price then 'settled_on_time'
    when p_as_of<d.cutoff then 'due'
    when paid.total>=p_price then 'settled_late'
    else 'overdue' end
  from deadline d cross join paid;
$$;
revoke all on function app_private.financial_balance_deadline_status(uuid,date,integer,timestamptz)
  from public,anon,authenticated;

drop function public.read_guarantee_panel(uuid);

create function public.read_guarantee_panel(p_event uuid)
returns table(registration_id uuid,participant text,congregation text,status text,price_cents integer,lot_name text,
  confirmed_cents bigint,history jsonb,balance_due_on date,balance_deadline_status text)
language sql stable security definer set search_path=''
as $$
  select r.id,p.display_name,coalesce(c.name,g.name),
    coalesce(gu.status,case when assigned.id is null then
      case when e.participant_portal_key='alta-frequencia-2027' then 'legacy' else 'provisional' end
      when assigned.minimum_deposit_cents is null then 'assigned' else 'awaiting_deposit' end),
    case when assigned.id is not null or e.participant_portal_key='alta-frequencia-2027'
      then r.price_cents else coalesce(gu.price_cents,live.price_cents) end,
    coalesce(l.name,assigned.name,live.name),b.confirmed_cents,
    coalesce((select jsonb_agg(jsonb_build_object('action',h.action,'reason',h.reason,'at',h.recorded_at,
        'actor',operator.display_name) order by h.id desc)
      from app_private.financial_guarantee_history h
      join app_private.financial_price_guarantees past on past.id=h.guarantee_id
      join public.profiles operator on operator.id=h.actor_id where past.registration_id=r.id),'[]'::jsonb),assigned.balance_due_on,
    case when assigned.balance_due_on is not null and gu.id is not null
      then app_private.financial_balance_deadline_status(r.id,assigned.balance_due_on,r.price_cents,statement_timestamp()) end
  from public.registrations r
  join public.events e on e.id=r.event_id
  join public.profiles p on p.id=r.participant_id
  join public.event_groups g on g.id=r.group_id
  left join public.churches c on c.id=g.church_id
  join public.registration_balances b on b.registration_id=r.id
  left join app_private.financial_price_guarantees gu on gu.registration_id=r.id and gu.status<>'cancelled'
  left join app_private.financial_lots l on l.id=gu.lot_id
  left join app_private.financial_lots assigned on assigned.id=r.initial_financial_lot_id
  left join lateral app_private.financial_lot_for(e.id,statement_timestamp()) live on assigned.id is null and e.participant_portal_key is distinct from 'alta-frequencia-2027'
  where r.event_id=p_event and r.financial_lot_eligible and app_private.administers(e.organization_id)
  order by (gu.status='review') desc nulls last,p.display_name,r.id;
$$;

revoke all on function public.read_guarantee_panel(uuid) from public,anon,authenticated;
grant execute on function public.read_guarantee_panel(uuid) to authenticated;

notify pgrst,'reload schema';
commit;
