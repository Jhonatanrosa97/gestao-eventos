begin;

create function public.read_guarantee_panel(p_event uuid)
returns table(registration_id uuid,participant text,congregation text,status text,price_cents integer,lot_name text,
  confirmed_cents bigint,history jsonb)
language sql stable security definer set search_path=''
as $$
  select r.id,p.display_name,coalesce(c.name,g.name),coalesce(gu.status,'provisional'),
    coalesce(gu.price_cents,live.price_cents),coalesce(l.name,live.name),b.confirmed_cents,
    coalesce((select jsonb_agg(jsonb_build_object('action',h.action,'reason',h.reason,'at',h.recorded_at,
        'actor',operator.display_name) order by h.id desc)
      from app_private.financial_guarantee_history h
      join app_private.financial_price_guarantees past on past.id=h.guarantee_id
      join public.profiles operator on operator.id=h.actor_id where past.registration_id=r.id),'[]'::jsonb)
  from public.registrations r
  join public.events e on e.id=r.event_id
  join public.profiles p on p.id=r.participant_id
  join public.event_groups g on g.id=r.group_id
  left join public.churches c on c.id=g.church_id
  join public.registration_balances b on b.registration_id=r.id
  left join app_private.financial_price_guarantees gu on gu.registration_id=r.id and gu.status<>'cancelled'
  left join app_private.financial_lots l on l.id=gu.lot_id
  left join lateral app_private.financial_lot_for(e.id,statement_timestamp()) live on true
  where r.event_id=p_event and r.financial_lot_eligible and app_private.administers(e.organization_id)
  order by (gu.status='review') desc nulls last,p.display_name,r.id;
$$;

create function public.is_financial_batch_payment(p_submission uuid)
returns boolean language sql stable security definer set search_path=''
as $$
  select exists (
    select 1 from app_private.financial_allocations a
    join public.registrations r on r.id=a.registration_id
    join public.events e on e.id=r.event_id
    where a.submission_id=p_submission and (r.participant_id=auth.uid() or app_private.administers(e.organization_id)
      or app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id))
  );
$$;

revoke all on function public.read_guarantee_panel(uuid),public.is_financial_batch_payment(uuid) from public,anon,authenticated;
grant execute on function public.read_guarantee_panel(uuid),public.is_financial_batch_payment(uuid) to authenticated;
create or replace function public.review_direct_pix(p_id uuid,p_decision text,p_effective timestamp,p_reason text,p_destination text)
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
  if not found or item.origin<>'participant' or item.submitted_by<>entry.participant_id
    or item.submitted_by=auth.uid() or not (
      app_private.administers_financial_group(entry.group_id) or (item.method='pix' and item.receipt_path is not null
        and app_private.leads_registration(entry.group_id,entry.assigned_leader_id,entry.assigned_directory_leader_id)))
    then raise exception 'Independent payment review required' using errcode='42501'; end if;
  if p_decision not in ('confirmed','rejected') or p_decision is null or reason is null or length(reason)>500
    or (p_decision='confirmed' and (actual is null or not isfinite(actual) or actual>now() or p_destination is null or p_destination not in ('organization','congregation') or (item.method='pix' and item.receipt_path is null)
      or (item.receipt_path is not null and not exists(select 1 from storage.objects where bucket_id='payment-receipts' and name=item.receipt_path))))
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

-- Preserve historical rows and close obsolete confirmation entry points.
revoke execute on function public.record_manual_payment(uuid,uuid,integer,date,text,text,boolean),
  public.review_payment(uuid,text,text) from public,anon,authenticated;

notify pgrst,'reload schema';
commit;
