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

test('RLS protege leituras e limita cadastros aos administradores da organização', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  // Modela somente a identidade que o PostgREST fornece após validar o JWT.
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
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

  await db.exec('reset role; set role anon');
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
});
