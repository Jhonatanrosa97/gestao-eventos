begin;
set local lock_timeout='5s';

alter table app_private.event_operation_releases add column minimum_entry_rule boolean not null default false;
alter table public.registrations add column minimum_entry_rule boolean not null default false;

create function app_private.assign_minimum_entry_rule() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  new.minimum_entry_rule := exists (
    select 1 from public.events e join app_private.event_operation_releases r on r.event_id=e.id
    where e.id=new.event_id and e.participant_portal_key='alta-frequencia-2027'
      and r.minimum_entry_rule and r.calendar_published and new.initial_financial_lot_id is not null
  );
  return new;
end;
$$;
revoke all on function app_private.assign_minimum_entry_rule() from public,anon,authenticated;
create trigger assign_minimum_entry_rule before insert on public.registrations
  for each row execute function app_private.assign_minimum_entry_rule();

-- The prospective receipt is present only during the administrator's credit check.
-- Its null id keeps it out of the list of audited, already confirmed receipts.
create function app_private.minimum_entry_candidate(p_registration uuid,p_date timestamptz,p_cents integer)
returns table(lot_id uuid,lot_price integer,met_at timestamptz,receipt_ids uuid[])
language sql stable set search_path='' as $$
  with receipts as (
    select p.id,c.amount_cents,ev.effective_at
      from public.payment_submissions p
      join public.confirmed_payments c on c.submission_id=p.id
      join app_private.financial_payment_evidence ev on ev.submission_id=p.id
      where p.registration_id=p_registration and p.status='confirmed' and p.method in ('pix','card')
    union all select null::uuid,p_cents,p_date where p_cents>0 and p_date is not null
  ), progress as (
    select l.id,l.price_cents,rc.effective_at,rc.id as receipt,
      sum(rc.amount_cents) over timeline as total,
      array_agg(rc.id) filter(where rc.id is not null) over timeline as payment_ids
    from public.registrations r
    join public.events e on e.id=r.event_id and e.participant_portal_key='alta-frequencia-2027'
    join app_private.financial_lots l on l.event_id=e.id
    join receipts rc on tstzrange(l.starts_at,l.ends_at,'[)') @> rc.effective_at
    where r.id=p_registration and r.minimum_entry_rule
    window timeline as(partition by l.id order by rc.effective_at,rc.id nulls last rows unbounded preceding)
  )
  select id,price_cents,effective_at,payment_ids from progress where total>=5000
    order by effective_at,receipt nulls last,id limit 1;
$$;

create function app_private.minimum_entry_credit_limit(p_registration uuid,p_date timestamptz,p_cents integer)
returns integer language sql stable set search_path='' as $$
  select case when r.minimum_entry_rule and not exists (
    select 1 from app_private.financial_price_guarantees where registration_id=r.id and status<>'cancelled'
  ) then coalesce((select lot_price from app_private.minimum_entry_candidate(r.id,p_date,p_cents)),r.price_cents)
  else r.price_cents end
  from public.registrations r where r.id=p_registration;
$$;
revoke all on function app_private.minimum_entry_candidate(uuid,timestamptz,integer),
  app_private.minimum_entry_credit_limit(uuid,timestamptz,integer) from public,anon,authenticated;

-- Keep the permanent credit checks and the operations review unchanged around
-- the limit. Both use the same projected price before applying any credit.
do $integration$
declare
  original text;
  revised text;
begin
  original:=pg_get_functiondef('app_private.review_financial_operation(uuid,text,timestamp,text)'::regprocedure);
  revised:=replace(original,'a.amount_cents>b.balance_cents',
    'a.amount_cents>case when r.minimum_entry_rule then greatest(app_private.minimum_entry_credit_limit(r.id,actual,a.amount_cents)-b.confirmed_cents,0) else b.balance_cents end');
  if revised=original then raise exception 'Contrato da conferência financeira divergiu'; end if;
  execute revised;

  original:=pg_get_functiondef('app_private.guard_financial_credit()'::regprocedure);
  revised:=replace(original,'price_limit:=registration.price_cents;',
    'price_limit:=app_private.minimum_entry_credit_limit(registration.id,payment.paid_on::timestamp at time zone ''America/Sao_Paulo'',new.amount_cents);');
  if revised=original then raise exception 'Contrato do limite financeiro divergiu'; end if;
  execute revised;

  original:=pg_get_functiondef('eed_release_pause.reject_app_write()'::regprocedure);
  revised:=replace(original,'  select review into in_review',
    $body$  if ((tg_relid='public.registrations'::regclass and tg_op='UPDATE')
      or (tg_relid='app_private.registration_price_audit'::regclass and tg_op='INSERT'))
    and app_private.consume_event_write(tg_relid,tg_op) then return null; end if;

  select review into in_review$body$);
  if revised=original then raise exception 'Contrato da proteção financeira divergiu'; end if;
  execute revised;
