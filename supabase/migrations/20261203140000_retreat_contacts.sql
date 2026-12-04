begin;

alter table app_private.event_participant_details
  add column participant_phone text,
  add column emergency_contact_name text,
  add column emergency_contact_phone text,
  add column emergency_contact_relationship text,
  add constraint retreat_contact_fields check (
    num_nonnulls(participant_phone,emergency_contact_name,emergency_contact_phone,emergency_contact_relationship) in (0,4)
    and participant_phone ~ '^\+?[0-9]{10,15}$'
    and emergency_contact_phone ~ '^\+?[0-9]{10,15}$'
    and length(trim(emergency_contact_name)) between 2 and 120
    and emergency_contact_relationship in ('responsavel','familiar','amizade','outro')
  );

create function app_private.retreat_phone(input text) returns text
language sql immutable strict set search_path=''
as $$
  select case when trim(input) ~ '^\+?[0-9 .()-]{10,25}$'
    then regexp_replace(trim(input),'[ .()-]','','g') end;
$$;
revoke all on function app_private.retreat_phone(text) from public,anon,authenticated;

create function public.read_my_retreat_contacts(p_key text)
returns table(participant_phone text,emergency_contact_name text,emergency_contact_phone text,emergency_contact_relationship text)
language sql stable security definer set search_path=''
as $$
  select d.participant_phone,d.emergency_contact_name,d.emergency_contact_phone,d.emergency_contact_relationship
  from app_private.event_participant_details d
  join public.events e on e.id=d.event_id
  where e.participant_portal_key=p_key and d.participant_id=auth.uid() and app_private.active_user();
$$;

create function public.save_retreat_participant_profile(
  p_key text,p_age integer,p_group uuid,p_leader uuid,p_expected_price integer,
  p_phone text,p_emergency_name text,p_emergency_phone text,p_emergency_relationship text
) returns uuid
language plpgsql security definer set search_path=''
as $$
declare
  phone text := app_private.retreat_phone(p_phone);
  emergency_phone text := app_private.retreat_phone(p_emergency_phone);
  emergency_name text := trim(p_emergency_name);
  registration_id uuid;
begin
  if phone is null or phone !~ '^\+?[0-9]{10,15}$'
    or emergency_phone is null or emergency_phone !~ '^\+?[0-9]{10,15}$'
    or emergency_name is null or length(emergency_name) not between 2 and 120
    or p_emergency_relationship is null or p_emergency_relationship not in ('responsavel','familiar','amizade','outro') then
    raise exception 'Invalid retreat contact details' using errcode='23514';
  end if;

  registration_id := public.save_portal_participant(p_key,p_age,p_group,p_leader,p_expected_price);
  update app_private.event_participant_details d
     set participant_phone=phone,emergency_contact_name=emergency_name,
         emergency_contact_phone=emergency_phone,emergency_contact_relationship=p_emergency_relationship
    from public.events e
    where e.participant_portal_key=p_key and e.id=d.event_id and d.participant_id=auth.uid();
  return registration_id;
end;
$$;

create function public.read_registration_retreat_contacts(p_registration uuid)
returns table(participant_phone text,emergency_contact_name text,emergency_contact_phone text,emergency_contact_relationship text)
language sql stable security definer set search_path=''
as $$
  select d.participant_phone,d.emergency_contact_name,d.emergency_contact_phone,d.emergency_contact_relationship
  from public.registrations r
  join public.events e on e.id=r.event_id
  join app_private.event_participant_details d on d.event_id=r.event_id and d.participant_id=r.participant_id
  where r.id=p_registration and d.participant_phone is not null
    and (app_private.administers(e.organization_id)
      or app_private.leads_registration(r.group_id,r.assigned_leader_id,r.assigned_directory_leader_id));
$$;

revoke all on function public.read_my_retreat_contacts(text),
  public.save_retreat_participant_profile(text,integer,uuid,uuid,integer,text,text,text,text),
  public.read_registration_retreat_contacts(uuid) from public,anon,authenticated;
grant execute on function public.read_my_retreat_contacts(text),
  public.save_retreat_participant_profile(text,integer,uuid,uuid,integer,text,text,text,text),
  public.read_registration_retreat_contacts(uuid) to authenticated;

notify pgrst, 'reload schema';
commit;
