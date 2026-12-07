import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const migration = await readFile(new URL('../migrations/20261202000000_foundation.sql', import.meta.url), 'utf8');

const catalog = await readFile(new URL('../migrations/20261203000000_churches_and_events.sql', import.meta.url), 'utf8');

const leaderMigration = await readFile(new URL('../migrations/20261203010000_leader_assignments.sql', import.meta.url), 'utf8');

const invitationMigration = await readFile(new URL('../migrations/20261203020000_invitations.sql', import.meta.url), 'utf8');

const paymentMigration = await readFile(new URL('../migrations/20261203030000_payments.sql', import.meta.url), 'utf8');

const reportMigration = await readFile(new URL('../migrations/20261203040000_financial_reports.sql', import.meta.url), 'utf8');

const pixMigration = await readFile(new URL('../migrations/20261203050000_event_pix.sql', import.meta.url), 'utf8');
const correctionMigration = await readFile(new URL('../migrations/20261203060000_manual_payments_and_reversals.sql', import.meta.url), 'utf8');

const congregationsMigration = await readFile(new URL('../migrations/20261203070000_congregation_directory.sql', import.meta.url), 'utf8');

const brandingMigration = await readFile(new URL('../migrations/20261203080000_event_branding.sql', import.meta.url), 'utf8');

const draftMigration = await readFile(new URL('../migrations/20261203090000_event_drafts_and_price_adjustments.sql', import.meta.url), 'utf8');
const accountMigration = await readFile(new URL('../migrations/20261203100000_account_profiles.sql', import.meta.url), 'utf8');
const participantMigration = await readFile(new URL('../migrations/20261203110000_event_participant_access.sql', import.meta.url), 'utf8');
const lotsMigration = await readFile(new URL('../migrations/20261203120000_event_rosters_and_lots.sql', import.meta.url), 'utf8');
const accountLinksMigration = await readFile(new URL('../migrations/20261203130000_congregation_account_links.sql', import.meta.url), 'utf8');
const retreatContactsMigration = await readFile(new URL('../migrations/20261203140000_retreat_contacts.sql', import.meta.url), 'utf8');

