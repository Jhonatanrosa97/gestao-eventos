begin;

-- The directory is imported separately. Keep personal names out of the repository.
insert into app_private.event_leader_roster(event_id,directory_leader_id)
select e.id,l.id
from public.events e
join public.congregation_leaders l on l.organization_id=e.organization_id and l.active
join public.churches c on c.id=l.church_id and c.organization_id=e.organization_id and c.active
where e.participant_portal_key='alta-frequencia-2027' and e.status='draft'
on conflict do nothing;

insert into app_private.event_pricing_lots(event_id,starts_on,price_cents,pix_deposit_cents,balance_due_on,credit_installments)
select e.id,lot.starts_on,lot.price,lot.deposit,lot.balance_due,lot.installments
from public.events e
cross join (values
  (date '2026-12-07',25000,10000,date '2027-01-08',true),
  (date '2027-01-05',26000,null,null,false),
  (date '2027-02-02',27000,null,null,false)
) lot(starts_on,price,deposit,balance_due,installments)
where e.participant_portal_key='alta-frequencia-2027' and e.status='draft'
on conflict do nothing;

commit;
