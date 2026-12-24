begin read only;

-- Data-only dumps use replica mode. Recheck the foreign keys after loading.
do $verify$
declare
  reference record;
  matching text;
  all_present text;
  any_present text;
  invalid bigint;
  violations bigint := 0;
begin
  for reference in
    select c.* from pg_constraint c
    join pg_class relation on relation.oid=c.conrelid
    join pg_namespace ns on ns.oid=relation.relnamespace
    where c.contype='f' and ns.nspname in ('public','app_private','auth','storage')
  loop
    select string_agg(format('p.%I = c.%I',parent.attname,child.attname),' and '),
      string_agg(format('c.%I is not null',child.attname),' and '),
      string_agg(format('c.%I is not null',child.attname),' or ')
    into matching,all_present,any_present
    from unnest(reference.conkey,reference.confkey) as keys(child_num,parent_num)
    join pg_attribute child on child.attrelid=reference.conrelid and child.attnum=keys.child_num
    join pg_attribute parent on parent.attrelid=reference.confrelid and parent.attnum=keys.parent_num;

    execute format('select count(*) from %s c where (%s) and not exists
      (select 1 from %s p where %s)',reference.conrelid::regclass,
      case when reference.confmatchtype='f' then any_present else all_present end,
      reference.confrelid::regclass,matching) into invalid;
    violations := violations + invalid;
  end loop;
  perform set_config('eed.foreign_key_violations',violations::text,true);
end
$verify$;

with roster as (
  select l.church_id, l.organization_id as leader_org, c.organization_id as church_org,
    e.organization_id as event_org, o.denomination_id as org_denomination
  from public.events e
  join public.organizations o on o.id=e.organization_id
  join app_private.event_leader_roster r on r.event_id=e.id
  join public.congregation_leaders l on l.id=r.directory_leader_id
  join public.churches c on c.id=l.church_id
  where e.participant_portal_key='alta-frequencia-2027' and c.active and l.active
), totals as (
  select r.id, r.price_cents,
    coalesce(sum(c.amount_cents) filter (where s.status='confirmed'),0) as confirmed,
    coalesce(sum(s.amount_cents) filter (where s.status='pending'),0) as pending
  from public.registrations r
  left join public.payment_submissions s on s.registration_id=r.id
  left join public.confirmed_payments c on c.submission_id=s.id
  group by r.id
)
select json_build_object(
  'congregations',(select count(distinct church_id) from roster),
  'leader_links',(select count(*) from roster),
  'invalid_roster',(select count(*) from roster where event_org is distinct from leader_org
    or event_org is distinct from church_org or org_denomination is null),
  'registrations',(select count(*) from public.registrations),
  'payments',(select count(*) from public.payment_submissions),
  'balance_mismatches',(select count(*) from totals t full join public.registration_balances b
    on b.registration_id=t.id
    where b.registration_id is null or t.id is null
      or b.price_cents is distinct from t.price_cents
      or b.confirmed_cents is distinct from t.confirmed
      or b.pending_cents is distinct from t.pending
      or b.balance_cents is distinct from greatest(t.price_cents-t.confirmed,0)
      or b.excess_cents is distinct from greatest(t.confirmed-t.price_cents,0)),
  'invalid_payments',(select count(*) from public.payment_submissions s
    left join public.confirmed_payments c on c.submission_id=s.id
    where (s.status='confirmed' and c.submission_id is null)
      or (c.submission_id is not null and (s.status not in ('confirmed','reversed')
        or c.amount_cents is distinct from s.amount_cents))),
  'foreign_key_violations',current_setting('eed.foreign_key_violations')::bigint,
  'rls_enabled',(select count(*)=4 and bool_and(relrowsecurity) from pg_class where oid in
    ('public.registrations'::regclass,'public.payment_submissions'::regclass,
      'public.confirmed_payments'::regclass,'storage.objects'::regclass))
);
rollback;
