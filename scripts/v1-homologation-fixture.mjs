import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { fixtureSql } from './local-lab-fixture.mjs';

export const apiUrl = 'http://127.0.0.1:55431';
export const appUrl = 'http://127.0.0.1:5517';
export const mailUrl = 'http://127.0.0.1:55434';
const container = process.env.EED_QA_CONTAINER;
assert.match(container ?? '',/^supabase_db_evento-v1-qa-[a-z0-9]{4,10}$/);
const migrationPath = new URL('../supabase/migrations/', import.meta.url);

export function localSql(text) {
  const result = spawnSync('docker', [
    '--context','colima','exec','-i',container,'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres',
  ], {input:text, encoding:'utf8', maxBuffer:2_000_000});
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error('Falha no PostgreSQL descartável. ' +
      (result.stderr.match(/^(?:ERROR|FATAL|DETAIL):.*$/m)?.[0] ?? 'Confira o container local.'));
  }
  return result.stdout.trim();
}

export async function setupFixture() {
  const windowDir = process.env.EED_QA_WINDOW;
  assert.ok(windowDir,'Informe EED_QA_WINDOW com a pasta do roteiro revisado.');
  const configs = Object.fromEntries((await readFile(process.env.EED_QA_STATUS,'utf8')).split(/\r?\n/)
    .filter(line => /^[A-Z_]+=.*/.test(line))
    .map(line => {
      const [,name,value] = line.match(/^([A-Z_]+)="?(.*?)"?$/);
      return [name,value];
    }));
  assert.equal(configs.API_URL,apiUrl,'Parada por divergência da URL da caixa descartável.');
  assert.ok(configs.PUBLISHABLE_KEY?.startsWith('sb_publishable_'),'Chave pública local indisponível.');
  assert.ok(configs.SERVICE_ROLE_KEY || configs.SECRET_KEY,'Chave administrativa local indisponível.');
  const administration = createClient(apiUrl,configs.SERVICE_ROLE_KEY ?? configs.SECRET_KEY,{
    auth:{persistSession:false,autoRefreshToken:false},
  });
  assert.equal(localSql("select to_regclass('public.profiles') is null;"),'t','Use um banco descartável recém-iniciado.');
  const migrations = (await readdir(migrationPath)).filter(file => file.endsWith('.sql')).sort();
  const apply = async path => {
    const name = typeof path === 'string' ? path.split('/').at(-1) : path.pathname.split('/').at(-1);
    try { localSql(await readFile(path,'utf8')); }
    catch (error) { throw new Error(name + ' — ' + error.message); }
  };

  for (const file of migrations.filter(name => name < '20261219' && !name.startsWith('20261203121000'))) {
    await apply(new URL(file,migrationPath));
  }
  const guards = await readFile(join(windowDir,'pause-status.sql'),'utf8');
  const readGuards = () => localSql('select row_to_json(x) from (' + guards.trim().replace(/;$/,'') + ') x;');
  const paused = () => assert.deepEqual(JSON.parse(readGuards()),
    {tables_present:18,protected_tables:18,missing:[]});
  const stamp = randomBytes(4).toString('hex');
  const suffix = '@example.test';
  const identitiesForTest = Object.fromEntries(['admin','applicant','outsider','invite'].map(role=>[role,{
    email:'eed-qa-'+stamp+'-'+role+suffix,
    password:randomBytes(20).toString('base64url')+'-7A',
  }]));
  for (const role of ['admin','outsider']) {
    const identity = identitiesForTest[role];
    const {data,error} = await administration.auth.admin.createUser({...identity,email_confirm:true});
    if (error) throw new Error('Não foi possível provisionar a conta fictícia '+role+' ('+error.code+').');
    identity.id=data.user.id;
  }
  const fixture=fixtureSql(identitiesForTest.admin.id,identitiesForTest.outsider.id);
  localSql(fixture.text);
  await apply(join(windowDir,'pause.sql'));
  paused();
  const identities = () => localSql(`
    select tgrelid,tgfoid,tgenabled from pg_trigger
    where tgname='eed_release_write_pause' order by tgrelid;
  `);
  const before = identities();
  const candidate = migrations.filter(name => name.startsWith('20261219'));
  assert.deepEqual(candidate.map(name => name.slice(0,14)),
    ['20261219140659','20261219142021','20261219180754','20261219183512','20261219191120']);
  for (const file of candidate) await apply(new URL(file,migrationPath));
  const operational = migrations.filter(name => /scope_manual_receipts|minimum_entry_lot_guarantee|prevent_duplicate_enrollment/.test(name));
  assert.deepEqual(operational.map(name => name.slice(0,14)), ['20261223132228','20261224125506','20261224131909']);
  for (const file of operational) {
    await apply(new URL(file,migrationPath));
  }
  const cash=migrations.find(name=>name.startsWith('20261224140926_'));
  if(cash) await apply(new URL(cash,migrationPath));
  const regional=migrations.find(name=>name.endsWith('_regional_receipts_and_remittances.sql'));
  if(regional) await apply(new URL(regional,migrationPath));
  paused();
  assert.equal(identities(),before,'Um gatilho ou seu estado mudou.');

  localSql(`
    update public.events set status='draft' where id='${fixture.retreat}';
    delete from public.event_groups where id='${fixture.retreatA}';
  `);
  paused();

  const signedIn = async role => {
    const client = createClient(apiUrl,configs.PUBLISHABLE_KEY,{
      auth:{persistSession:false,autoRefreshToken:false},
    });
    const identity=identitiesForTest[role];
    const {data,error}=await client.auth.signInWithPassword({email:identity.email,password:identity.password});
    if (error) throw new Error('Login fictício '+role+' falhou ('+error.code+').');
    identity.id=data.user.id;
    return client;
  };
  const calendar = async () => {
    localSql(`insert into app_private.event_operation_releases(event_id,calendar_setup) values ('${fixture.retreat}',true);`);
    const admin=await signedIn('admin');
    const localTime = days => new Date(Date.now()+days*86400000-3*3600000).toISOString().slice(0,19);
    const official = process.env.EED_QA_OFFICIAL_CALENDAR === '1'
      ? JSON.parse(await readFile(new URL('../config/alta-frequencia-2027-lotes.json',import.meta.url),'utf8'))
      : null;
    const lots = official?.lots ?? [{
      name:'Lote fictício de homologação',priceCents:28000,pixDepositCents:10000,minimumDepositCents:5000,
      balanceDueOn:null,creditInstallments:false,
    }];
    for (const lot of lots) {
      const {error} = await admin.rpc('save_financial_lot',{
        p_event:fixture.retreat,p_id:null,p_name:lot.name,
        p_start:official ? lot.startsOn+'T00:00:00' : localTime(-1),
        p_end:official ? (lot.endsBefore ? lot.endsBefore+'T00:00:00' : null) : localTime(1),
        p_price:lot.priceCents,p_official:lot.pixDepositCents,p_minimum:lot.minimumDepositCents,p_notes:null,
        p_balance_due:lot.balanceDueOn,p_installments:lot.creditInstallments,
      });
      assert.equal(error?.code,undefined,'Agenda de homologação não pôde ser configurada.');
    }
    localSql(`update app_private.event_operation_releases set
      calendar_setup=false,calendar_published=true,internal_registration=true,minimum_entry_rule=true where event_id='${fixture.retreat}';`);
    paused();
    const price=Number(localSql(`select (app_private.financial_lot_for('${fixture.retreat}',statement_timestamp())).price_cents;`));
    assert.ok(price,'Nenhum lote vigente na data do ensaio.');
    return {price,official};
  };
  return {fixture, identitiesForTest, signedIn, calendar, paused, migrations:[...candidate,...operational,...(cash?[cash]:[]),...(regional?[regional]:[])], coverage:JSON.parse(readGuards())};
}
