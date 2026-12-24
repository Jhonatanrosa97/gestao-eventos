import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { productionPause, productionResume } from '../scripts/prepare-production-release.mjs';
import { fixtureSql, participantPortal, retreatPortal } from '../scripts/local-lab-fixture.mjs';

const prepare = fileURLToPath(new URL('../scripts/prepare-local-lab.mjs',import.meta.url));
const run = fileURLToPath(new URL('../scripts/run-local-lab.mjs',import.meta.url));

const migrations = new URL('../supabase/migrations/',import.meta.url);
const releaseMigrations = [
  '20261219183512_internal_registration_release_and_canonical_pricing.sql',
  '20261219191120_official_calendar_and_assigned_prices.sql',
];

async function createLocalDatabase(db) {
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema auth to authenticated;
    create schema storage;
    create table storage.buckets(id text primary key,name text,public boolean,file_size_limit integer,allowed_mime_types text[]);
    create table storage.objects(bucket_id text references storage.buckets(id),name text,primary key(bucket_id,name));
    alter table storage.objects enable row level security;
    grant usage on schema storage to authenticated;
    grant select,insert on storage.objects to authenticated;
  `);
}

async function applyMigrations(db,files) {
  for (const file of files) await db.exec(await readFile(new URL(file,migrations),'utf8'));
}

async function applyBaseline(db) {
  // This fixture applies the original release steps itself. The browser fixture
  // covers the subsequent production phases and the current finance candidate.
  const files=(await readdir(migrations)).filter(name=>name.endsWith('.sql')
    && name.slice(0,14)<='20261219191120' && !releaseMigrations.includes(name));
  await applyMigrations(db,files.sort());
}

test('preparação e pré-requisitos aceitam aliases da mesma pasta temporária sem perder o isolamento', async () => {
  const scratch = await mkdtemp(join(tmpdir(),'eed-path-test-'));
  try {
    const temporary = join(scratch,'temporary');
    const alias = join(scratch,'temporary-alias');
    const emptyPath = join(scratch,'empty-path');
    await mkdir(temporary);
    await mkdir(emptyPath);
    await symlink(temporary,alias,'dir');
    // The empty PATH stops the subprocess before it can contact Docker on any machine.
    const env = {...process.env,TMPDIR:alias,PATH:emptyPath};
    const invoke = (script,...args) => spawnSync(process.execPath,[script,...args],{env,encoding:'utf8'});
    const prepared = invoke(prepare);
    assert.equal(prepared.status,0,prepared.stderr);
    const lab = prepared.stdout.trim();
    assert.equal(await realpath(lab),lab);

    const manifestPath = join(lab,'lab.json');
    const manifest = JSON.parse(await readFile(manifestPath,'utf8'));
    assert.equal(manifest.source.workdir,join(lab,'source'));
    assert.equal(manifest.target.workdir,join(lab,'target'));

    // Reproduce manifests produced before prepare canonicalized the temp directory.
    const aliasedLab = join(alias,basename(lab));
    for (const name of ['source','target']) manifest[name].workdir=join(aliasedLab,name);
    await writeFile(manifestPath,JSON.stringify(manifest));
    const accepted = invoke(run,aliasedLab);
    assert.equal(accepted.status,1);
    assert.match(accepted.stderr,/pré-requisitos: Docker CLI:/);

    manifest.source.workdir=temporary;
    await writeFile(manifestPath,JSON.stringify(manifest));
    const rejected = invoke(run,aliasedLab);
    assert.equal(rejected.status,1);
    assert.match(rejected.stderr,/Diretório de trabalho da origem: o caminho aponta para fora/);

    await writeFile(manifestPath,'{"token":"fixture-nao-imprimir"');
    const invalid = invoke(run,aliasedLab);
    assert.equal(invalid.status,1);
    assert.match(invalid.stderr,/Manifesto lab.json: o arquivo não contém JSON válido/);
    assert.doesNotMatch(invalid.stderr,/fixture-nao-imprimir/);
  } finally {
    await rm(scratch,{recursive:true,force:true});
  }
});

test('retomada local relata comando, saída e SQLSTATE sem imprimir SQL ou credenciais', async t => {
  const scratch=await mkdtemp(join(tmpdir(),'eed-diagnostic-test-'));
  t.after(()=>rm(scratch,{recursive:true,force:true}));
  const env={...process.env,TMPDIR:scratch,PATH:scratch,DOCKER_HOST:''};
  const invoke=(script,...args)=>spawnSync(process.execPath,[script,...args],{env,encoding:'utf8'});
  const prepared=invoke(prepare);
  assert.equal(prepared.status,0,prepared.stderr);
  const {source}=JSON.parse(await readFile(join(prepared.stdout.trim(),'lab.json'),'utf8'));
  await writeFile(join(scratch,'docker'),`#!/bin/sh
case "$1" in
  --version|info) exit 0 ;;
  context) printf 'unix:///fixture/docker.sock\\n' ;;
  ps) printf 'supabase_db_${source.id}\\n' ;;
  exec)
    printf '%s\\n' 'ERROR:  23503: insert violates foreign key constraint "congregation_leaders_organization_id_user_id_fkey"' 'DETAIL: senha-ficticia-omitida'
    printf '%s\\n' 'ERROR:  23503: insert violates foreign key constraint "congregation_leaders_organization_id_user_id_fkey"' 'DETAIL: token-ficticio-omitido' >&2
    exit 1 ;;
  *) exit 99 ;;
