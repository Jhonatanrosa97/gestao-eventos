import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export const retreatPortal='alta-frequencia-2027';
export const participantPortal='laboratorio-participante';

export function fixtureSql(adminId, outsiderId) {
  const [denomination,org,retreat,event,churchA,churchB,retreatA,retreatB,groupA,groupB,entryA,entryB]=
    Array.from({length:12},()=>randomUUID());
  assert.match(adminId,/^[0-9a-f-]{36}$/);
  assert.match(outsiderId,/^[0-9a-f-]{36}$/);

  const text=`
    begin;
    insert into public.profiles(id,display_name) values ('${adminId}','Admin fictício'),('${outsiderId}','Outra congregação');
    insert into public.denominations(id,code,name) values ('${denomination}','LAB','Denominação fictícia');
    insert into public.organizations(id,name,denomination_id) values ('${org}','Organização fictícia local','${denomination}');
    insert into public.organization_admins(organization_id,user_id) values ('${org}','${adminId}');
    insert into public.events(id,organization_id,name,status,default_price_cents,participant_portal_key) values
      ('${retreat}','${org}','Retiro fictício','open',25000,'${retreatPortal}'),
      ('${event}','${org}','Evento fictício de histórico','open',25000,'${participantPortal}');
    insert into public.churches(id,organization_id,name) values
      ('${churchA}','${org}','Congregação fictícia A'),('${churchB}','${org}','Congregação fictícia B');
    insert into public.event_groups(id,event_id,church_id,name) values
      ('${retreatA}','${retreat}','${churchA}','Grupo A'),('${retreatB}','${retreat}','${churchB}','Grupo B'),
      ('${groupA}','${event}','${churchA}','Grupo A'),('${groupB}','${event}','${churchB}','Grupo B');
    insert into public.organization_leaders(organization_id,user_id) values ('${org}','${outsiderId}');
    insert into public.congregation_leaders(id,organization_id,church_id,full_name,user_id) values
      ('${entryA}','${org}','${churchA}','Líder A',null),('${entryB}','${org}','${churchB}','Líder B','${outsiderId}');
    insert into public.group_leaders(group_id,user_id) values
      ('${retreatB}','${outsiderId}'),('${groupB}','${outsiderId}');
    insert into app_private.event_leader_roster(event_id,directory_leader_id) values
      ('${retreat}','${entryA}'),('${retreat}','${entryB}'),('${event}','${entryA}'),('${event}','${entryB}');
    insert into app_private.event_pricing_lots(event_id,starts_on,price_cents) values
      ('${retreat}',(now() at time zone 'America/Sao_Paulo')::date-1,28000),
      ('${event}',(now() at time zone 'America/Sao_Paulo')::date-1,28000);
    commit;`;

  return {text,org,retreat,event,retreatA,retreatB,churchA,groupA,groupB,entryA};
}
