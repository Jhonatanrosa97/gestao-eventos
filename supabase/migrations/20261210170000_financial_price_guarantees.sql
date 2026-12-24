begin;

alter table public.registrations add column financial_lot_eligible boolean not null default false;

create table app_private.financial_payment_evidence (
  submission_id uuid primary key references public.payment_submissions(id),
  effective_at timestamptz not null,
  validated_by uuid not null references public.profiles(id),
  justification text not null check (length(justification) between 1 and 500),
  destination text not null check(destination in ('congregation','organization'))
);
create table app_private.financial_price_guarantees (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid not null references public.registrations(id),
  lot_id uuid not null references app_private.financial_lots(id),
  price_cents integer not null,
  minimum_cents integer not null,
  previous_price_cents integer not null,
  effective_at timestamptz not null,
  payment_ids uuid[] not null,
  validated_by uuid not null references public.profiles(id),
  origin text not null check(origin in ('automatic','exception')),
  status text not null default 'guaranteed' check(status in ('guaranteed','review','cancelled')),
  created_at timestamptz not null default now()
);
create unique index financial_current_guarantee_idx on app_private.financial_price_guarantees(registration_id)
  where status<>'cancelled';
create table app_private.financial_guarantee_history (
  id bigint generated always as identity primary key,
  guarantee_id uuid not null references app_private.financial_price_guarantees(id),
  actor_id uuid not null references public.profiles(id),
  action text not null,
  reason text not null check(length(reason) between 1 and 500),
  recorded_at timestamptz not null default now()
);
alter table app_private.financial_payment_evidence enable row level security;
alter table app_private.financial_price_guarantees enable row level security;
alter table app_private.financial_guarantee_history enable row level security;
revoke all on app_private.financial_payment_evidence,app_private.financial_price_guarantees,
 app_private.financial_guarantee_history from public,anon,authenticated;

create function app_private.financial_lot_for(p_event uuid,p_time timestamptz)
returns app_private.financial_lots language sql stable security definer set search_path=''
as $$
  select l.* from app_private.financial_lots l where event_id=p_event
    and starts_at<=p_time and p_time<ends_at order by starts_at desc limit 1;
$$;

create function app_private.mark_financial_lot_eligibility()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
  new.financial_lot_eligible := exists(select 1 from app_private.financial_lots l where l.event_id=new.event_id);
  return new;
end;
$$;
create trigger mark_financial_lot_eligibility before insert on public.registrations
  for each row execute function app_private.mark_financial_lot_eligibility();

create function app_private.evaluate_financial_guarantee(p_registration uuid)
returns void language plpgsql security definer set search_path=''
as $$
declare
  registration public.registrations%rowtype;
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

  with accumulated as (
    select ev.effective_at,p.id,sum(p.amount_cents) over chronological as total,
      array_agg(p.id) over chronological as payment_ids
    from public.payment_submissions p join app_private.financial_payment_evidence ev on ev.submission_id=p.id
    where p.registration_id=p_registration and p.status='confirmed'
    window chronological as(order by ev.effective_at,p.id rows between unbounded preceding and current row)
  )
  select l.id,l.price_cents,l.minimum_deposit_cents,a.effective_at,a.payment_ids into candidate
  from accumulated a cross join lateral app_private.financial_lot_for(registration.event_id,a.effective_at) l
  where a.total>=l.minimum_deposit_cents order by a.effective_at,a.id limit 1;
  if not found then return; end if;

  insert into app_private.financial_price_guarantees(registration_id,lot_id,price_cents,minimum_cents,
    previous_price_cents,effective_at,payment_ids,validated_by,origin)
  values(p_registration,candidate.id,candidate.price_cents,candidate.minimum_deposit_cents,
    registration.price_cents,candidate.effective_at,candidate.payment_ids,auth.uid(),'automatic') returning * into guarantee;
  update public.registrations set price_cents=candidate.price_cents where id=p_registration;
  insert into app_private.financial_guarantee_history(guarantee_id,actor_id,action,reason)
    values(guarantee.id,auth.uid(),'guaranteed','Entrada mínima atingida com pagamentos confirmados.');
end;
$$;

create function app_private.evaluate_operation_guarantees()
returns trigger language plpgsql security definer set search_path=''
as $$
declare allocation record;
begin
  if new.kind<>'payment' or old.status=new.status or new.status not in ('confirmed','reversed') then return new; end if;
  for allocation in select * from app_private.financial_allocations where operation_id=new.id order by registration_id loop
    if new.status='confirmed' then
      insert into app_private.financial_payment_evidence(submission_id,effective_at,validated_by,justification,destination)
      select allocation.submission_id,new.effective_at,auth.uid(),h.reason,new.destination
      from app_private.financial_operation_history h
      where h.operation_id=new.id and h.action='confirmed' order by h.id desc limit 1;
      if not found then raise exception 'Financial validation history required'; end if;
    end if;
    perform app_private.evaluate_financial_guarantee(allocation.registration_id);
  end loop;
  return new;
