-- Execute apenas em ambiente de desenvolvimento, com três contas Auth fictícias.
begin;

do $$
declare
  admin_user uuid := '00000000-0000-4000-8000-000000000001'; -- UUID Auth do administrador
  leader_user uuid := '00000000-0000-4000-8000-000000000002'; -- UUID Auth do líder
  participant_user uuid := '00000000-0000-4000-8000-000000000003'; -- UUID Auth do participante
  organization uuid;
  event uuid;
  group_a uuid;
begin
  insert into public.profiles (id, display_name)
    values (admin_user, 'Admin de teste'), (leader_user, 'Líder de teste'),
      (participant_user, 'Participante de teste');
  insert into public.organizations (name) values ('Organização de teste')
    returning id into organization;
  insert into public.organization_admins (organization_id, user_id)
    values (organization, admin_user);
  insert into public.events (organization_id, name, default_price_cents)
    values (organization, 'Retiro de Verão', 25000)
    returning id into event;
  insert into public.event_groups (event_id, name) values (event, 'Igreja Caminho')
    returning id into group_a;
  insert into public.event_groups (event_id, name) values (event, 'Igreja Horizonte');
  insert into public.group_leaders (group_id, user_id) values (group_a, leader_user);
  insert into public.registrations (event_id, group_id, participant_id, price_cents)
    values (event, group_a, participant_user, 20000);
end;
$$;

commit;