esac
`,{mode:0o700});
  await writeFile(join(scratch,'supabase'),`#!/bin/sh
case "$1" in
  --version) printf '3.6.0\\n' ;;
  status) printf '%s\\n' '{"API_URL":"${source.api}","PUBLISHABLE_KEY":"anon-ficticio-omitido","SECRET_KEY":"chave-ficticia-omitida"}' ;;
  *) exit 99 ;;
esac
`,{mode:0o700});
  const resumed=invoke(run,'--resume-after-auth');
  assert.equal(resumed.status,1);
  assert.equal(resumed.stdout,'');
  assert.match(resumed.stderr,/retomada após Auth: docker exec -i supabase_db_eed-source-[a-f0-9]+ psql/);
  assert.match(resumed.stderr,/\[SQL omitido\] — saída 1, SQLSTATE 23503, chave estrangeira violada/);
  assert.doesNotMatch(resumed.stderr,/fictici[oa]-omitid[oa]|select jsonb_build_object|DETAIL:/);
});

test('fixture local aprova rascunho, separa as liberações e cobre recebimento, histórico e revogação', async t => {
  const db=new PGlite();
  t.after(()=>db.close());
  await createLocalDatabase(db);
  await applyBaseline(db);
  const [admin,outsider,applicant,person]=Array.from({length:4},()=>randomUUID());
  for (const id of [admin,outsider,applicant,person]) {
    await db.query("insert into auth.users values ($1,'fixture@example.invalid',now(),'{\"account_display_name\":\"Pessoa fictícia\"}')",[id]);
  }
  const fixture=fixtureSql(admin,outsider);
  const orgLink=fixture.text.match(/insert into public\.organization_leaders[^;]+;/)[0];
  const oldOrder=fixture.text.replace(orgLink,'').replace('    commit;',orgLink+'\n    commit;');
  await assert.rejects(db.exec(oldOrder),{
    code:'23503',constraint:'congregation_leaders_organization_id_user_id_fkey',
  });
  await db.exec('rollback');
  assert.equal((await db.query('select count(*)::int as n from public.organizations')).rows[0].n,0);
  await db.exec(fixture.text);

  async function as(id) {
    await db.exec('reset role; set role authenticated');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);
  }
  const scope=async()=> (await db.query('select group_id from public.financial_scope')).rows.map(row=>row.group_id).sort();
  const registration=randomUUID(), managed=randomUUID(), payment=randomUUID(), oldInvite=randomUUID();
  await as(person);
  await db.query('select public.complete_account_profile()');
  await db.exec('reset role');
  await db.query('insert into public.registrations(id,event_id,group_id,participant_id,price_cents,assigned_directory_leader_id) values ($1,$2,$3,$4,27000,$5)',
    [registration,fixture.event,fixture.groupA,person,fixture.entryA]);
  await as(admin);
  const {token}=(await db.query("select public.create_invitation('fixture@example.invalid','Convite anterior',$1,$2,28000) as token",
    [fixture.org,fixture.groupA])).rows[0];
  await db.query("update public.events set status='draft' where id=$1",[fixture.retreat]);
  await db.exec('reset role');
  await db.exec(productionPause);
  const guards=async()=> (await db.query(`
    select tgrelid,tgfoid,tgenabled from pg_trigger where tgname='eed_release_write_pause' order by tgrelid
  `)).rows;
  const before=await guards();
  assert.equal(before.length,18);
  await applyMigrations(db,releaseMigrations);
  assert.deepEqual(await guards(),before);
  assert.equal((await db.query("select count(*)::int as count from app_private.event_operation_releases")).rows[0].count,0);
  assert.deepEqual((await db.query('select * from public.read_event_lots($1)',[retreatPortal])).rows,[]);
  const calendar=()=>db.query(`select public.save_financial_lot($1,null,'Lote fictício',
    (now() at time zone 'America/Sao_Paulo')-interval '1 day',
    (now() at time zone 'America/Sao_Paulo')+interval '1 day',28000,10000,5000,null) as id`,[fixture.retreat]);
  const register=(group=fixture.retreatA)=>db.query("select public.register_managed_participant($1,$2,'Liderado fictício',20,'48900000001','Contato fictício','48900000002','familiar')",
    [managed,group]);
  const availability=async()=> (await db.query('select * from public.read_event_operation_status($1)',[fixture.retreat])).rows[0];
  const operation=()=>db.query(`select public.create_financial_operation($1,$2,'payment','organization',5000,'pix',
    (now() at time zone 'America/Sao_Paulo')-interval '2 minutes',null,'Comprovante fictício','png',$3) as receipt`,
    [payment,fixture.retreatA,JSON.stringify([{registration_id:managed,amount_cents:5000}])]);

  await as(person);
  await assert.rejects(db.query('select public.accept_invitation($1)',[token]),{code:'22023'});
  assert.equal((await db.query('select public.is_active_leader_invitation($1) as available',[token])).rows[0].available,false);
  await assert.rejects(db.query("select public.save_retreat_participant_profile($1,20,$2,$3,28000,'48900000001','Contato fictício','48900000002','familiar')",
    [participantPortal,fixture.groupA,fixture.entryA]),{code:'42501'});
  await assert.rejects(db.query("select public.prepare_payment($1,$2,5000,current_date,'pix',null,null)",[oldInvite,registration]),{code:'42501'});
  assert.equal((await db.query('select registration_id from public.registration_balances where registration_id=$1',[registration])).rows.length,1);
  await as(applicant);
  await db.query("select public.submit_leader_access_request($1,'Líder fictício',null,'48900000000',null)",[fixture.churchA]);
  assert.deepEqual(await scope(),[]);
  await as(admin);
  await db.query("select public.decide_leader_access_request($1,'approved',$2,$3)",[applicant,fixture.churchA,fixture.entryA]);
  await assert.rejects(calendar(),{code:'PT503'});
  await as(applicant);
  assert.deepEqual(await scope(),[fixture.groupA,fixture.retreatA].sort());
  assert.deepEqual(await availability(),{participant_writes:false,current_lot_ready:false,calendar_writes:false});
  await assert.rejects(register(),{code:'PT503'});
  await assert.rejects(register(fixture.retreatB),{code:'42501'});

  await db.exec('reset role');
  await db.query('insert into app_private.event_operation_releases(event_id,calendar_setup) values ($1,true)',[fixture.retreat]);
  await as(admin);
  const lot=(await calendar()).rows[0].id;
  assert.deepEqual(await availability(),{participant_writes:false,current_lot_ready:false,calendar_writes:true});
  assert.deepEqual((await db.query('select * from public.read_event_lots($1)',[retreatPortal])).rows,[]);
  await db.exec('reset role');
  await db.query('update app_private.event_operation_releases set calendar_setup=false,calendar_published=true,internal_registration=true where event_id=$1',[fixture.retreat]);
  await as(applicant);
  assert.deepEqual(await availability(),{participant_writes:true,current_lot_ready:true,calendar_writes:false});
  assert.equal((await db.query('select price_cents from public.read_event_lots($1)',[retreatPortal])).rows[0].price_cents,28000);
  await register();
  await register();
  await db.query("select public.update_managed_participant($1,'Liderado corrigido',21,'48900000001','Contato fictício','48900000002','familiar')",[managed]);
  assert.deepEqual((await db.query('select initial_financial_lot_id,price_cents,financial_lot_eligible from public.registrations where id=$1',[managed])).rows,
    [{initial_financial_lot_id:lot,price_cents:28000,financial_lot_eligible:true}]);
  await assert.rejects(operation(),{code:'PT503'});
  await assert.rejects(db.query("select public.change_registration_price($1,27000,'Ajuste fictício')",[managed]),{code:'PT503'});
  await db.exec('reset role');
  assert.deepEqual(await guards(),before);
  assert.equal((await db.query('select count(*)::int as pending from app_private.event_write_permits')).rows[0].pending,0);
  for (const bucket of ['payment-receipts','financial-receipts']) {
    await assert.rejects(db.query('insert into storage.objects values ($1,$2)',[bucket,'arquivo-ficticio.png']),{code:'PT503'});
  }

  // A retomada financeira é ensaiada exclusivamente neste banco descartável.
  await db.exec(productionResume);
  await db.query('update app_private.event_operation_releases set internal_registration=false where event_id=$1',[fixture.retreat]);
  await as(applicant);
  await assert.rejects(db.query("select public.update_managed_participant($1,'Outro nome',20,'48900000001','Contato fictício','48900000002','familiar')",[managed]),{code:'PT503'});
  const key=(await operation()).rows[0].receipt;
  await db.query("insert into storage.objects values ('financial-receipts',$1)",[key]);
  await db.query('select public.submit_financial_operation($1)',[payment]);
  const confirm=()=>db.query(`select public.review_financial_operation(
    $1,'confirmed',(now() at time zone 'America/Sao_Paulo')-interval '2 minutes','Conferência fictícia')`,[payment]);
  await assert.rejects(confirm(),{code:'42501'});
  await as(outsider);
  assert.deepEqual(await scope(),[fixture.groupB,fixture.retreatB].sort());
  assert.deepEqual((await db.query('select name from storage.objects where name=$1',[key])).rows,[]);
  await assert.rejects(confirm(),{code:'42501'});
  await as(admin);
  await confirm();
  await as(applicant);
  assert.deepEqual((await db.query('select name from storage.objects where name=$1',[key])).rows,[{name:key}]);
  const saldo=await db.query('select registration_id,price_cents,confirmed_cents::int from public.registration_balances order by price_cents');
  assert.deepEqual(saldo.rows,[
    {registration_id:registration,price_cents:27000,confirmed_cents:0},
    {registration_id:managed,price_cents:28000,confirmed_cents:5000},
  ]);
  await db.exec('reset role');
  const checks=await readFile(new URL('../scripts/production-restore-checks.sql',import.meta.url),'utf8');
  const results=await db.exec(checks);
  const restored=results.flatMap(result=>result.rows).find(row=>row.json_build_object).json_build_object;
  assert.equal(restored.registrations,2);
  assert.equal(restored.payments,1);
  assert.equal(restored.balance_mismatches,0);
  assert.equal(restored.invalid_payments,0);
  assert.equal(restored.foreign_key_violations,0);
  assert.equal(restored.rls_enabled,true);
  await as(admin);
  await db.query("update public.events set status='closed' where id=$1",[fixture.retreat]);
  await as(applicant);
  assert.equal((await db.query('select status from public.events where id=$1',[fixture.retreat])).rows[0].status,'closed');
  await assert.rejects(register(),{code:'22023'});
  await as(admin);
  await db.query("select public.decide_leader_access_request($1,'revoked')",[applicant]);
  await as(applicant);
  assert.deepEqual(await scope(),[]);
  assert.deepEqual((await db.query('select name from storage.objects where name=$1',[key])).rows,[]);
});

test('agenda oficial respeita viradas, Pix de garantia e preço atribuído com PostgreSQL', async t => {
  const db=new PGlite();
  t.after(()=>db.close());
  await createLocalDatabase(db);
  await applyBaseline(db);
  const [admin,outsider]=[randomUUID(),randomUUID()];
  for (const id of [admin,outsider]) {
    await db.query("insert into auth.users values ($1,'calendario@example.invalid',now(),'{}')",[id]);
  }
  const fixture=fixtureSql(admin,outsider);
  await db.exec(fixture.text);
  await db.query("update public.events set status='draft' where id=$1",[fixture.retreat]);
  await db.exec(productionPause);
  const triggerState=async()=> (await db.query(`select tgrelid,tgfoid,tgenabled from pg_trigger
    where tgname='eed_release_write_pause' order by tgrelid`)).rows;
  const before=await triggerState();
  assert.equal(before.length,18);
  await applyMigrations(db,releaseMigrations);
  assert.deepEqual(await triggerState(),before);

  const calendar=JSON.parse(await readFile(new URL('../config/alta-frequencia-2027-lotes.json',import.meta.url),'utf8'));
  assert.equal(calendar.eventKey,retreatPortal);
  const as=async id=>{
    await db.exec('reset role; set role authenticated');
    await db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);
  };
  await db.query('insert into app_private.event_operation_releases(event_id,calendar_setup) values ($1,true)',[fixture.retreat]);
  await as(admin);
  const saveLot=(lot,endsBefore=lot.endsBefore,startsOn=lot.startsOn)=>db.query(`
    select public.save_financial_lot($1,null,$2,$3::date::timestamp,$4::date::timestamp,$5,$6,$7,null,$8,$9) as id`,
    [fixture.retreat,lot.name,startsOn,endsBefore,lot.priceCents,lot.pixDepositCents,
      lot.minimumDepositCents,lot.balanceDueOn,lot.creditInstallments]);
  const lotIds=[];
  for (const lot of calendar.lots) lotIds.push((await saveLot(lot)).rows[0].id);
  await assert.rejects(saveLot(calendar.lots[2],null,'2027-02-01'),{code:'23P01'});
  await assert.rejects(saveLot(calendar.lots[2],null,'2027-03-01'),{code:'23P01'});
  assert.deepEqual((await db.query('select * from public.read_event_lots($1)',[retreatPortal])).rows,[]);
  await db.exec('reset role');
  await db.query('update app_private.event_operation_releases set calendar_setup=false,calendar_published=true where event_id=$1',[fixture.retreat]);

  const publicLots=(await db.query(`select starts_on::text,ends_on::text,price_cents,pix_deposit_cents,
    balance_due_on::text,credit_installments from public.read_event_lots($1)`,[retreatPortal])).rows;
  assert.deepEqual(publicLots,calendar.lots.map(lot=>({starts_on:lot.startsOn,ends_on:lot.lastDay,price_cents:lot.priceCents,
    pix_deposit_cents:lot.pixDepositCents,balance_due_on:lot.balanceDueOn,credit_installments:lot.creditInstallments})));
  await as(admin);
  const adminLots=(await db.query(`select id,price_cents,minimum_deposit_cents from public.read_financial_lot_schedule($1)`,
    [fixture.retreat])).rows;
  assert.deepEqual(adminLots,calendar.lots.map((lot,i)=>({id:lotIds[i],price_cents:lot.priceCents,minimum_deposit_cents:lot.minimumDepositCents})));
  await db.exec('reset role');
  await db.exec("set timezone='UTC';");
  const borderCases=[
    ['2026-12-06 23:59:59.999999',null],['2026-12-07 00:00:00',25000],
    ['2027-01-04 00:00:00',25000],['2027-01-04 23:59:59.999999',25000],
    ['2027-01-05 00:00:00',26000],['2027-01-05 23:59:59.999999',26000],
    ['2027-01-08 00:00:00',26000],['2027-01-08 23:59:59.999999',26000],['2027-01-09 00:00:00',26000],
    ['2027-02-01 00:00:00',26000],['2027-02-01 23:59:59.999999',26000],
    ['2027-02-02 00:00:00',27000],['2027-02-02 23:59:59.999999',27000],['2028-02-02 00:00:00',27000],
  ];
  for (const [local,expected] of borderCases) {
    const {price}=(await db.query('select (app_private.financial_lot_for($1,$2::timestamp at time zone $3)).price_cents as price',
      [fixture.retreat,local,calendar.timeZone])).rows[0];
    assert.equal(price,expected,local);
  }
  assert.deepEqual((await db.query(`select ((app_private.financial_lot_for($1,'2027-02-02T02:59:59.999999Z')).price_cents) as before,
    ((app_private.financial_lot_for($1,'2027-02-02T03:00:00Z')).price_cents) as after`,[fixture.retreat])).rows[0],
    {before:26000,after:27000});
  await assert.rejects(db.query("insert into storage.objects values ('financial-receipts','bloqueado.png')"),{code:'PT503'});
  await assert.rejects(db.query("insert into storage.objects values ('payment-receipts','bloqueado.png')"),{code:'PT503'});
  assert.deepEqual(await triggerState(),before);

  // Fase separada, exclusivamente no banco descartável. Datas efetivas futuras são simuladas
  // na evidência para testar as fronteiras sem depender do relógio da execução.
  await db.exec(productionResume);
  const enroll = async i=>{
    const id=randomUUID();
    await db.query("insert into public.profiles(id,display_name,managed_participant) values ($1,'Pessoa fictícia',true)",[id]);
    await db.query(`insert into public.registrations(id,event_id,group_id,participant_id,price_cents,initial_financial_lot_id)
      values ($1,$2,$3,$1,$4,$5)`,[id,fixture.retreat,fixture.retreatA,calendar.lots[i].priceCents,lotIds[i]]);
    return id;
  };
  const pixOnTime=await enroll(0), paidLate=await enroll(0), secondLot=await enroll(1), thirdLot=await enroll(2);
  const pay=async (registration,cents,method,local)=>{
    const submission=randomUUID(), operation=randomUUID();
    await db.exec('begin');
    try {
      await db.query(`insert into app_private.financial_operations
        (id,group_id,submitted_by,kind,destination,amount_cents,method,reported_at,effective_at,status)
        values ($1,$2,$3,'payment','organization',$4,$5,$6::timestamp at time zone 'America/Sao_Paulo',
          $6::timestamp at time zone 'America/Sao_Paulo','confirmed')`,
        [operation,fixture.retreatA,outsider,cents,method,local]);
      await db.query(`insert into app_private.financial_allocations(operation_id,registration_id,amount_cents,submission_id)
        values($1,$2,$3,$4)`,[operation,registration,cents,submission]);
      await db.query(`insert into public.payment_submissions(id,registration_id,submitted_by,amount_cents,paid_on,method,status,origin)
        values($1,$2,$3,$4,$5::timestamp::date,$6,'confirmed','manual')`,[submission,registration,outsider,cents,local,method]);
      await db.query('insert into public.confirmed_payments(submission_id,amount_cents,confirmed_by) values ($1,$2,$3)',[submission,cents,admin]);
      await db.query(`insert into app_private.financial_operation_history(operation_id,actor_id,action,reason)
        values($1,$2,'confirmed','Conferência fictícia')`,[operation,admin]);
      await db.exec('commit');
    } catch (error) {
      await db.exec('rollback');
      throw error;
    }
    return operation;
  };
  const guarantee=async id=>(await db.query('select lot_id,price_cents,minimum_cents,status from app_private.financial_price_guarantees where registration_id=$1',[id])).rows;
  await pay(pixOnTime,5000,'card','2027-01-04 12:00:00');
  await pay(pixOnTime,5000,'pix','2027-01-04 13:00:00');
  assert.deepEqual(await guarantee(pixOnTime),[]);
  const lastPix=await pay(pixOnTime,5000,'pix','2027-01-04 23:59:59.999999');
  assert.deepEqual(await guarantee(pixOnTime),[{lot_id:lotIds[0],price_cents:25000,minimum_cents:10000,status:'guaranteed'}]);
  await pay(paidLate,6000,'pix','2026-12-06 23:59:59.999999');
  await pay(paidLate,5000,'pix','2027-01-04 23:59:59.999999');
  await pay(paidLate,5000,'pix','2027-01-05 00:00:00');
  assert.deepEqual(await guarantee(paidLate),[]);
  await pay(secondLot,10000,'pix','2027-01-04 23:59:59.999999');
  await pay(thirdLot,10000,'pix','2027-02-02 00:00:00');
  await pay(thirdLot,16000,'card','2027-02-02 08:00:00');
  await assert.rejects(pay(thirdLot,1100,'pix','2027-02-02 09:00:00'),{code:'22023',message:'Credit exceeds balance'});
  assert.deepEqual(await guarantee(secondLot),[]);
  assert.deepEqual(await guarantee(thirdLot),[]);
  const dueAt=async local=>(await db.query(`select app_private.financial_balance_deadline_status(
    $1,$2,25000,$3::timestamp at time zone 'America/Sao_Paulo') as state`,[pixOnTime,calendar.lots[0].balanceDueOn,local])).rows[0].state;
  assert.equal(await dueAt('2027-01-08 00:00:00'),'due');
  assert.equal(await dueAt('2027-01-08 23:59:59.999999'),'due');
  assert.equal(await dueAt('2027-01-09 00:00:00'),'overdue');
  await pay(pixOnTime,5000,'pix','2027-01-08 23:59:59.999999');
  assert.equal(await dueAt('2027-01-08 23:59:59.999999'),'due');
  await pay(pixOnTime,5000,'pix','2027-01-09 00:00:00');
  assert.equal(await dueAt('2027-01-09 00:00:00'),'settled_late');
  await db.query(`update app_private.financial_payment_evidence set effective_at='2027-01-09T02:59:59.999999Z'
    where submission_id=(select id from public.payment_submissions where registration_id=$1 and paid_on='2027-01-09')`,[pixOnTime]);
  assert.equal(await dueAt('2027-01-09 00:00:00'),'settled_on_time');

  const price=async id=>(await db.query('select price_cents from public.registration_balances where registration_id=$1',[id])).rows[0].price_cents;
  assert.deepEqual(await Promise.all([pixOnTime,paidLate,secondLot,thirdLot].map(price)),[25000,25000,26000,27000]);
  await as(admin);
  await db.query("select public.review_financial_operation($1,'reversed',null,'Estorno fictício')",[lastPix]);
  await db.exec('reset role');
  assert.equal((await guarantee(pixOnTime))[0].status,'review');
  await as(admin);
  await assert.rejects(db.query("select public.grant_price_exception($1,$2,5000,'Exceção fictícia')",[paidLate,lotIds[0]]),{code:'22023'});
  const assignedReads=[];
  for (const id of [pixOnTime,paidLate,secondLot,thirdLot]) {
    assignedReads.push((await db.query('select price_cents,status from public.read_registration_lot($1)',[id])).rows[0]);
  }
  assert.deepEqual(assignedReads,[
    {price_cents:25000,status:'review'}, {price_cents:25000,status:'awaiting_deposit'},
    {price_cents:26000,status:'assigned'}, {price_cents:27000,status:'assigned'},
  ]);
  const panel=(await db.query('select price_cents,status,balance_due_on::text from public.read_guarantee_panel($1) where registration_id=$2',
    [fixture.retreat,pixOnTime])).rows[0];
  assert.deepEqual(panel,{price_cents:25000,status:'review',balance_due_on:'2027-01-08'});
  await db.exec('reset role');
  await db.query("update public.events set status='closed' where id=$1",[fixture.retreat]);
  assert.equal((await db.query('select count(*)::int as n from public.read_event_lots($1) where active_today',[retreatPortal])).rows[0].n,0);
});
