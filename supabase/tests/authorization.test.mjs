import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const migration = await readFile(new URL('../migrations/20261202000000_foundation.sql', import.meta.url), 'utf8');

test('RLS limita leituras por conta e rejeita escritas pelo cliente', async t => {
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

  await as(7);
  for (const table of ['profiles','organizations','events','event_groups','registrations']) {
    assert.deepEqual(await ids(table), []);
  }
  assert.deepEqual((await db.query('select * from group_leaders')).rows, []);

  await db.exec('reset role; set role anon');
  await assert.rejects(ids('events'), {code: '42501'});

  await db.exec('reset role');
  await assert.rejects(db.exec(`insert into registrations values
    ('${id(45)}','${id(21)}','${id(30)}','${id(2)}',100)`), {code: '23503'});
  await assert.rejects(db.exec(`insert into registrations values
    ('${id(45)}','${id(20)}','${id(30)}','${id(1)}',100)`), {code: '23505'});
});