test('RLS protege leituras e limita cadastros aos administradores da organização', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  // Modela somente a identidade que o PostgREST fornece após validar o JWT.
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    grant usage on schema auth to authenticated;
  `);
  await db.exec(migration);
  const rows = [1, 2, 3, 4, 5, 6, 7, 8];
  await db.exec(`
    insert into auth.users(id) values ${rows.map(n => "('" + id(n) + "')").join(',')};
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

  await db.exec('reset role');
  await db.exec(invitationMigration);
  const targets = [50,51,52,53];
  const email = n => 'convite' + n + '@example.com';
  for (const target of targets) {
    await db.query('insert into auth.users(id,email,email_confirmed_at) values ($1,$2,now())',[id(target),email(target)]);
  }
  await db.query('update auth.users set email_confirmed_at=null where id=$1',[id(53)]);
  const groupA = (await db.query('select id from event_groups where event_id=$1 and church_id=$2',[id(20),churchA])).rows[0].id;
  const groupB = (await db.query('select id from event_groups where event_id=$1 and church_id=$2',[id(20),churchB])).rows[0].id;
  const invite = async (target, group, price, org=id(10)) => (await db.query(
    'select public.create_invitation($1,$2,$3,$4,$5) as token',[email(target),'Convidado '+target,org,group,price],
  )).rows[0].token;
  const accept = async (token) => (await db.query('select public.accept_invitation($1) as role',[token])).rows[0].role;

  await as(5);
  const leaderToken = await invite(50,null,null);
  const expired = await invite(52,groupB,1000);
  const unconfirmed = await invite(53,groupB,1000);
  await as(3);
  const participantToken = await invite(51,groupA,17550);
  const revoked = await invite(52,groupA,20000);
  await assert.rejects(invite(51,groupB,17550),{code:'42501'});
  await assert.rejects(invite(50,null,null),{code:'42501'});
  await assert.rejects(invite(51,groupA,-1),{code:'22023'});
  await assert.rejects(invite(51,groupA,200,id(11)),{code:'42501'});
  await assert.rejects(db.query('select * from app_private.invitations'),{code:'42501'});

  await as(50);
  await assert.rejects(accept(participantToken),{code:'22023'});
  assert.equal(await accept(leaderToken),'leader');
  assert.deepEqual((await db.query('select organization_id from organization_leaders')).rows,[{organization_id:id(10)}]);
  assert.deepEqual(await ids('events'),[]);
  await as(51);
  await assert.rejects(accept(leaderToken),{code:'22023'});
  assert.equal(await accept(participantToken),'participant');
  assert.equal(await accept(participantToken),'participant');
  assert.deepEqual((await db.query('select group_id,price_cents from registrations')).rows,[{group_id:groupA,price_cents:17550}]);
  await as(5);
  const duplicate = await invite(51,groupB,1);
  await as(51);
  await assert.rejects(accept(duplicate),{code:'23505'});
  assert.deepEqual((await db.query('select group_id,price_cents from registrations')).rows,[{group_id:groupA,price_cents:17550}]);

  await as(4);
  assert.deepEqual((await db.query('select id from profiles where id=$1',[id(51)])).rows,[]);
  await as(3);
  assert.deepEqual((await db.query('select id from profiles where id=$1',[id(51)])).rows,[{id:id(51)}]);
  await as(5);
  await assign(id(20),churchA,id(3),false);
  await db.exec('reset role');
  await db.query("update app_private.invitations set expires_at=now()-interval '1 day' where token_hash=sha256(convert_to($1,'UTF8'))",[expired]);
  await as(52);
  await assert.rejects(accept(expired),{code:'22023'});
  await assert.rejects(accept(revoked),{code:'22023'});
  await as(53);
  await assert.rejects(accept(unconfirmed),{code:'22023'});

  await db.exec(`
    reset role;
    create schema storage;
    create table storage.buckets(id text primary key,name text,public boolean,file_size_limit integer,allowed_mime_types text[]);
    create table storage.objects(bucket_id text references storage.buckets(id),name text,primary key(bucket_id,name));
    alter table storage.objects enable row level security;
    grant usage on schema storage to authenticated,anon;
    grant select,insert on storage.objects to authenticated;
  `);
  await db.exec(paymentMigration);
  const prepare = async (payment, amount, extension = null, registration = id(40)) => (await db.query(
    "select public.prepare_payment($1,$2,$3,'2026-12-01','pix',null,$4) as result",[id(payment),registration,amount,extension],
  )).rows[0].result;
  const finish = payment => db.query('select public.finish_payment($1)',[id(payment)]);
  const review = (payment, decision, reason=null) => db.query('select public.review_payment($1,$2,$3)',[id(payment),decision,reason]);
  const balance = async () => {
    const row = (await db.query('select confirmed_cents,pending_cents,balance_cents,excess_cents from registration_balances where registration_id=$1',[id(40)])).rows[0];
    return row ? Object.values(row).map(Number) : null;
  };
  await as(1);
  assert.deepEqual(await balance(),[0,0,25000,0]);
  await assert.rejects(prepare(60,1000,null,id(41)),{code:'42501'});
  await assert.rejects(prepare(60,0),{code:'22023'});
  await assert.rejects(prepare(60,1000,'svg'),{code:'22023'});
  assert.equal(await prepare(60,5400,'png'),'draft');
  await assert.rejects(finish(60),{code:'22023'});
  await db.query("insert into storage.objects values ('payment-receipts',$1)",[id(60)+'.png']);
  await as(3);
  assert.deepEqual((await db.query('select name from storage.objects')).rows,[]);
  await assert.rejects(review(60,'confirmed'),{code:'22023'});
  await as(1);
  await finish(60);
  await finish(60);
  assert.equal(await prepare(60,5400,'png'),'pending');
  assert.deepEqual(await balance(),[0,5400,25000,0]);
  await assert.rejects(review(60,'confirmed'),{code:'42501'});
  await assert.rejects(db.exec("update payment_submissions set status='confirmed'"),{code:'42501'});

  for (const actor of [2,4,5]) {
    await as(actor);
    await assert.rejects(review(60,'confirmed'),{code:'42501'});
    if (actor !== 5) {
      assert.equal(await balance(),null);
      assert.deepEqual((await db.query('select name from storage.objects')).rows,[]);
    }
  }
  await as(3);
  assert.deepEqual((await db.query('select name from storage.objects')).rows,[{name:id(60)+'.png'}]);
  await review(60,'confirmed');
  await review(60,'confirmed');
  await assert.rejects(review(60,'rejected','Mudança indevida'),{code:'22023'});
  await as(1);
  assert.deepEqual(await balance(),[5400,0,19600,0]);
  await prepare(61,2500);
  await prepare(62,8000);
  assert.deepEqual(await balance(),[5400,10500,19600,0]);
  await as(3);
  await assert.rejects(review(61,'rejected'),{code:'22023'});
  await review(61,'rejected','Comprovante não corresponde ao valor.');
  await as(1);
  assert.deepEqual(await balance(),[5400,8000,19600,0]);
  await as(3);
  await review(62,'confirmed');
  await as(1);
  assert.deepEqual(await balance(),[13400,0,11600,0]);
  await prepare(63,12000);
  await as(3);
  await review(63,'confirmed');
  await as(1);
  assert.deepEqual(await balance(),[25400,0,0,400]);
  await db.exec('reset role');
  assert.equal((await db.query('select count(*)::int as count from app_private.payment_audit where submission_id=$1',[id(60)])).rows[0].count,2);

  await as(8);
  await prepare(64,3000,null,id(43));
  await db.exec('reset role');
  await db.exec(reportMigration);
  const report = async (org=null,event=null,group=null,state=null,offset=0,limit=25)=>(await db.query(
    'select public.read_financial_report($1,$2,$3,$4,$5,$6) as report',[org,event,group,state,offset,limit],
  )).rows[0].report;
  await as(3);
  const groupReport = await report(id(10),id(20),id(30));
  assert.equal(groupReport.total,2);
  assert.equal(groupReport.confirmed_cents,25400);
  assert.equal(groupReport.pending_cents,3000);
  assert.equal(groupReport.balance_cents,20000);
  assert.equal(groupReport.excess_cents,400);
  assert.deepEqual(groupReport.rows.map(r=>r.registration_id),[id(40),id(43)]);
  assert.equal((await report(null,id(20),null,'excess')).total,1);
  assert.equal((await report(null,id(20),null,'partial')).total,0);
  assert.equal((await report()).total,2);
  assert.equal((await report(null,id(20),id(31))).total,0);
  const secondPage = await report(null,null,null,null,1,1);
  assert.equal(secondPage.total,2);
  assert.deepEqual(secondPage.rows.map(r=>r.registration_id),[id(43)]);
  const confirmed = await db.query("select amount_cents from confirmed_payment_report_rows where paid_on between '2026-12-01' and '2026-12-01' order by amount_cents");
  assert.deepEqual(confirmed.rows.map(r=>r.amount_cents),[5400,8000,12000]);
  assert.deepEqual((await db.query("select * from confirmed_payment_report_rows where paid_on >= '2026-12-02'")).rows,[]);
  assert.deepEqual((await db.query('select distinct group_id from financial_scope')).rows,[{group_id:id(30)}]);

  await as(4);
  assert.equal((await report()).total,1);
  assert.equal((await report(null,id(20),id(30))).total,0);
  assert.deepEqual((await db.query('select * from confirmed_payment_report_rows')).rows,[]);
  await as(5);
  assert.equal((await report(id(10),id(20))).total,4);
  assert.equal((await report(id(11))).total,0);
  await as(1);
  assert.equal((await report()).total,0);
  assert.deepEqual((await db.query('select * from financial_report_rows')).rows,[]);
  assert.deepEqual((await db.query('select * from financial_scope')).rows,[]);

  await db.exec('reset role');
  await db.exec(pixMigration);
  await db.exec(correctionMigration);

  const config = (event,key) => db.query(
    "insert into event_payment_settings(event_id,pix_key_type,pix_key,recipient_name,accepts_receipts) values ($1,'email',$2,'Organização fictícia',false) returning event_id",
    [event,key],
  );
  await as(5);
  await config(id(20),'retreat-a@example.invalid');
  await config(id(22),'retreat-b@example.invalid');
  await assert.rejects(config(id(21),'externa@example.invalid'),{code:'42501'});
  await assert.rejects(db.exec("update event_payment_settings set recipient_name=null"),{code:'23514'});
  await db.query("update event_payment_settings set instructions='Simulação de pagamento' where event_id=$1",[id(20)]);
  await as(3);
  assert.deepEqual((await db.query('select pix_key from event_payment_settings')).rows,[{pix_key:'retreat-a@example.invalid'}]);
  assert.equal((await db.query("update event_payment_settings set pix_key='indevida@example.invalid' returning event_id")).rows.length,0);
  await as(6);
  assert.deepEqual((await db.query('select pix_key from event_payment_settings')).rows,[]);
  await as(1);
  assert.deepEqual((await db.query('select pix_key from event_payment_settings order by pix_key')).rows,[
    {pix_key:'retreat-a@example.invalid'},{pix_key:'retreat-b@example.invalid'},
  ]);
  await assert.rejects(prepare(70,300,'png'),{code:'22023'});
  assert.equal(await prepare(60,5400,'png'),'confirmed');
  assert.equal(await prepare(70,300),'pending');
  assert.deepEqual((await db.query('select name from storage.objects')).rows,[{name:id(60)+'.png'}]);

  const record = (payment, amount=5000, acknowledged=true, registration=id(43)) => db.query(
    "select public.record_manual_payment($1,$2,$3,'2026-12-01','cash','Recebimento fictício',$4)",
    [id(payment),registration,amount,acknowledged],
  );
  const reverse = (payment, reason='Correção fictícia', acknowledged=true) => db.query(
    'select public.reverse_payment($1,$2,$3)',[id(payment),reason,acknowledged],
  );
  const totalsFor = async id => (await db.query(
    'select confirmed_cents,pending_cents,balance_cents from registration_balances where registration_id=$1',[id],
  )).rows.map(row=>Object.values(row).map(Number));

  for (const actor of [4,5,8]) {
    await as(actor);
    await assert.rejects(record(71),{code:'42501'});
    await assert.rejects(reverse(60),{code:'42501'});
  }
  await as(3);
  await assert.rejects(record(71,5000,false),{code:'22023'});
  await assert.rejects(record(71,0),{code:'22023'});
  await record(71);
  await record(71);
  await assert.rejects(record(71,5100),{code:'42501'});
  assert.deepEqual(await totalsFor(id(43)),[[5000,3000,15000]]);
  assert.equal((await db.query('select count(*)::int as count from confirmed_payment_report_rows where submission_id=$1',[id(71)])).rows[0].count,1);
  await assert.rejects(reverse(71,' '),{code:'22023'});
  await assert.rejects(reverse(71,'Correção fictícia',false),{code:'22023'});
  await assert.rejects(reverse(64),{code:'22023'});
  await reverse(71);
  await reverse(71,'Não sobrescrever');
  await record(71);
  assert.deepEqual(await totalsFor(id(43)),[[0,3000,20000]]);
  assert.deepEqual((await db.query('select * from confirmed_payment_report_rows where submission_id=$1',[id(71)])).rows,[]);
  assert.deepEqual((await db.query('select origin,status,reversal_reason,reversed_by from payment_submissions where id=$1',[id(71)])).rows,[
    {origin:'manual',status:'reversed',reversal_reason:'Correção fictícia',reversed_by:id(3)},
  ]);
  await reverse(60);
  assert.deepEqual(await totalsFor(id(40)),[[20000,300,5000]]);
  await as(8);
  assert.deepEqual(await totalsFor(id(43)),[[0,3000,20000]]);
  assert.equal((await db.query('select status from payment_submissions where id=$1',[id(71)])).rows[0].status,'reversed');
  await db.exec('reset role');
  assert.equal((await db.query('select count(*)::int as count from confirmed_payments where submission_id=$1',[id(71)])).rows[0].count,1);
  assert.deepEqual((await db.query('select action from app_private.payment_audit where submission_id=$1 order by action',[id(71)])).rows.map(x=>x.action),[
    'manual_confirmed','reversed',
  ]);
  assert.deepEqual((await db.query("select fields_changed from app_private.event_payment_settings_audit where event_id=$1 and fields_changed <> array['created']",[id(20)])).rows,[
    {fields_changed:['instructions']},
  ]);

  await db.exec('reset role');
  await db.exec(congregationsMigration);
  const denomination = (await db.query("insert into denominations(code,name) values ('TEST','Denominação fictícia') returning id")).rows[0].id;
  await db.query('update organizations set denomination_id=$1 where id=$2',[denomination,id(10)]);
  const directoryMember = (church,user,org=id(10)) => db.query(
    "insert into congregation_leaders(church_id,organization_id,full_name,user_id) values ($1,$2,'Responsável fictício',$3) returning id",
    [church,org,user],
  );
  await as(5);
  assert.deepEqual(await ids('denominations'),[denomination]);
  assert.deepEqual((await db.query('select church_id,registration_count from congregation_event_counts where event_id=$1 and church_id=$2',[id(20),churchA])).rows.map(r=>[r.church_id,Number(r.registration_count)]),[[churchA,1]]);
  await db.query("insert into churches(organization_id,name) values ($1,'Nova congregação fictícia')",[id(10)]);
  assert.equal((await db.query("select active from churches where name='Nova congregação fictícia'")).rows[0].active,true);
  await assert.rejects(assign(id(20),churchA,id(3)),{code:'42501'});
  const placeholder=(await directoryMember(churchA,null)).rows[0].id;
  assert.equal((await db.query('select user_id from congregation_leaders where id=$1',[placeholder])).rows[0].user_id,null);
  await assert.rejects(directoryMember(foreignChurch,id(3)),{code:'23503'});
  await assert.rejects(directoryMember(churchA,id(6)),{code:'23503'});
  await db.query('update congregation_leaders set user_id=$1 where id=$2',[id(3),placeholder]);
  const leaderB = (await directoryMember(churchB,id(4))).rows[0].id;
  await assign(id(20),churchA,id(3));
  await assign(id(20),churchB,id(4));
  await assert.rejects(assign(id(20),churchB,id(3)),{code:'42501'});
  await db.query('update churches set active=false where id=$1',[churchA]);
  await assert.rejects(assign(id(22),churchA,id(3)),{code:'42501'});
  await as(3);
  assert.deepEqual(await ids('churches'),[churchA]);
  assert.equal((await db.query('select id from congregation_leaders')).rows.length,0);
  assert.equal((await db.query('select church_id from congregation_event_counts')).rows.length,0);
  assert.equal((await db.query('select count(*)::int as count from registrations where group_id=$1',[groupA])).rows[0].count,1);
  assert.equal((await db.query('select count(*)::int as count from registrations where group_id=$1',[groupB])).rows[0].count,0);
  await as(4);
  assert.deepEqual(await ids('churches'),[churchB]);
  assert.equal((await db.query('select count(*)::int as count from registrations where group_id=$1',[groupA])).rows[0].count,0);
  await as(5);
  await db.query('update congregation_leaders set active=false where id=$1',[leaderB]);
  await db.query('update congregation_leaders set active=true where id=$1',[leaderB]);
  await as(4);
  assert.deepEqual(await ids('churches'),[]);
  await as(51);
  assert.deepEqual((await db.query('select group_id,price_cents from registrations')).rows,[{group_id:groupA,price_cents:17550}]);

  await db.exec('reset role');
  await db.exec(brandingMigration);
  await as(5);
  assert.deepEqual((await db.query('select branding_key from events where id=$1',[id(20)])).rows,[{branding_key:null}]);
  await db.query("update events set branding_key='retreat-fixture' where id=$1",[id(20)]);
  assert.equal((await db.query("update events set branding_key='other' where id=$1 returning id",[id(21)])).rows.length,0);
  await assert.rejects(db.query("update events set branding_key='../invalid' where id=$1",[id(20)]),{code:'23514'});
  await as(3);
  assert.equal((await db.query("update events set branding_key='another-theme' where id=$1 returning id",[id(20)])).rows.length,0);
  await as(51);
  assert.deepEqual((await db.query('select branding_key from events')).rows,[{branding_key:'retreat-fixture'}]);

  await db.exec('reset role');
  await db.exec(draftMigration);
  await as(5);
  const draft = (await db.query(
    "insert into events(organization_id,name,default_price_cents,status,dates_confirmed,starts_on,ends_on,venue,city,state_code,branding_key) values ($1,'Retiro fictício em rascunho',25000,'draft',false,'2027-02-09','2027-02-12','Centro fictício','Turvo','SC','retreat-fixture') returning id,ends_on-starts_on+1 as days",
    [id(10)],
  )).rows[0];
  assert.equal(draft.days,4);
  await assert.rejects(assign(draft.id,churchB,id(4)),{code:'22023'});
  await assert.rejects(db.query("update events set status='draft' where id=$1",[id(20)]),{code:'22023'});
  const registrationId = (await db.query('select id from registrations where participant_id=$1',[id(51)])).rows[0].id;
  const adjust = (price,reason) => db.query('select public.change_registration_price($1,$2,$3)',[registrationId,price,reason]);
  await as(4);
  assert.deepEqual((await db.query('select id from events where id=$1',[draft.id])).rows,[]);
  await assert.rejects(adjust(10000,'Líder de outro grupo'),{code:'42501'});
  await as(51);
  assert.deepEqual((await db.query('select id from events where id=$1',[draft.id])).rows,[]);
  await assert.rejects(adjust(10000,'Preço próprio'),{code:'42501'});
  await as(3);
  await assert.rejects(adjust(19990,' '),{code:'22023'});
  await adjust(19990,'Condição individual de teste');
  await adjust(19990,'Repetição sem duplicar o histórico');
  await as(51);
  assert.deepEqual(await totalsFor(registrationId),[[0,0,19990]]);
  await db.exec('reset role');
  assert.deepEqual((await db.query('select previous_cents,new_cents,actor_id from app_private.registration_price_audit where registration_id=$1',[registrationId])).rows,
    [{previous_cents:17550,new_cents:19990,actor_id:id(3)}]);

  await db.exec(accountMigration);
  await db.query("insert into auth.users(id,raw_user_meta_data) values ($1,jsonb_build_object('account_display_name','Pessoa fictícia','role','admin'))",[id(80)]);
  await as(80);
  await db.query('select public.complete_account_profile()');
  assert.deepEqual(await ids('profiles'),[]);
  await db.exec('reset role');
  await db.query('update auth.users set email_confirmed_at=now() where id=$1',[id(80)]);
  await as(80);
  await db.query('select public.complete_account_profile()');
  await db.query('select public.complete_account_profile()');
  assert.deepEqual((await db.query('select display_name from profiles')).rows,[{display_name:'Pessoa fictícia'}]);
  assert.deepEqual(await ids('events'),[]);
  assert.deepEqual(await ids('registrations'),[]);
  assert.deepEqual((await db.query('select user_id from organization_admins')).rows,[]);

  await db.exec('reset role');
  await db.exec(participantMigration);
  await db.exec(`
    insert into organizations(id,name) values ('${id(90)}','Organização do portal fictício');
    insert into organization_admins(organization_id,user_id) values ('${id(90)}','${id(5)}');
    insert into churches(id,organization_id,name) values
      ('${id(91)}','${id(90)}','Congregação do portal'),('${id(92)}','${id(90)}','Congregação de outro evento');
    insert into events(id,organization_id,name,default_price_cents,status,participant_portal_key) values
      ('${id(93)}','${id(90)}','Retiro do portal fictício',25000,'draft','retiro-ficticio'),
      ('${id(94)}','${id(90)}','Evento paralelo fictício',30000,'open','paralelo-ficticio');
    insert into event_groups(id,event_id,name,church_id) values
      ('${id(95)}','${id(94)}','Grupo paralelo','${id(92)}');
    insert into group_leaders values ('${id(95)}','${id(3)}');
  `);
  const enroll = (group = null, leader = null, age = 20, expected = 25000) => db.query(
    'select public.save_portal_participant($1,$2,$3,$4,$5) as id',['retiro-ficticio',age,group,leader,group ? expected : null],
  );
  const portalLeaders = () => db.query("select leader_id,church_id from public.list_portal_leaders('retiro-ficticio') order by leader_id");
  await as(80);
  assert.deepEqual((await portalLeaders()).rows,[]);
  await assert.rejects(enroll(id(95),id(3)),{code:'22023'});
  await assert.rejects(enroll(null,null,121),{code:'22023'});
  assert.equal((await enroll()).rows[0].id,null);
  assert.deepEqual((await db.query("select event_status,declared_age from public.read_event_portal('retiro-ficticio')")).rows,
    [{event_status:'draft',declared_age:20}]);
  assert.deepEqual(await ids('registrations'),[]);

  await db.exec('reset role');
  await db.exec(`
    update events set status='open' where id='${id(93)}';
    insert into event_groups(id,event_id,name,church_id) values ('${id(96)}','${id(93)}','Grupo portal','${id(91)}');
    insert into group_leaders values ('${id(96)}','${id(3)}'),('${id(96)}','${id(4)}');
  `);
  await as(80);
  assert.deepEqual((await portalLeaders()).rows,[{leader_id:id(3),church_id:id(91)},{leader_id:id(4),church_id:id(91)}]);
  await assert.rejects(enroll(id(95),id(3)),{code:'42501'});
  await assert.rejects(enroll(id(96),id(6)),{code:'42501'});
  await assert.rejects(enroll(id(96),id(3),20,20000),{code:'22023'});
  const portalRegistration = (await enroll(id(96),id(3))).rows[0].id;
  assert.equal((await enroll(id(96),id(3))).rows[0].id,portalRegistration);
  await assert.rejects(enroll(id(96),id(4)),{code:'23505'});
  assert.deepEqual(await ids('events'),[id(93)]);
  assert.deepEqual((await db.query('select price_cents,assigned_leader_id from registrations')).rows,
    [{price_cents:25000,assigned_leader_id:id(3)}]);
  await db.exec('reset role');
  await db.query("insert into payment_submissions(id,registration_id,submitted_by,amount_cents,paid_on,method,status) values ($1,$2,$3,1000,'2026-12-03','pix','pending')",[id(97),portalRegistration,id(80)]);
  const portalAges = () => db.query('select declared_age from public.read_group_participant_ages($1)',[id(96)]);
  const updatePortalPrice = () => db.query("select public.change_registration_price($1,21000,'Teste de vínculo')",[portalRegistration]);
  const reviewPortalPayment = () => db.query("select public.review_payment($1,'confirmed',null)",[id(97)]);
  await as(4);
  assert.deepEqual((await portalLeaders()).rows,[]);
  await assert.rejects(enroll(),{code:'42501'});
  assert.deepEqual((await portalAges()).rows,[]);
  assert.deepEqual((await db.query('select id from registrations where id=$1',[portalRegistration])).rows,[]);
  assert.deepEqual((await db.query('select id from payment_submissions where id=$1',[id(97)])).rows,[]);
  await assert.rejects(updatePortalPrice(),{code:'42501'});
  await assert.rejects(reviewPortalPayment(),{code:'42501'});
  await as(3);
  assert.deepEqual((await portalAges()).rows,[{declared_age:20}]);
  await updatePortalPrice();
  await reviewPortalPayment();
  await as(5);
  assert.deepEqual((await portalAges()).rows,[{declared_age:20}]);

  await db.exec('reset role');
  await db.exec(lotsMigration);
  await db.exec(`
    insert into public.events(id,organization_id,name,default_price_cents,status,participant_portal_key)
      values ('${id(201)}','${id(90)}','Retiro com lotes fictício',25000,'draft','retiro-lotes-teste');
    insert into public.organization_leaders values ('${id(90)}','${id(3)}'),('${id(90)}','${id(4)}');
    insert into public.congregation_leaders(id,church_id,organization_id,full_name,user_id)
      values ('${id(202)}','${id(91)}','${id(90)}','Líder a vincular',null),
             ('${id(203)}','${id(91)}','${id(90)}','Outro líder fictício','${id(4)}');
    insert into app_private.event_leader_roster values ('${id(201)}','${id(202)}'),('${id(201)}','${id(203)}');
    insert into app_private.event_pricing_lots(event_id,starts_on,price_cents,pix_deposit_cents,balance_due_on,credit_installments)
      values ('${id(201)}','2026-12-07',25000,10000,'2027-01-08',true),
             ('${id(201)}','2027-01-05',26000,null,null,false),
             ('${id(201)}','2027-02-02',27000,null,null,false);
  `);
  const byDate=(date)=>db.query('select (app_private.event_lot_at($1,$2::date)).price_cents as price',[id(201),date]);
  for (const [date,price] of [['2026-12-06',null],['2026-12-07',25000],['2027-01-04',25000],['2027-01-05',26000],['2027-02-01',26000],['2027-02-02',27000]]) {
    assert.equal((await byDate(date)).rows[0].price,price);
  }
  const planned=()=>db.query('select leader_name,linked from public.read_prepared_event_roster($1) order by linked',[id(201)]);
  const signupForLots=(group,leader,price)=>db.query("select public.save_portal_participant('retiro-lotes-teste',20,$1,$2,$3) as id",[group,leader,price]);
  const lotPortalLeaders=()=>db.query("select leader_id,group_id from public.list_portal_leaders('retiro-lotes-teste') order by leader_id");
  await as(5);
  assert.deepEqual((await planned()).rows,[{leader_name:'Líder a vincular',linked:false},{leader_name:'Outro líder fictício',linked:true}]);
  await as(80);
  assert.deepEqual((await planned()).rows,[]);
  assert.deepEqual((await lotPortalLeaders()).rows,[]);
  await assert.rejects(signupForLots(id(96),id(202),25000),{code:'22023'});
  await db.exec('reset role');
  await db.query("update app_private.event_pricing_lots set starts_on=(now() at time zone 'America/Sao_Paulo')::date-1,balance_due_on=(now() at time zone 'America/Sao_Paulo')::date+2 where event_id=$1 and starts_on='2026-12-07'",[id(201)]);
  await db.query("update app_private.event_pricing_lots set starts_on=(now() at time zone 'America/Sao_Paulo')::date+5 where event_id=$1 and starts_on='2027-01-05'",[id(201)]);
  await db.query("update app_private.event_pricing_lots set starts_on=(now() at time zone 'America/Sao_Paulo')::date+9 where event_id=$1 and starts_on='2027-02-02'",[id(201)]);
  await db.query("update public.events set status='open' where id=$1",[id(201)]);
  await as(80);
  const plannedOptions=(await lotPortalLeaders()).rows;
  assert.deepEqual(plannedOptions.map(option=>option.leader_id),[id(202),id(203)]);
  const preparedGroup=plannedOptions[0].group_id;
  const lotRegistration=(await signupForLots(preparedGroup,id(202),25000)).rows[0].id;
  await as(4);
  assert.deepEqual((await db.query('select id from registrations where id=$1',[lotRegistration])).rows,[]);
  const {rows:[standardInvite]}=await db.query("select public.create_standard_price_invitation('second-lot@example.com','Inscrição fictícia',$1,$2) as token",[id(90),preparedGroup]);
  await db.exec('reset role');
  await db.query('update congregation_leaders set user_id=$1 where id=$2',[id(3),id(202)]);
  await db.query("update app_private.event_pricing_lots set starts_on=(now() at time zone 'America/Sao_Paulo')::date where event_id=$1 and price_cents=26000",[id(201)]);
  await as(3);
  assert.deepEqual((await db.query('select price_cents,assigned_directory_leader_id from registrations where id=$1',[lotRegistration])).rows,
    [{price_cents:25000,assigned_directory_leader_id:id(202)}]);
  await db.exec('reset role');
  await db.query("insert into auth.users(id,email,email_confirmed_at) values ($1,'second-lot@example.com',now())",[id(204)]);
  await as(204);
  await db.query('select public.accept_invitation($1)',[standardInvite.token]);
  assert.deepEqual((await db.query('select price_cents from registrations')).rows,[{price_cents:26000}]);

  await db.exec('reset role');
  await db.exec(accountLinksMigration);
  await db.exec(`
    insert into public.congregation_leaders(id,church_id,organization_id,full_name)
      values ('${id(205)}','${id(91)}','${id(90)}','Líder com convite fictício');
    insert into app_private.event_leader_roster values ('${id(201)}','${id(205)}');
    insert into auth.users(id,email,email_confirmed_at) values
      ('${id(206)}','link-leader@example.com',null),
      ('${id(207)}','different-leader@example.com',now()),
      ('${id(208)}','second-participant@example.com',now()),
      ('${id(209)}','leader-invite-participant@example.com',now());
    insert into public.profiles(id,display_name) values ('${id(208)}','Participante sob o líder convidado');
  `);
  const issueLeaderLink=()=>db.query("select public.create_congregation_leader_invitation($1,'link-leader@example.com') as token",[id(205)]);
  const pendingLeaderInvites=()=>db.query('select directory_leader_id from public.read_pending_congregation_invites($1)',[id(91)]);
  await as(4);
  await assert.rejects(issueLeaderLink(),{code:'42501'});
  assert.deepEqual((await pendingLeaderInvites()).rows,[]);
  await as(5);
  const firstLink=(await issueLeaderLink()).rows[0].token;
  const secondLink=(await issueLeaderLink()).rows[0].token;
  assert.deepEqual((await pendingLeaderInvites()).rows,[{directory_leader_id:id(205)}]);
  await as(207);
  await assert.rejects(accept(secondLink),{code:'22023'});
  await as(206);
  await assert.rejects(accept(secondLink),{code:'22023'});
  await db.exec('reset role');
  await db.query('update auth.users set email_confirmed_at=now() where id=$1',[id(206)]);
  await as(206);
  await assert.rejects(accept(firstLink),{code:'22023'});
  assert.equal(await accept(secondLink),'leader');
  assert.equal(await accept(secondLink),'leader');
  assert.deepEqual((await db.query('select group_id from group_leaders')).rows,[{group_id:preparedGroup}]);
  assert.deepEqual((await db.query('select user_id from organization_admins')).rows,[]);
  const invitedByLeader=(await db.query("select public.create_standard_price_invitation('leader-invite-participant@example.com','Convidado fictício',$1,$2) as token",[id(90),preparedGroup])).rows[0].token;
  await as(209);
  assert.equal(await accept(invitedByLeader),'participant');
  await as(208);
  const otherRegistration=(await signupForLots(preparedGroup,id(205),26000)).rows[0].id;
  const visiblePreparedRegistrations=()=>db.query('select participant_id from registrations where group_id=$1 order by participant_id',[preparedGroup]);
  await as(206);
  assert.deepEqual((await visiblePreparedRegistrations()).rows,[{participant_id:id(208)},{participant_id:id(209)}]);
  await assert.rejects(updatePortalPrice(),{code:'42501'});
  await as(3);
  assert.deepEqual((await visiblePreparedRegistrations()).rows,[{participant_id:id(80)}]);
  await assert.rejects(db.query("select public.change_registration_price($1,21000,'Não autorizado')",[otherRegistration]),{code:'42501'});
  await as(5);
  assert.equal((await visiblePreparedRegistrations()).rows.length,4);
  assert.deepEqual((await pendingLeaderInvites()).rows,[]);

  await db.exec('reset role');
  await db.exec(`
    insert into public.organizations(id,name) values ('${id(230)}','Organização fictícia para acesso duplo');
    insert into public.churches(id,organization_id,name) values ('${id(231)}','${id(230)}','Congregação de teste');
    insert into public.events(id,organization_id,name,default_price_cents,status,participant_portal_key)
      values ('${id(232)}','${id(230)}','Retiro em rascunho fictício',25000,'draft','rascunho-ficticio-duplo');
    insert into public.congregation_leaders(id,church_id,organization_id,full_name)
      values ('${id(233)}','${id(231)}','${id(230)}','Pessoa administradora e líder');
    insert into app_private.event_leader_roster values ('${id(232)}','${id(233)}');
    insert into auth.users(id,email,email_confirmed_at) values
      ('${id(234)}','dual-account@example.com',null),
      ('${id(235)}','another-account@example.com',now());
    insert into app_private.initial_administrator_claims(organization_id,directory_leader_id,email)
      values ('${id(230)}','${id(233)}','dual-account@example.com');
  `);
  const finishProfile=()=>db.query('select public.complete_account_profile()');
  await as(235);
  await finishProfile();
  assert.deepEqual((await db.query('select user_id from organization_admins')).rows,[]);
  await as(234);
  await finishProfile();
  assert.deepEqual((await db.query('select user_id from organization_admins')).rows,[]);
  await db.exec('reset role');
  await db.query('update auth.users set email_confirmed_at=now() where id=$1',[id(234)]);
  await as(234);
  await finishProfile();
  await finishProfile();
  assert.deepEqual((await db.query('select user_id from organization_admins')).rows,[{user_id:id(234)}]);
  assert.deepEqual((await db.query('select user_id from congregation_leaders')).rows,[{user_id:id(234)}]);
  assert.deepEqual(await ids('event_groups'),[]);
  assert.deepEqual((await db.query("select public.event_portal_is_open('rascunho-ficticio-duplo') as open")).rows,[{open:false}]);

  await db.exec('reset role');
  await db.exec(retreatContactsMigration);
  const saveContacts = (key,phone='(48) 99999-0123',group=null,leader=null,price=null) =>
    db.query('select public.save_retreat_participant_profile($1,20,$2,$3,$4,$5,$6,$7,$8) as registration',
      [key,group,leader,price,phone,'  Contato fictício  ','+55 (48) 99999-0456','familiar']);
  const readContacts = () => db.query('select * from public.read_registration_retreat_contacts($1)',[portalRegistration]);
  const contactsExpected = [{
    participant_phone:'48999990123',emergency_contact_name:'Contato fictício',
    emergency_contact_phone:'+5548999990456',emergency_contact_relationship:'familiar',
  }];
  await as(80);
  assert.equal((await saveContacts('rascunho-ficticio-duplo')).rows[0].registration,null);
  assert.equal((await db.query("select count(*)::int as count from public.read_my_retreat_contacts('rascunho-ficticio-duplo')")).rows[0].count,1);
  await assert.rejects(saveContacts('rascunho-ficticio-duplo',undefined,id(96),id(3),25000),{code:'22023'});
  assert.deepEqual((await db.query('select id from registrations where event_id=$1',[id(232)])).rows,[]);
  await assert.rejects(saveContacts('retiro-ficticio','(48) linha inválida'),{code:'23514'});
  await saveContacts('retiro-ficticio');
  assert.deepEqual((await db.query("select * from public.read_my_retreat_contacts('retiro-ficticio')")).rows,contactsExpected);
  await as(4);
  assert.deepEqual((await readContacts()).rows,[]);
  assert.deepEqual((await db.query("select * from public.read_my_retreat_contacts('retiro-ficticio')")).rows,[]);
  await as(3);
  assert.deepEqual((await readContacts()).rows,contactsExpected);
  await as(5);
  assert.deepEqual((await readContacts()).rows,contactsExpected);

  await db.exec('reset role; set role anon');
  await assert.rejects(readContacts(),{code:'42501'});
  await assert.rejects(db.query('select public.complete_account_profile()'),{code:'42501'});
  assert.deepEqual((await db.query("select public.event_portal_is_open('retiro-ficticio') as open")).rows,[{open:true}]);
  await assert.rejects(portalLeaders(),{code:'42501'});
  await assert.rejects(ids('events'), {code: '42501'});
  await assert.rejects(accept(participantToken), {code:'42501'});
  await assert.rejects(report(), {code:'42501'});
  await assert.rejects(db.query('select pix_key from event_payment_settings'),{code:'42501'});
  await assert.rejects(record(71),{code:'42501'});
  await assert.rejects(ids('denominations'),{code:'42501'});

  await db.exec('reset role');
  await assert.rejects(db.exec(`insert into registrations values
    ('${id(45)}','${id(21)}','${id(30)}','${id(2)}',100)`), {code: '23503'});
  await assert.rejects(db.exec(`insert into registrations values
    ('${id(45)}','${id(20)}','${id(30)}','${id(1)}',100)`), {code: '23505'});

  await t.test('restaura inscrições, financeiro e permissões em uma segunda base fictícia', async t => {
    const archive = await db.dumpDataDir('gzip');
    const restored = new PGlite({loadDataDir:archive});
    t.after(() => restored.close());
    for (const query of [
      'select * from registrations order by id',
      'select * from payment_submissions order by id',
      'select * from registration_balances order by registration_id',
      'select * from group_leaders order by group_id, user_id',
      'select * from storage.objects order by bucket_id, name',
    ]) {
      const expected = (await db.query(query)).rows;
      assert.ok(expected.length > 0, query);
      assert.deepEqual((await restored.query(query)).rows, expected, query);
    }
    await restored.exec('set role authenticated');
    for (const [leader, participants] of [[3, [80]], [206, [208, 209]]]) {
      await restored.query("select set_config('request.jwt.claim.sub', $1, false)", [id(leader)]);
      const {rows} = await restored.query(
        'select participant_id from registrations where group_id=$1 order by participant_id', [preparedGroup],
      );
      assert.deepEqual(rows.map(row => row.participant_id), participants.map(id));
    }
  });
});