end;
$$;

-- The operation review writes its audit row after the status update. Evaluate at transaction end.
create constraint trigger evaluate_operation_guarantees after update on app_private.financial_operations
  deferrable initially deferred for each row execute function app_private.evaluate_operation_guarantees();

create function public.read_registration_lot(p_registration uuid)
returns table(status text,lot_name text,price_cents integer,minimum_cents integer,effective_at timestamptz)
language sql stable security definer set search_path=''
as $$
  select case when ga.id is not null then ga.status when not r.financial_lot_eligible then 'legacy'
    when live.id is null then 'unavailable' else 'provisional' end,
    coalesce(locked.name,live.name),
    case when ga.id is not null or not r.financial_lot_eligible then r.price_cents else live.price_cents end,
    coalesce(ga.minimum_cents,live.minimum_deposit_cents),ga.effective_at
  from public.registrations r
  join public.events e on e.id=r.event_id
  left join app_private.financial_price_guarantees ga on ga.registration_id=r.id and ga.status<>'cancelled'
  left join app_private.financial_lots locked on locked.id=ga.lot_id
  left join lateral app_private.financial_lot_for(r.event_id,statement_timestamp()) live on r.financial_lot_eligible
  where r.id=p_registration and (r.participant_id=auth.uid() or app_private.administers(e.organization_id)
    or app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id));
$$;

create function public.decide_price_guarantee(p_registration uuid,p_keep boolean,p_reason text)
returns void language plpgsql security definer set search_path=''
as $$
declare
  item app_private.financial_price_guarantees%rowtype;
  reason text:=nullif(trim(p_reason),'');
begin
  perform r.id from public.registrations r join public.events e on e.id=r.event_id
    where r.id=p_registration and app_private.administers(e.organization_id) for update of r;
  if not found then raise exception 'Administrator required' using errcode='42501'; end if;
  select * into item from app_private.financial_price_guarantees where registration_id=p_registration and status='review';
  if not found or p_keep is null or reason is null then raise exception 'Review and justification required' using errcode='22023'; end if;
  update app_private.financial_price_guarantees set status=case when p_keep then 'guaranteed' else 'cancelled' end
    where id=item.id;
  if not p_keep then
    update public.registrations set price_cents=item.previous_price_cents where id=p_registration;
  end if;
  insert into app_private.financial_guarantee_history(guarantee_id,actor_id,action,reason)
    values(item.id,auth.uid(),case when p_keep then 'kept' else 'cancelled' end,reason);
end;
$$;

create function public.grant_price_exception(p_registration uuid,p_lot uuid,p_minimum integer,p_reason text)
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
  if not found or not entry.financial_lot_eligible or reason is null or p_minimum is null or
    p_minimum<1 or p_minimum>=lot.minimum_deposit_cents then
    raise exception 'Valid lot, lower minimum and justification required' using errcode='22023';
  end if;
  select array_agg(p.id order by ev.effective_at,p.id) as payment_ids,max(ev.effective_at) as effective_at,
    sum(p.amount_cents) as total into proof
    from public.payment_submissions p join app_private.financial_payment_evidence ev on ev.submission_id=p.id
    where p.registration_id=entry.id and p.status='confirmed' and ev.effective_at<lot.ends_at;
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
revoke all on function public.grant_price_exception(uuid,uuid,integer,text) from public,anon,authenticated;
grant execute on function public.grant_price_exception(uuid,uuid,integer,text) to authenticated;

revoke all on function app_private.financial_lot_for(uuid,timestamptz),app_private.mark_financial_lot_eligibility(),
 app_private.evaluate_financial_guarantee(uuid),app_private.evaluate_operation_guarantees(),
 public.read_registration_lot(uuid),public.decide_price_guarantee(uuid,boolean,text) from public,anon,authenticated;
grant execute on function public.read_registration_lot(uuid),public.decide_price_guarantee(uuid,boolean,text) to authenticated;


create function app_private.protect_guaranteed_registration_price()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
  if exists(select 1 from app_private.financial_price_guarantees g where g.registration_id=old.id
      and g.status<>'cancelled' and g.price_cents<>new.price_cents) then
    raise exception 'Guaranteed price requires an audited decision' using errcode='42501';
  end if;
  return new;
end;
$$;
create trigger protect_guaranteed_registration_price before update of price_cents on public.registrations
  for each row execute function app_private.protect_guaranteed_registration_price();
revoke all on function app_private.protect_guaranteed_registration_price() from public,anon,authenticated;

