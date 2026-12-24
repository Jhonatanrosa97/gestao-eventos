import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { guardMigration, pauseStatus, productionPause, productionResume } from '../scripts/prepare-production-release.mjs';
import { pauseSql, resumeSql } from '../scripts/local-write-pause.mjs';

test('pausa transacional bloqueia escritas diretas e RPCs com SECURITY DEFINER e preserva leituras', async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(`
    create role authenticated;
    create schema app_private;
    create schema storage;
    create table public.registrations(id int primary key);
    create table public.payment_submissions(id int primary key);
    create table app_private.financial_operations(id int primary key);
    create table storage.objects(bucket_id text, name text);
    insert into storage.objects values ('payment-receipts','existing');
    grant usage on schema storage to authenticated;
    grant select,insert,delete on storage.objects to authenticated;
    grant select,insert on public.registrations,public.payment_submissions to authenticated;
    create function public.confirm_remittance() returns void language sql security definer set search_path='' as
      $$ insert into app_private.financial_operations values (7) $$;
  `);
  await db.exec(pauseSql);
  await db.exec('set role authenticated');
  const mutations=[
    'insert into public.registrations values (1)',
    'insert into public.payment_submissions values (2)',
    "insert into storage.objects values ('payment-receipts','pending')",
    "insert into storage.objects values ('financial-receipts','pending')",
    "delete from storage.objects where bucket_id='payment-receipts'",
    'select public.confirm_remittance()',
  ];
  for (const mutation of mutations) {
    await assert.rejects(db.exec(mutation),{code:'PT503',message:'EED_WRITES_PAUSED'});
  }
  assert.deepEqual((await db.query("select name from storage.objects where bucket_id='payment-receipts'")).rows,[{name:'existing'}]);
  await db.exec("insert into storage.objects values ('unrelated','other')");
  await db.exec('reset role');
  await db.exec(resumeSql);
  await db.exec('set role authenticated');
  for (const mutation of mutations) await db.exec(mutation);
  await db.exec('reset role');
  const count=async table=>Number((await db.query('select count(*) from '+table)).rows[0].count);
  assert.equal(await count('public.registrations'),1);
  assert.equal(await count('public.payment_submissions'),1);
  assert.equal(await count('app_private.financial_operations'),1);
  assert.equal(await count('storage.objects'),2);
  const removed=await db.query("select to_regnamespace('eed_release_pause') as maintenance");
  assert.equal(removed.rows[0].maintenance,null);
});
test('pausa da publicação mantém o acesso e cobre novas tabelas antes do commit', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema storage;
    create schema app_private;
    create table public.profiles (id int);
    create table public.registrations (id int);
    create table storage.objects (bucket_id text);
  `);
  const status = async () => (await db.query(pauseStatus)).rows[0];
  await db.exec(productionPause);
  assert.deepEqual(await status(), { tables_present: 2, protected_tables: 2, missing: [] });
  await db.exec('insert into public.profiles values (1)');
  await assert.rejects(db.exec('insert into public.registrations values (1)'), { code:'PT503' });
  await assert.rejects(db.exec("insert into storage.objects values ('financial-receipts')"), { code:'PT503' });
  const staged = guardMigration('begin;\ncreate table app_private.financial_operations (id int);\ncommit;\n');
  await db.exec(staged);
  assert.deepEqual(await status(), { tables_present: 3, protected_tables: 3, missing: [] });
  await assert.rejects(db.exec('insert into app_private.financial_operations values (1)'), { code:'PT503' });
  await assert.rejects(db.exec('truncate public.registrations'), { code:'PT503' });
  await db.exec(productionResume);
  assert.equal((await status()).protected_tables, 0);
  await db.exec("insert into public.registrations values (1); insert into app_private.financial_operations values (1);");
});
