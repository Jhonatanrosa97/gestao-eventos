import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const migration = await readFile(new URL('../migrations/20261202000000_foundation.sql', import.meta.url), 'utf8');

const catalog = await readFile(new URL('../migrations/20261203000000_churches_and_events.sql', import.meta.url), 'utf8');

const leaderMigration = await readFile(new URL('../migrations/20261203010000_leader_assignments.sql', import.meta.url), 'utf8');

test('RLS protege leituras e limita cadastros aos administradores da organização', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  // Modela somente a identidade que o PostgREST fornece após validar o JWT.
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
  `);
  await db.exec(migration);
  const rows = [1, 2, 3, 4, 5, 6, 7, 8];
  await db.exec(`
    insert into auth.users values ${rows.map(n => "('" + id(n) + "')").join(',')};
    insert into profiles (id, display_name) values ${rows.map(n => "('" + id(n) + "','Conta " + n + "')").join(',')};
    update profiles set active = false where id = '${id(7)}';
    insert into organizations values ('${id(10)}','Organização A'), ('${id(11)}','Organização B');
    insert into organization_admins values ('${id(10)}','${id(5)}');
    insert into events values
      ('${id(20)}','${id(10)}','Retiro',25000),
      ('${id(21)}','${id(11)}','Congresso',18000),
      ('${id(22)}','${id(10)}','Encontro',20000);
    insert into event_groups values
      ('${id(30)}','${id(20)}','Igreja A'), ('${id(31)}','${id(20)}','Igreja B'),
      ('${id(32)}','${id(21)}','Igreja C'), ('${id(33)}','${id(22)}','Igreja A');
    insert into group_leaders values
      ('${id(30)}','${id(3)}'), ('${id(31)}','${id(4)}'), ('${id(30)}','${id(7)}');
    insert into registrations values
      ('${id(40)}','${id(20)}','${id(30)}','${id(1)}',25000),
      ('${id(41)}','${id(20)}','${id(31)}','${id(2)}',22000),
      ('${id(42)}','${id(21)}','${id(32)}','${id(6)}',18000),
      ('${id(43)}','${id(20)}','${id(30)}','${id(8)}',20000),
      ('${id(44)}','${id(22)}','${id(33)}','${id(1)}',20000);
  `);

  await db.exec(catalog);
  await db.exec("insert into public.churches(organization_id,name) values ('"+id(11)+"','Igreja externa')");

  async function as(user) {
    await db.exec('reset role; set role authenticated');
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [id(user)]);
  }
  async function ids(table) {
    return (await db.query('select id from ' + table + ' order by id')).rows.map(row => row.id);
  }

  await as(1);
  assert.deepEqual(await ids('registrations'), [id(40), id(44)]);
  assert.deepEqual(await ids('profiles'), [id(1)]);
  assert.deepEqual(await ids('event_groups'), [id(30), id(33)]);
  await assert.rejects(db.exec('update registrations set price_cents = 0'), {code: '42501'});

  await as(3);
  assert.deepEqual(await ids('registrations'), [id(40), id(43)]);
  assert.deepEqual(await ids('events'), [id(20)]);
  assert.deepEqual(await ids('event_groups'), [id(30)]);
  await assert.rejects(db.exec(`insert into organization_admins values ('${id(10)}','${id(3)}')`), {code: '42501'});
  await assert.rejects(db.exec('delete from registrations'), {code: '42501'});

  await as(5);
  assert.deepEqual(await ids('organizations'), [id(10)]);
  assert.deepEqual(await ids('registrations'), [id(40), id(41), id(43), id(44)]);
  assert.deepEqual(await ids('events'), [id(20), id(22)]);

  assert.deepEqual(await ids('churches'), []);
  await db.query('insert into churches(organization_id,name) values ($1,$2) returning id', [id(10),'Igreja de teste']);
  assert.equal((await ids('churches')).length, 1);
  await assert.rejects(db.query('insert into churches(organization_id,name) values ($1,$2)', [id(10),' igreja DE teste ']), {code: '23505'});
  await assert.rejects(db.query('insert into churches(organization_id,name) values ($1,$2)', [id(11),'Igreja proibida']), {code: '42501'});
  await assert.rejects(db.query('update churches set organization_id=$1', [id(11)]), {code: '42501'});
  await db.exec("update churches set name='Igreja atualizada'");
  assert.equal((await db.query('select name from churches')).rows[0].name, 'Igreja atualizada');
  await assert.rejects(db.query("insert into events(organization_id,name,default_price_cents,starts_on,ends_on) values ($1,'Datas inválidas',0,'2026-12-05','2026-12-04')",[id(10)]), {code: '23514'});
  await assert.rejects(db.query("insert into events(organization_id,name,default_price_cents) values ($1,'Evento proibido',0)",[id(11)]), {code: '42501'});
  const result = await db.query("insert into events(organization_id,name,default_price_cents) values ($1,'Evento próprio',1000) returning id",[id(10)]);
  const eventId = result.rows[0].id;
  await db.query("update events set name='Evento atualizado' where id=$1", [eventId]);
  assert.equal((await db.query("select name from events where id=$1", [eventId])).rows[0].name, 'Evento atualizado');

  for (const user of [1,3,7]) {
    await as(user);
    assert.deepEqual(await ids('churches'), []);
    await assert.rejects(db.query("insert into churches(organization_id,name) values ($1,'Tentativa')", [id(10)]), {code: '42501'});
    await assert.rejects(db.query("insert into events(organization_id,name,default_price_cents) values ($1,'Tentativa',0)", [id(10)]), {code: '42501'});
    assert.equal((await db.query("update events set name='Tentativa' where id=$1 returning id", [id(20)])).rows.length,0);
  }

  await as(7);
  for (const table of ['profiles','organizations','events','event_groups','registrations']) {
    assert.deepEqual(await ids(table), []);
  }
  assert.deepEqual((await db.query('select * from group_leaders')).rows, []);

  await db.exec('reset role');
  await db.exec(leaderMigration);
  const churchA = (await db.query("select id from churches where name='Igreja atualizada'")).rows[0].id;
  const churchB = (await db.query("insert into churches(organization_id,name) values ($1,'Igreja B vinculada') returning id",[id(10)])).rows[0].id;
  const foreignChurch = (await db.query("select id from churches where name='Igreja externa'")).rows[0].id;
  const assign = (event, church, leader, active = true) => db.query(
    'select public.set_church_leader($1,$2,$3,$4)',[event, church, leader, active],
  );
  await as(5);
  assert.deepEqual((await db.query('select user_id from organization_leaders order by user_id')).rows.map(x=>x.user_id),
    [id(3),id(4),id(7)]);
  await assign(id(20),churchA,id(3));
  await assign(id(20),churchA,id(3));
  await assign(id(20),churchB,id(4));
  await assign(id(22),churchB,id(4));
  await assert.rejects(assign(id(20),foreignChurch,id(3)), {code:'42501'});
  await assert.rejects(assign(id(21),foreignChurch,id(3)), {code:'42501'});
  await assert.rejects(assign(id(20),churchA,id(7)), {code:'42501'});
  await assert.rejects(assign(id(20),churchA,id(8)), {code:'42501'});
  assert.equal((await db.query("select count(*)::integer as count from group_leaders l join event_groups g on g.id=l.group_id where g.church_id is not null")).rows[0].count,3);

  await as(3);
  assert.deepEqual(await ids('churches'),[churchA]);
  assert.deepEqual(await ids('events'),[id(20)]);
  assert.deepEqual(await ids('registrations'),[id(40),id(43)]);
  assert.deepEqual((await db.query('select distinct church_id from event_groups where church_id is not null')).rows,[{church_id:churchA}]);
  assert.deepEqual((await db.query('select distinct user_id from group_leaders')).rows,[{user_id:id(3)}]);
  await assert.rejects(assign(id(20),churchB,id(3)), {code:'42501'});

  await as(4);
  assert.deepEqual(await ids('churches'),[churchB]);
  assert.deepEqual(await ids('events'),[id(20),id(22)]);
  assert.deepEqual(await ids('registrations'),[id(41)]);
  assert.deepEqual((await db.query('select distinct church_id from event_groups where church_id is not null')).rows,[{church_id:churchB}]);

  await as(5);
  await assign(id(22),churchB,id(4),false);
  await assign(id(22),churchB,id(4),false);
  await as(4);
  assert.deepEqual(await ids('events'),[id(20)]);

  await db.exec('reset role; set role anon');
  await assert.rejects(ids('events'), {code: '42501'});

  await db.exec('reset role');
  await assert.rejects(db.exec(`insert into registrations values
    ('${id(45)}','${id(21)}','${id(30)}','${id(2)}',100)`), {code: '23503'});
  await assert.rejects(db.exec(`insert into registrations values
    ('${id(45)}','${id(20)}','${id(30)}','${id(1)}',100)`), {code: '23505'});
});
