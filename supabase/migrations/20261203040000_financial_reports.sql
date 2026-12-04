begin;

create view public.financial_scope with (security_invoker = true) as
select e.id as event_id, e.name as event_name, e.organization_id, o.name as organization_name,
  g.id as group_id, coalesce(c.name, g.name) as group_name
from public.events e
join public.organizations o on o.id = e.organization_id
left join public.event_groups g on g.event_id = e.id
left join public.churches c on c.id = g.church_id
where app_private.administers(e.organization_id) or app_private.leads(g.id);

create view public.financial_report_rows with (security_invoker = true) as
select b.registration_id, s.organization_id, s.organization_name, s.event_id, s.event_name,
  s.group_id, s.group_name, p.display_name as participant_name,
  b.price_cents, b.confirmed_cents, b.pending_cents, b.balance_cents, b.excess_cents,
  case when b.excess_cents > 0 then 'excess'
       when b.balance_cents = 0 then 'paid'
       when b.confirmed_cents > 0 then 'partial'
       else 'unpaid' end as payment_state
from public.registration_balances b
join public.registrations r on r.id = b.registration_id
join public.financial_scope s on s.group_id = r.group_id and s.event_id = r.event_id
join public.profiles p on p.id = r.participant_id;

create view public.confirmed_payment_report_rows with (security_invoker = true) as
select c.submission_id, f.organization_id, f.organization_name, f.event_id, f.event_name,
  f.group_id, f.group_name, f.participant_name, c.amount_cents, p.paid_on, p.method, c.confirmed_at
from public.confirmed_payments c
join public.payment_submissions p on p.id = c.submission_id
join public.financial_report_rows f on f.registration_id = p.registration_id;

revoke all on public.financial_scope, public.financial_report_rows, public.confirmed_payment_report_rows
  from public, anon, authenticated;
grant select on public.financial_scope, public.financial_report_rows, public.confirmed_payment_report_rows to authenticated;

create function public.read_financial_report(
  p_organization_id uuid, p_event_id uuid, p_group_id uuid,
  p_state text, p_offset integer, p_limit integer
) returns jsonb
language sql stable set search_path = ''
as $$
  with scoped as materialized (
    select f.* from public.financial_report_rows f
    where (p_organization_id is null or f.organization_id = p_organization_id)
      and (p_event_id is null or f.event_id = p_event_id)
      and (p_group_id is null or f.group_id = p_group_id)
      and (p_state is null or f.payment_state = p_state)
  ), page as (
    select * from scoped
    order by participant_name, registration_id
    offset greatest(coalesce(p_offset,0),0)
    limit least(greatest(coalesce(p_limit,25),1),100)
  )
  select jsonb_build_object(
    'total',count(*),
    'confirmed_cents',coalesce(sum(confirmed_cents),0),
    'pending_cents',coalesce(sum(pending_cents),0),
    'balance_cents',coalesce(sum(balance_cents),0),
    'excess_cents',coalesce(sum(excess_cents),0),
    'rows',coalesce((select jsonb_agg(to_jsonb(page) order by participant_name,registration_id) from page),'[]'::jsonb)
  ) from scoped;
$$;
revoke all on function public.read_financial_report(uuid,uuid,uuid,text,integer,integer)
  from public, anon, authenticated;
grant execute on function public.read_financial_report(uuid,uuid,uuid,text,integer,integer) to authenticated;

commit;
