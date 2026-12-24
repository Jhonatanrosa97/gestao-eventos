begin;

-- Explicit schedules are prepared independently of date-only lots already referenced by registrations.
create table app_private.financial_lots (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  name text not null check (length(name) between 1 and 120),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  price_cents integer not null check (price_cents > 0),
  official_deposit_cents integer not null,
  minimum_deposit_cents integer not null,
  notes text check (length(notes) <= 500),
  check (isfinite(starts_at) and isfinite(ends_at) and starts_at < ends_at),
  check (minimum_deposit_cents between 1 and official_deposit_cents and official_deposit_cents <= price_cents)
);
create index financial_lots_event_start_idx on app_private.financial_lots(event_id,starts_at);

create table app_private.financial_lot_audit (
  id bigint generated always as identity primary key,
  lot_id uuid not null references app_private.financial_lots(id),
  actor_id uuid not null references public.profiles(id),
  recorded_at timestamptz not null default now(),
  previous_values jsonb,
  new_values jsonb not null
);
create index financial_lot_audit_lot_idx on app_private.financial_lot_audit(lot_id,id);

alter table app_private.financial_lots enable row level security;
alter table app_private.financial_lot_audit enable row level security;
revoke all on app_private.financial_lots,app_private.financial_lot_audit from public,anon,authenticated;

create function public.read_financial_lot_schedule(p_event uuid)
returns table(id uuid,name text,starts_at timestamptz,ends_at timestamptz,price_cents integer,
  official_deposit_cents integer,minimum_deposit_cents integer,notes text,status text,history jsonb)
language sql stable security definer set search_path=''
as $$
  select l.id,l.name,l.starts_at,l.ends_at,l.price_cents,l.official_deposit_cents,l.minimum_deposit_cents,l.notes,
    case when statement_timestamp()<l.starts_at then 'programado'
      when statement_timestamp()<l.ends_at then 'vigente' else 'encerrado' end,
    coalesce((select jsonb_agg(jsonb_build_object('at',a.recorded_at,'actor',p.display_name,
      'previous',a.previous_values,'current',a.new_values) order by a.id desc)
      from app_private.financial_lot_audit a join public.profiles p on p.id=a.actor_id
      where a.lot_id=l.id),'[]'::jsonb)
  from app_private.financial_lots l join public.events e on e.id=l.event_id
  where l.event_id=p_event and app_private.administers(e.organization_id)
  order by l.starts_at;
$$;

create function public.save_financial_lot(p_event uuid,p_id uuid,p_name text,p_start timestamp,
  p_end timestamp,p_price integer,p_official integer,p_minimum integer,p_notes text)
returns uuid language plpgsql security definer set search_path=''
as $$
declare
  target_org uuid;
  prior app_private.financial_lots%rowtype;
  saved app_private.financial_lots%rowtype;
  start_time timestamptz:=p_start at time zone 'America/Sao_Paulo';
  end_time timestamptz:=p_end at time zone 'America/Sao_Paulo';
begin
  select e.organization_id into target_org from public.events e where e.id=p_event;
  if not found or not app_private.administers(target_org) then
    raise exception 'Administrator required' using errcode='42501';
  end if;

  -- Serialize schedule changes for the same event before checking overlap.
  perform pg_advisory_xact_lock(hashtextextended('financial_lots:'||p_event::text,0));
  if p_id is not null then
    select * into prior from app_private.financial_lots where id=p_id and event_id=p_event;
    if not found then raise exception 'Lot unavailable' using errcode='22023'; end if;
  end if;
  if exists (select 1 from app_private.financial_lots l where l.event_id=p_event
      and l.id is distinct from p_id and l.starts_at<end_time and start_time<l.ends_at) then
    raise exception 'Overlapping lots' using errcode='23P01';
  end if;

  if p_id is null then
    insert into app_private.financial_lots(event_id,name,starts_at,ends_at,price_cents,
      official_deposit_cents,minimum_deposit_cents,notes)
    values(p_event,trim(p_name),start_time,end_time,p_price,p_official,p_minimum,nullif(trim(p_notes),''))
    returning * into saved;
  else
    update app_private.financial_lots set name=trim(p_name),starts_at=start_time,ends_at=end_time,
      price_cents=p_price,official_deposit_cents=p_official,minimum_deposit_cents=p_minimum,notes=nullif(trim(p_notes),'')
    where id=p_id returning * into saved;
    if saved is not distinct from prior then return saved.id; end if;
  end if;
  insert into app_private.financial_lot_audit(lot_id,actor_id,previous_values,new_values)
    values(saved.id,auth.uid(),case when p_id is not null then to_jsonb(prior) end,to_jsonb(saved));
  return saved.id;
end;
$$;

revoke all on function public.read_financial_lot_schedule(uuid),
  public.save_financial_lot(uuid,uuid,text,timestamp,timestamp,integer,integer,integer,text)
  from public,anon,authenticated;
grant execute on function public.read_financial_lot_schedule(uuid),
  public.save_financial_lot(uuid,uuid,text,timestamp,timestamp,integer,integer,integer,text) to authenticated;

notify pgrst,'reload schema';
commit;
