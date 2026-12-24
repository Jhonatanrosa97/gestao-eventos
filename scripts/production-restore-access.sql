-- Derive expected access from assignments without calling the restored policies.
with target as (
  select s.submitted_by,s.status,r.participant_id,r.group_id,g.church_id,e.organization_id,o.denomination_id
  from public.payment_submissions s
  join public.registrations r on r.id=s.registration_id
  join public.event_groups g on g.id=r.group_id
  join public.events e on e.id=r.event_id
  join public.organizations o on o.id=e.organization_id
  where s.receipt_path=RECEIPT_PATH
), membership as (
  select p.id,t.submitted_by,t.status,
    p.id=t.participant_id as participant,
    exists(select 1 from public.organization_admins a
      where a.organization_id=t.organization_id and a.user_id=p.id) as administrator,
    exists(select 1 from public.group_leaders l where l.group_id=t.group_id and l.user_id=p.id)
      and (t.denomination_id is null or exists(select 1 from public.congregation_leaders l
        where l.organization_id=t.organization_id and l.church_id=t.church_id and l.user_id=p.id and l.active)) as leader,
    exists(select 1 from public.congregation_leaders l
      where l.organization_id=t.organization_id and l.church_id is distinct from t.church_id and l.user_id=p.id and l.active)
      or exists(select 1 from public.group_leaders l join public.event_groups g on g.id=l.group_id
        join public.events e on e.id=g.event_id where e.organization_id=t.organization_id
          and g.church_id is distinct from t.church_id and l.user_id=p.id) as other_church,
    exists(select 1 from public.organization_leaders l
      where l.organization_id<>t.organization_id and l.user_id=p.id)
      or exists(select 1 from public.organization_admins a
        where a.organization_id<>t.organization_id and a.user_id=p.id) as other_org
  from public.profiles p cross join target t where p.active
), cases as (
  select id, (participant or administrator or leader) and (status<>'draft' or submitted_by=id) as allow,
    case when administrator then 'administrator' when leader then 'leader'
      when participant then 'participant' when other_church then 'other_church'
      when other_org then 'other_org' else 'unrelated' end as category
  from membership
)
select json_build_object(
  'allowed',coalesce(json_agg(cases) filter (where allow),'[]'::json),
  'denied',coalesce(json_agg(cases) filter (where not allow),'[]'::json)
) from cases;
