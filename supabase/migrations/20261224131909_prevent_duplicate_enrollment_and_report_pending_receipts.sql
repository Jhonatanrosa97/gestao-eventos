begin;
set local lock_timeout='5s';

create function app_private.registration_phone_key(p_phone text) returns text
language sql immutable strict set search_path='' as $$
  select case when length(digits) in (12,13) and left(digits,2)='55'
    then substr(digits,3) else digits end
  from (select regexp_replace(p_phone,'[^0-9]','','g') as digits) n;
$$;

create function app_private.reject_duplicate_retreat_registration(p_event uuid,p_registration uuid,p_name text,p_phone text)
returns void language plpgsql set search_path='' as $$
declare
  name_key text:=lower(regexp_replace(trim(p_name),'[[:space:]]+',' ','g'));
  phone_key text:=app_private.registration_phone_key(p_phone);
begin
  if not exists(select from public.events where id=p_event and participant_portal_key='alta-frequencia-2027') then return; end if;
  perform pg_advisory_xact_lock(hashtextextended('retreat_registration:'||p_event::text||':'||name_key||':'||phone_key,0));
  if exists (
    select 1 from public.registrations r
    join public.profiles p on p.id=r.participant_id
    join app_private.event_participant_details d on d.event_id=r.event_id and d.participant_id=r.participant_id
    where r.event_id=p_event and r.id<>p_registration
      and lower(regexp_replace(trim(p.display_name),'[[:space:]]+',' ','g'))=name_key
      and app_private.registration_phone_key(d.participant_phone)=phone_key
  ) then
    raise exception using errcode='23505',message='EED_POSSIBLE_DUPLICATE_PARTICIPANT';
  end if;
end;
$$;
revoke all on function app_private.registration_phone_key(text),
  app_private.reject_duplicate_retreat_registration(uuid,uuid,text,text) from public,anon,authenticated;

do $guard$
declare old_sql text; new_sql text;
begin
  old_sql:=pg_get_functiondef('public.register_managed_participant(uuid,uuid,text,integer,text,text,text,text)'::regprocedure);
  new_sql:=replace(old_sql,'  insert into public.profiles(id,display_name,managed_participant)',
    '  perform app_private.reject_duplicate_retreat_registration(group_event.id,p_id,participant_name,normalized_phone);
  insert into public.profiles(id,display_name,managed_participant)');
  if old_sql=new_sql then raise exception 'Contrato do cadastro interno divergiu'; end if;
  execute new_sql;

  old_sql:=pg_get_functiondef('public.update_managed_participant(uuid,text,integer,text,text,text,text)'::regprocedure);
  new_sql:=replace(old_sql,'  perform app_private.permit_event_write(''app_private.event_participant_details'',''UPDATE'');',
    '  perform app_private.reject_duplicate_retreat_registration(item.event_id,item.id,p_name,normalized_phone);
  perform app_private.permit_event_write(''app_private.event_participant_details'',''UPDATE'');');
  if old_sql=new_sql then raise exception 'Contrato da edição interna divergiu'; end if;
  execute new_sql;
end;
$guard$;

-- The authorized aggregate does not expose other participants or payment details.
-- Do not count drafts, decisions, or a legacy submission already represented there.
create function app_private.pending_manual_receipts_for_registration(p_registration uuid)
returns bigint language sql stable security definer set search_path='' as $$
  select coalesce(sum(a.amount_cents),0)
  from public.registrations r join public.events e on e.id=r.event_id
  join app_private.financial_allocations a on a.registration_id=r.id
  join app_private.financial_operations o on o.id=a.operation_id and o.group_id=r.group_id
  where r.id=p_registration and o.kind='payment' and o.status='pending'
    and not exists (select 1 from public.payment_submissions s where s.id=a.submission_id)
    and (app_private.administers(e.organization_id)
      or app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id));
$$;
revoke all on function app_private.pending_manual_receipts_for_registration(uuid) from public,anon,authenticated;
grant execute on function app_private.pending_manual_receipts_for_registration(uuid) to authenticated;

create or replace view public.registration_balances with (security_invoker=true) as
select r.id as registration_id, r.price_cents,
  totals.confirmed_cents,
  totals.pending_cents + app_private.pending_manual_receipts_for_registration(r.id) as pending_cents,
  greatest(r.price_cents - totals.confirmed_cents, 0) as balance_cents,
  greatest(totals.confirmed_cents - r.price_cents, 0) as excess_cents
from public.registrations r
cross join lateral (
  select coalesce(sum(c.amount_cents),0) as confirmed_cents,
    coalesce(sum(s.amount_cents) filter (where s.status='pending'),0) as pending_cents
  from public.payment_submissions s
  left join public.confirmed_payments c on c.submission_id=s.id and s.status='confirmed'
  where s.registration_id=r.id
) totals;

notify pgrst,'reload schema';
commit;
