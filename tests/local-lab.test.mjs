import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { fixtureSql, participantPortal, retreatPortal } from '../scripts/local-lab-fixture.mjs';

const prepare = fileURLToPath(new URL('../scripts/prepare-local-lab.mjs',import.meta.url));
const run = fileURLToPath(new URL('../scripts/run-local-lab.mjs',import.meta.url));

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

test('fixture local respeita a chave estrangeira, aprovação, cadastro por líder, Pix e revogação', async t => {
  const db=new PGlite();
  t.after(()=>db.close());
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
  const migrations=new URL('../supabase/migrations/',import.meta.url);
  for (const file of (await readdir(migrations)).filter(name=>name.endsWith('.sql')).sort()) {
    await db.exec(await readFile(new URL(file,migrations),'utf8'));
  }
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
  await as(applicant);
  await db.query("select public.submit_leader_access_request($1,'Líder fictício',null,'48900000000',null)",[fixture.churchA]);
  assert.deepEqual(await scope(),[]);
  await as(admin);
  await db.query("select public.decide_leader_access_request($1,'approved',$2,$3)",[applicant,fixture.churchA,fixture.entryA]);
  await as(applicant);
  assert.deepEqual(await scope(),[fixture.groupA,fixture.retreatA].sort());
  const managed=randomUUID();
  await db.query("select public.register_managed_participant($1,$2,'Liderado fictício',20,'48900000001','Contato fictício','48900000002','familiar')",
    [managed,fixture.retreatA]);

  const enroll=(portal,group)=>db.query(`select public.save_retreat_participant_profile(
    $1,20,$2,$3,28000,'48900000001','Contato fictício','48900000002','familiar') as id`,[portal,group,fixture.entryA]);
  await as(person);
  await db.query('select public.complete_account_profile()');
  await assert.rejects(enroll(retreatPortal,fixture.retreatA),{code:'42501',message:'Registration must be created by the assigned leader'});
  const registration=(await enroll(participantPortal,fixture.groupA)).rows[0].id;
  const pix=randomUUID();
  const confirm=()=>db.query(`select public.review_direct_pix(
    $1,'confirmed',(now() at time zone 'America/Sao_Paulo')-interval '2 minutes','Comprovante fictício','organization')`,[pix]);

  await as(applicant);
  await db.query("select public.change_registration_price(p_registration_id=>$1,p_price_cents=>27000,p_reason=>'Ajuste fictício')",[registration]);
  await as(person);
  const submitted=await db.query("select public.prepare_payment($1,$2,5000,current_date,'pix',null,null) as status",[pix,registration]);
  assert.equal(submitted.rows[0].status,'awaiting_receipt');
  await as(applicant);
  await assert.rejects(confirm(),{code:'42501'});
  await as(person);
  const key=(await db.query("select public.prepare_pix_receipt($1,'png') as key",[pix])).rows[0].key;
  await db.query("insert into storage.objects values ('payment-receipts',$1)",[key]);
  await db.query('select public.finish_payment($1)',[pix]);
  await as(outsider);
  assert.deepEqual(await scope(),[fixture.groupB,fixture.retreatB].sort());
  await assert.rejects(confirm(),{code:'42501'});
  assert.deepEqual((await db.query('select name from storage.objects where name=$1',[key])).rows,[]);
  await as(applicant);
  await confirm();
  assert.deepEqual((await db.query('select name from storage.objects where name=$1',[key])).rows,[{name:key}]);
  const saldo=await db.query('select registration_id,price_cents,confirmed_cents::int from public.registration_balances order by price_cents');
  assert.deepEqual(saldo.rows,[
    {registration_id:registration,price_cents:27000,confirmed_cents:5000},
    {registration_id:managed,price_cents:28000,confirmed_cents:0},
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
  const access=await readFile(new URL('../scripts/production-restore-access.sql',import.meta.url),'utf8');
  const cases=(await db.query(access.replace('RECEIPT_PATH','$1'),[key])).rows[0].json_build_object;
  assert.ok(cases.allowed.some(entry=>entry.id===applicant && entry.category==='leader'));
  assert.ok(cases.allowed.some(entry=>entry.id===person && entry.category==='participant'));
  assert.ok(cases.denied.some(entry=>entry.id===outsider && entry.category==='other_church'));
  await as(admin);
  await db.query("select public.decide_leader_access_request($1,'revoked')",[applicant]);
  await as(applicant);
  assert.deepEqual(await scope(),[]);
  assert.deepEqual((await db.query('select name from storage.objects where name=$1',[key])).rows,[]);
});
