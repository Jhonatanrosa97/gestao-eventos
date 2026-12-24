-- Execute somente no projeto dpvnuumqmxdefmoenofv. Toda a fixture nova é revertida.
begin;
set local statement_timeout = '20s';
set local lock_timeout = '2s';

do $$
declare
  target_event uuid;
  target_org uuid;
  church uuid;
  target_group uuid;
  other_group uuid;
  other_actor uuid;
  admin_actor uuid;
  test_leader uuid := gen_random_uuid();
  test_person uuid := gen_random_uuid();
  test_operation uuid := gen_random_uuid();
  effective timestamp := timezone('America/Sao_Paulo', statement_timestamp()) - interval '2 minutes';
  balance record;
begin
  select e.id,e.organization_id into strict target_event,target_org
    from public.events e join public.organizations o on o.id=e.organization_id
    where e.participant_portal_key='alta-frequencia-2027' and e.status='open'
      and o.name='Organização fictícia' and o.id='10000000-0000-4000-8000-000000000011';
  select g.id,g.church_id into strict target_group,church
    from public.event_groups g join public.churches c on c.id=g.church_id
    where g.event_id=target_event and c.name='Congregação fictícia 2';
  select g.id,l.user_id into strict other_group,other_actor
    from public.event_groups g join public.churches c on c.id=g.church_id
    join public.group_leaders l on l.group_id=g.id join auth.users u on u.id=l.user_id
    where g.event_id=target_event and c.name='Congregação fictícia 1'
      and lower(u.email)='eventoemdia.app+piloto@gmail.com';
  select a.user_id into strict admin_actor from public.organization_admins a
    join auth.users u on u.id=a.user_id
    where a.organization_id=target_org and lower(u.email)='eventoemdia.app+admin@gmail.com'
      and u.email_confirmed_at is not null;

  insert into auth.users(id,email,email_confirmed_at)
    values(test_leader,'qa-'||test_leader::text||'@example.invalid',now());

  set local role authenticated;
  perform set_config('request.jwt.claim.sub',test_leader::text,true);
  perform public.submit_leader_access_request(church,'Liderança fictícia de ensaio',null,'48900000000',null);
  if (select status from public.read_my_leader_access_request()) is distinct from 'pending'
     or exists(select from public.financial_scope) or exists(select from public.read_leader_access_requests()) then
    raise exception 'Acesso indevido durante pendência';
  end if;

  perform set_config('request.jwt.claim.sub',admin_actor::text,true);
  if not exists(select from public.read_leader_access_requests() where user_id=test_leader and status='pending') then
    raise exception 'Pedido não localizado na fila do administrador';
  end if;
  perform public.decide_leader_access_request(test_leader,'approved',church,null);

  perform set_config('request.jwt.claim.sub',test_leader::text,true);
  if (select status from public.read_my_leader_access_request()) is distinct from 'approved'
     or not exists(select from public.financial_scope where group_id=target_group)
     or exists(select from public.financial_scope where group_id=other_group)
     or exists(select from public.read_leader_access_requests()) then
    raise exception 'Escopo incorreto após aprovação';
  end if;

  perform public.register_managed_participant(test_person,target_group,'Participante fictício de ensaio',19,
    '48900000001','Contato fictício','48900000002','familiar');
  perform public.change_registration_price(test_person,31000,'Preço fictício para a verificação');
  if not exists(select from public.registrations where id=test_person and group_id=target_group and price_cents=31000)
     or not exists(select from public.read_registration_retreat_contacts(test_person)
        where emergency_contact_name='Contato fictício' and emergency_contact_phone='48900000002') then
    raise exception 'Inscrição, preço individual ou contato incorreto';
  end if;
  perform public.create_financial_operation(test_operation,target_group,'payment','organization',6000,'cash',
    effective,'Ensaio fictício',null,null,jsonb_build_array(jsonb_build_object('registration_id',test_person,'amount_cents',6000)));
  perform public.submit_financial_operation(test_operation);
  select confirmed_cents,balance_cents into strict balance from public.registration_balances where registration_id=test_person;
  if balance.confirmed_cents<>0 or balance.balance_cents<>31000 then raise exception 'Saldo mudou antes da confirmação'; end if;

  perform set_config('request.jwt.claim.sub',other_actor::text,true);
  if exists(select from public.registrations where id=test_person)
     or exists(select from public.read_registration_retreat_contacts(test_person)) then
    raise exception 'Dados visíveis de outra congregação';
  end if;

  perform set_config('request.jwt.claim.sub',admin_actor::text,true);
  perform public.review_financial_operation(test_operation,'confirmed',effective,'Conferência fictícia de ensaio');
  select confirmed_cents,balance_cents into strict balance from public.registration_balances where registration_id=test_person;
  if balance.confirmed_cents<>6000 or balance.balance_cents<>25000 then raise exception 'Saldo incorreto após pagamento parcial'; end if;
  perform public.decide_leader_access_request(test_leader,'revoked',church,null);

  perform set_config('request.jwt.claim.sub',test_leader::text,true);
  if (select status from public.read_my_leader_access_request()) is distinct from 'revoked'
     or exists(select from public.financial_scope)
     or exists(select from public.registrations where id=test_person)
     or exists(select from public.read_registration_retreat_contacts(test_person)) then
    raise exception 'Dados ainda visíveis após revogação';
  end if;
  reset role;
end
$$;

select 'aprovacao_revogacao_escopo_participante_preco_e_pagamento_passaram' as resultado;
rollback;