create function app_private.guard_financial_credit()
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
  select * into lot from app_private.financial_lot_for(registration.event_id,statement_timestamp());
  select g.price_cents into price_limit from app_private.financial_price_guarantees g
    where g.registration_id=registration.id and g.status<>'cancelled';
  price_limit:=coalesce(price_limit,lot.price_cents,registration.price_cents);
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
create trigger guard_financial_credit before insert on public.confirmed_payments
  for each row execute function app_private.guard_financial_credit();
revoke all on function app_private.guard_financial_credit() from public,anon,authenticated;

create or replace function app_private.financial_group_custody(p_group uuid)
returns bigint language sql stable security definer set search_path=''
as $$
  select coalesce((select sum(case when o.kind='remittance' then -o.amount_cents else o.amount_cents end)
    from app_private.financial_operations o where o.group_id=p_group and o.status='confirmed'
      and (o.kind='remittance' or o.destination='congregation')),0)
    + coalesce((select sum(p.amount_cents) from public.payment_submissions p
      join public.registrations r on r.id=p.registration_id
      join app_private.financial_payment_evidence ev on ev.submission_id=p.id
      where r.group_id=p_group and p.origin='participant' and p.status='confirmed' and ev.destination='congregation'),0);
$$;

create function public.review_direct_pix(p_id uuid,p_decision text,p_effective timestamp,p_reason text,p_destination text)
returns void language plpgsql security definer set search_path=''
as $$
declare
  item public.payment_submissions%rowtype;
  entry public.registrations%rowtype;
  actual timestamptz:=p_effective at time zone 'America/Sao_Paulo';
  reason text:=nullif(trim(p_reason),'');
begin
  select * into item from public.payment_submissions where id=p_id for update;
  select * into entry from public.registrations where id=item.registration_id;
  if not found or item.method<>'pix' or item.origin<>'participant' or item.submitted_by<>entry.participant_id
    or item.submitted_by=auth.uid() or not app_private.leads_registration(entry.group_id,entry.assigned_leader_id,entry.assigned_directory_leader_id)
    then raise exception 'Pix review not allowed' using errcode='42501'; end if;
  if p_decision not in ('confirmed','rejected') or p_decision is null or reason is null or length(reason)>500
    or (p_decision='confirmed' and (actual is null or not isfinite(actual) or actual>now() or p_destination is null or p_destination not in ('organization','congregation') or item.receipt_path is null
      or not exists(select 1 from storage.objects where bucket_id='payment-receipts' and name=item.receipt_path)))
    then raise exception 'Verified date and reason required' using errcode='22023'; end if;
  if item.status=p_decision then return; end if;
  if item.status<>'pending' then raise exception 'Payment is not pending' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('financial_custody:'||entry.group_id::text,0));
  update public.payment_submissions set status=p_decision,reviewed_at=now(),reviewed_by=auth.uid(),
    rejection_reason=case when p_decision='rejected' then reason end where id=p_id;
  if p_decision='confirmed' then
    insert into app_private.financial_payment_evidence values(p_id,actual,auth.uid(),reason,p_destination);
    insert into public.confirmed_payments(submission_id,amount_cents,confirmed_by) values(p_id,item.amount_cents,auth.uid());
    perform app_private.evaluate_financial_guarantee(entry.id);
  end if;
  insert into app_private.payment_audit(submission_id,actor_id,action) values(p_id,auth.uid(),p_decision);
end;
$$;
revoke all on function public.review_direct_pix(uuid,text,timestamp,text,text) from public,anon,authenticated;
grant execute on function public.review_direct_pix(uuid,text,timestamp,text,text) to authenticated;

create function app_private.review_reversed_direct_credit()
returns trigger language plpgsql security definer set search_path=''
as $$
begin
  if new.status='reversed' and old.status='confirmed' then
    if new.origin='participant' and exists(select 1 from app_private.financial_payment_evidence ev
      where ev.submission_id=new.id and ev.destination='congregation') then
      perform pg_advisory_xact_lock(hashtextextended('financial_custody:'||r.group_id::text,0))
        from public.registrations r where r.id=new.registration_id;
      if (select app_private.financial_group_custody(r.group_id)
            from public.registrations r where r.id=new.registration_id)<0 then
        raise exception 'Reconcile custody before reversing this credit' using errcode='22023';
      end if;
    end if;
    if exists(select 1 from app_private.financial_allocations a
      join app_private.financial_operations o on o.id=a.operation_id
      where a.submission_id=new.id and o.status<>'reversed') then
      raise exception 'Reverse the full operation' using errcode='42501';
    end if;
    if new.origin='participant' then
      perform app_private.evaluate_financial_guarantee(new.registration_id);
    end if;
  end if;
  return new;
end;
$$;
create trigger review_reversed_direct_credit after update of status on public.payment_submissions
  for each row execute function app_private.review_reversed_direct_credit();
revoke all on function app_private.review_reversed_direct_credit() from public,anon,authenticated;

notify pgrst,'reload schema';
commit;