end;
$integration$;

alter function app_private.evaluate_financial_guarantee(uuid) rename to evaluate_previous_financial_guarantee;
create function app_private.evaluate_financial_guarantee(p_registration uuid)
returns void language plpgsql security definer set search_path='' as $$
declare
  entry public.registrations%rowtype;
  candidate record;
  guarantee uuid;
begin
  select * into entry from public.registrations where id=p_registration for update;
  if not found then return; end if;
  if not entry.minimum_entry_rule or exists (select 1 from app_private.financial_price_guarantees
    where registration_id=entry.id and status<>'cancelled') then
    perform app_private.evaluate_previous_financial_guarantee(entry.id);
    return;
  end if;

  select * into candidate from app_private.minimum_entry_candidate(entry.id,null,null);
  if not found then return; end if;
  if (select confirmed_cents from public.registration_balances where registration_id=entry.id)>candidate.lot_price then
    raise exception using errcode='22023',message='Verified receipts exceed the guaranteed lot price';
  end if;
  insert into app_private.financial_price_guarantees(registration_id,lot_id,price_cents,minimum_cents,
    previous_price_cents,effective_at,payment_ids,validated_by,origin)
  values(entry.id,candidate.lot_id,candidate.lot_price,5000,entry.price_cents,candidate.met_at,
    candidate.receipt_ids,auth.uid(),'automatic') returning id into guarantee;
  if entry.price_cents is distinct from candidate.lot_price then
    perform app_private.permit_event_write('public.registrations','UPDATE');
    update public.registrations set price_cents=candidate.lot_price where id=entry.id;
    perform app_private.consume_event_write('public.registrations'::regclass,'UPDATE');
    perform app_private.permit_event_write('app_private.registration_price_audit','INSERT');
    insert into app_private.registration_price_audit(registration_id,actor_id,previous_cents,new_cents,reason)
    values(entry.id,auth.uid(),entry.price_cents,candidate.lot_price,'Lote garantido após entrada acumulada conferida.');
    perform app_private.consume_event_write('app_private.registration_price_audit'::regclass,'INSERT');
  end if;
  insert into app_private.financial_guarantee_history(guarantee_id,actor_id,action,reason)
    values(guarantee,auth.uid(),'guaranteed','Entrada acumulada de R$ 50,00 confirmada nas datas efetivas do mesmo lote.');
end;
$$;
revoke all on function app_private.evaluate_financial_guarantee(uuid) from public,anon,authenticated;

do $display$
declare original text; revised text;
begin
  original:=pg_get_functiondef('public.read_registration_lot(uuid)'::regprocedure);
  revised:=replace(original,'when not r.financial_lot_eligible',
    'when r.minimum_entry_rule then ''awaiting_deposit'' when not r.financial_lot_eligible');
  revised:=replace(revised,'coalesce(ga.minimum_cents,assigned.minimum_deposit_cents,live.minimum_deposit_cents)',
    'coalesce(ga.minimum_cents,case when r.minimum_entry_rule then 5000 else assigned.minimum_deposit_cents end,live.minimum_deposit_cents)');
  if revised=original or position('5000' in revised)=0 then raise exception 'Contrato da leitura da inscrição divergiu'; end if;
  execute revised;

  original:=pg_get_functiondef('public.read_guarantee_panel(uuid)'::regprocedure);
  revised:=replace(original,'coalesce(gu.status,case when assigned.id is null then',
    'coalesce(gu.status,case when r.minimum_entry_rule then ''awaiting_deposit'' when assigned.id is null then');
  revised:=replace(revised,'assigned.balance_due_on',
    '(case when r.minimum_entry_rule and gu.id is not null then l.balance_due_on else assigned.balance_due_on end)');
  if revised=original then raise exception 'Contrato do painel da garantia divergiu'; end if;
  execute revised;
end;
$display$;

notify pgrst,'reload schema';
commit;
