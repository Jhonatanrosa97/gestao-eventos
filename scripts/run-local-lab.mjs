import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { createClient } from '@supabase/supabase-js';
import { createManifest, verifyManifest } from './backup-manifest.mjs';
import { fixtureSql, participantPortal, retreatPortal } from './local-lab-fixture.mjs';

const auth = {persistSession:false,autoRefreshToken:false,detectSessionInUrl:false};
const app = 'http://127.0.0.1:5187/app/';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO1sAAAAASUVORK5CYII=','base64');
const password = ()=>randomBytes(24).toString('hex')+'A!9';
const bucket='payment-receipts';
let stage='pré-requisitos';

function commandFailure(bin,args,error) {
  const command=[bin,...args.slice(0,args.indexOf('-c')<0 ? args.length : args.indexOf('-c')+1)].join(' ');
  const stderr=String(error.stderr ?? '');
  const sqlState=stderr.match(/^(?:psql:[^\n]*? )?(?:ERROR|FATAL):\s+([0-9A-Z]{5}):/m)?.[1];
  const sqlCauses={
    '23503':'chave estrangeira violada',
    '23505':'registro duplicado',
    '23514':'restrição de integridade violada',
    '42501':'permissão negada pelo banco',
    '42703':'coluna inexistente',
    '42P01':'tabela inexistente',
  };
  const reason=sqlCauses[sqlState] ??
    (/permission denied|operation not permitted|PermissionDenied/i.test(stderr) ? 'permissão negada' :
      /No such container/i.test(stderr) ? 'contêiner não encontrado' :
      /Cannot connect to the Docker daemon/i.test(stderr) ? 'daemon Docker inacessível' :
      /unknown (flag|command)|unrecognized option/i.test(stderr) ? 'opção ou comando não reconhecido' :
      error.code==='ENOENT' ? 'executável não encontrado' : 'falha do subprocesso');
  const code=Number.isInteger(error.status) ? 'saída '+error.status : error.signal ?? error.code ?? 'sem código de saída';
  const sql=sqlState ? ', SQLSTATE '+sqlState : '';
  const constraint=sqlState==='23503' && stderr.includes('"congregation_leaders_organization_id_user_id_fkey"')
    ? ' (congregation_leaders depende de organization_leaders)' : '';
  return new Error(command+(args.includes('-c') ? ' [SQL omitido]' : '')+' — '+code+sql+', '+reason+constraint);
}

function cmd(bin,args,options={}) {
  try {
    return execFileSync(bin,args,{stdio:['pipe','pipe','pipe'],maxBuffer:32*1024*1024,...options});
  } catch (error) {
    throw commandFailure(bin,args,error);
  }
}
function supabase(args) {
  return cmd('supabase',args,{env:{...process.env,SUPABASE_TELEMETRY_DISABLED:'1',SUPABASE_NO_UPDATE_NOTIFIER:'1'}});
}
function success(result,label) {
  if (result.error) throw new Error(label+' ('+(result.error.code ?? result.error.status ?? 'falha')+')');
  return result.data;
}
const rpc = async (client,name,args={})=>success(await client.rpc(name,args),name);
const client = (stack, key=stack.key)=>createClient(stack.api,key,{auth});
const db = (stack,program,args,options)=>cmd('docker',['exec','-i',stack.container,program,'-U','postgres','-d','postgres',...args],options);
const sql = (stack, text)=>db(stack,'psql',['-X','-v','ON_ERROR_STOP=1','-v','VERBOSITY=verbose','-At','-c',text],{encoding:'utf8'}).trim();

function connect(stack) {
  const status=JSON.parse(supabase(['status','--workdir',stack.workdir,'-o','json']));
  assert.equal(new URL(status.API_URL).port,new URL(stack.api).port);
  assert.ok(['127.0.0.1','localhost'].includes(new URL(status.API_URL).hostname));
  stack.key=status.PUBLISHABLE_KEY ?? status.ANON_KEY;
  stack.operator=status.SECRET_KEY ?? status.SERVICE_ROLE_KEY;
  assert.ok(stack.key && stack.operator,'Credenciais locais ausentes');
  stack.container='supabase_db_'+stack.id;
}

function start(stack, withMail, network) {
  const excluded = ['studio','postgres-meta','imgproxy'];
  if (!withMail) excluded.push('mailpit');
  supabase(['start','--workdir',stack.workdir,'--network-id',network,'--exclude',excluded.join(',')]);
  connect(stack);
}

function initialize(stack, withMail) {
  const network=stack.id+'-private';
  cmd('docker',['network','create','--opt','com.docker.network.bridge.host_binding_ipv4=127.0.0.1',network]);
  start(stack,withMail,network);
  assert.equal(sql(stack,'select count(*) from public.organizations'), '0', 'Banco local precisa estar vazio');
  assert.equal(sql(stack,'select count(*) from auth.users'), '0', 'Auth local precisa estar vazio');
}

async function login(stack,account) {
  const instance=client(stack);
  success(await instance.auth.signInWithPassword({email:account.email,password:account.password}),'Login fictício');
  return instance;
}

async function messages(stack) {
  const response=await fetch(stack.mail+'/api/v1/messages',{signal:AbortSignal.timeout(4000)});
  if (!response.ok) throw new Error('Mailpit indisponível');
  return (await response.json()).messages;
}

async function acceptMail(stack,account,authClient,trigger) {
  const previous = new Set((await messages(stack)).map(item=>item.ID));
  await trigger();
  const deadline=Date.now()+15000;
  while (Date.now()<deadline) {
    const message=(await messages(stack)).find(item=>!previous.has(item.ID) && item.To.some(to=>to.Address===account.email));
    if (!message) { await wait(250); continue; }
    const response=await fetch(stack.mail+'/api/v1/message/'+encodeURIComponent(message.ID),{signal:AbortSignal.timeout(4000)});
    assert.ok(response.ok,'Conteúdo do Mailpit indisponível');
    const content=await response.json();
    const href=(content.HTML ?? '').match(/href=["']([^"']*\/auth\/v1\/verify[^"']*)["']/i)?.[1];
    assert.ok(href,'Link de verificação não encontrado no Mailpit');
    const verify=new URL(href.replaceAll('&amp;','&'));
    if (!['localhost','127.0.0.1'].includes(verify.hostname) || verify.port!==new URL(stack.api).port ||
        verify.protocol!=='http:' || verify.pathname!=='/auth/v1/verify') throw new Error('Link fora do Supabase local');
    const verified=await fetch(verify,{redirect:'manual',signal:AbortSignal.timeout(5000)});
    assert.ok([302,303].includes(verified.status),'Auth não redirecionou');
    const redirect=new URL(verified.headers.get('location'));
    assert.ok(redirect.origin+redirect.pathname===app,'Callback saiu do aplicativo local');
    const fragment=new URLSearchParams(redirect.hash.slice(1));
    assert.ok(fragment.has('access_token') && fragment.has('refresh_token'),'Callback sem sessão');
    return success(await authClient.auth.setSession({
      access_token:fragment.get('access_token'),refresh_token:fragment.get('refresh_token'),
    }),'Aceite de sessão Supabase').user;
  }
  throw new Error('A mensagem fictícia não apareceu no Mailpit');
}

async function signup(stack,account) {
  const instance=client(stack);
  const user=await acceptMail(stack,account,instance,async()=>{
    const result=success(await instance.auth.signUp({email:account.email,password:account.password,
      options:{emailRedirectTo:app,data:{account_display_name:account.name}}}),'Cadastro');
    assert.ok(!result.session,'Confirmação de e-mail precisa estar ativa');
  });
  assert.ok(user.email_confirmed_at,'Conta fictícia não confirmada');
  return {instance,id:user.id};
}

async function resumeAccounts(stack,accounts) {
  const checkpoint=JSON.parse(sql(stack,`
    select jsonb_build_object(
      'users',(select coalesce(jsonb_agg(jsonb_build_object(
        'id',id,'email',email,'confirmed',email_confirmed_at is not null
      )),'[]'::jsonb) from auth.users),
      'empty',not exists(select 1 from public.organizations)
        and not exists(select 1 from public.profiles)
        and not exists(select 1 from storage.objects)
    )`));
  const emails=accounts.map(account=>account.email);
  requireConfig(checkpoint.empty && checkpoint.users.length===accounts.length &&
    emails.every(email=>checkpoint.users.some(user=>user.email===email && user.confirmed)),
  'Retomada da origem','a origem precisa conter somente as quatro contas fictícias confirmadas e nenhum dado da fixture');

  const operator=client(stack,stack.operator);
  return Promise.all(accounts.map(async account=>{
    const {id}=checkpoint.users.find(user=>user.email===account.email);
    success(await operator.auth.admin.updateUserById(id,{password:account.password}),'Renovação de senha fictícia');
    return {id,instance:await login(stack,account)};
  }));
}

async function balance(instance,registration) {
  return success(await instance.from('registration_balances').select('price_cents,confirmed_cents,balance_cents')
    .eq('registration_id',registration).single(),'Saldo');
}
const image=async (instance,key) => {
  const file=success(await instance.storage.from(bucket).download(key),'Download autorizado');
  return Buffer.from(await file.arrayBuffer());
};
async function assertDenied(instance, key, registration) {
  const visible=success(await instance.from('registrations').select('id').eq('id',registration),'RLS inscrição');
  assert.equal(visible.length,0,'Inscrição visível a outra congregação');
  const proof=await instance.storage.from(bucket).download(key);
  if (proof.data) throw new Error('Comprovante exposto a uma conta sem acesso à inscrição.');
  const status=Number(proof.error?.status);
  const denial=[403,404].includes(status) || (status===400 &&
    ['403','404','AccessDenied','NoSuchKey','not_found'].includes(proof.error?.statusCode));
  if (!denial) throw new Error('Storage não confirmou a recusa de acesso (HTTP '+(status || 'indisponível')+').');
}

function requireConfig(condition, check, cause) {
  if (!condition) throw new Error(check+': '+cause);
}

async function resolveLabDirectory(path, check) {
  requireConfig(typeof path==='string' && path.length>0,check,'caminho não informado');
  const canonical = await realpath(path).catch(()=>null);
  const info = canonical ? await stat(canonical).catch(()=>null) : null;
  requireConfig(info?.isDirectory(),check,'a pasta não existe, não é um diretório ou não está acessível');
  return canonical;
}

async function loadLab(path) {
  const directory=await resolveLabDirectory(path,'Diretório do laboratório');
  const temporary=await resolveLabDirectory(tmpdir(),'Pasta temporária do macOS');
  requireConfig(dirname(directory)===temporary,'Pasta-pai do laboratório','a pasta precisa estar diretamente no diretório temporário');
  requireConfig(/^eed-local-lab-[a-zA-Z0-9]+$/.test(basename(directory)),
    'Nome do laboratório','o diretório não tem o prefixo gerado por prepare-local-lab.mjs');

  const manifest=await readFile(join(directory,'lab.json'),'utf8').catch(()=>null);
  requireConfig(manifest!==null,'Manifesto lab.json','o arquivo está ausente ou não pôde ser lido');
  let lab;
  try { lab=JSON.parse(manifest); }
  catch { throw new Error('Manifesto lab.json: o arquivo não contém JSON válido'); }

  for (const [name,base] of [['source',55430],['target',56430]]) {
    const label=name==='source' ? 'origem' : 'destino';
    const stack=lab?.[name];
    requireConfig(stack && typeof stack==='object','Manifesto da '+label,'configuração ausente');
    const check='Diretório de trabalho da '+label;
    const workdir=await resolveLabDirectory(stack.workdir,check);
    requireConfig(workdir===join(directory,name),check,'o caminho aponta para fora da pasta esperada do laboratório');
    stack.workdir=workdir;
    requireConfig(typeof stack.id==='string' && new RegExp('^eed-'+name+'-[a-f0-9]{8}$').test(stack.id),
      'Identificador da '+label,'o identificador não foi gerado para este tipo de instância');
    requireConfig(stack.api==='http://127.0.0.1:'+(base+1),'API da '+label,'endereço loopback ou porta diferente do esperado');
    requireConfig(stack.mail==='http://127.0.0.1:'+(base+4),'Mailpit da '+label,'endereço loopback ou porta diferente do esperado');
    requireConfig(stack.db===base+2,'PostgreSQL da '+label,'porta diferente da reservada para o laboratório');
    const config=await readFile(join(workdir,'supabase','config.toml'),'utf8').catch(()=>null);
    requireConfig(config!==null,'Configuração Supabase da '+label,'config.toml está ausente ou não pôde ser lido');
    requireConfig(config.includes('project_id = "'+stack.id+'"'),'Configuração Supabase da '+label,
      'o project_id não corresponde ao manifesto');
    requireConfig(!/\[auth\.email\.smtp\]|\[remotes[.\]]/.test(config),'Isolamento da '+label,
      'configuração de SMTP externo ou projeto remoto detectada');
  }
  return {directory,source:lab.source,target:lab.target};
}

async function findLab(releaseCheck) {
  const purpose=releaseCheck ? 'destino' : 'origem';
  const type=releaseCheck ? 'target' : 'source';
  const containers=cmd('docker',['ps','--filter','name=supabase_db_eed-'+type+'-','--format','{{.Names}}'],{encoding:'utf8'})
    .trim().split('\n');
  const root=await realpath(tmpdir());
  const entries=await readdir(root,{withFileTypes:true});
  const labs=[];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^eed-local-lab-[a-zA-Z0-9]+$/.test(entry.name)) continue;
    const lab=await loadLab(join(root,entry.name)).catch(()=>null);
    if (!lab) continue;
    if (releaseCheck) {
      const initialized=await stat(join(lab.target.workdir,'supabase','.branches','_current_branch')).catch(()=>null);
      const backup=await stat(join(lab.directory,'backup','manifest.json')).catch(()=>null);
      if (initialized?.isFile() && backup?.isFile()) labs.push(lab);
    } else if (containers.includes('supabase_db_'+lab.source.id)) {
      labs.push(lab);
    }
  }
  const active=labs.filter(lab=>containers.includes('supabase_db_'+lab[type].id));
  const eligible=active.length ? active : labs;
  requireConfig(eligible.length===1,'Seleção do '+purpose,eligible.length===0
    ? 'nenhum laboratório elegível encontrado na pasta temporária'
    : 'mais de um laboratório elegível. Informe o caminho do diretório depois da opção');
  return eligible[0];
}

async function runBackupLab({directory,source,target},resume) {
  const person={email:'participante@example.invalid',password:password(),name:'Participante fictício'};
  const applicant={email:'lider@example.invalid',password:password(),name:'Liderança fictícia'};
  const admin={email:'admin@example.invalid',password:password(),name:'Admin fictício'};
  const outsider={email:'outra-igreja@example.invalid',password:password(),name:'Outra congregação'};
  const accounts=[person,applicant,admin,outsider];
  let sessions;
  if (resume) {
    stage='retomada após Auth';
    connect(source);
    sessions=await resumeAccounts(source,accounts);
    console.log('RETOMOU origem ativa e quatro contas fictícias confirmadas, sem repetir cadastro, confirmação ou recuperação.');
  } else {
    stage='subida da origem local';
    initialize(source,true);
    console.log('PASSOU origem PostgreSQL e serviços de API iniciados.');
    stage='confirmação de e-mail e recuperação no Mailpit';
    sessions=await Promise.all(accounts.map(account=>signup(source,account)));
    const {instance}=sessions[1];
    await acceptMail(source,applicant,instance,async()=>{
      success(await instance.auth.resetPasswordForEmail(applicant.email,{redirectTo:app}),'Recuperação');
    });
    const oldPassword=applicant.password;
    applicant.password=password();
    success(await instance.auth.updateUser({password:applicant.password}),'Redefinição');
    assert.ok((await client(source).auth.signInWithPassword({email:applicant.email,password:oldPassword})).error,
      'Senha antiga ainda funciona');
    sessions[1].instance=await login(source,applicant);
    console.log('PASSOU cadastro, confirmação local, callback e login com senha nova.');
  }

  const [p,l,a,b]=sessions;
  const leader=l.instance;
  stage='criação da fixture de aprovação e participante';
  const {text,churchA,retreatA,retreatB,groupA,groupB,entryA}=fixtureSql(a.id,b.id);
  sql(source,text);

  stage='aprovação do líder com sessão aberta';
  await rpc(leader,'submit_leader_access_request',{p_church_id:churchA,p_full_name:applicant.name,
    p_display_name:null,p_phone:'48900000000',p_notes:null});
  const readStatus=async()=> (await rpc(leader,'read_my_leader_access_request'))[0].status;
  assert.equal(await readStatus(),'pending');
  assert.deepEqual(success(await leader.from('financial_scope').select('group_id'),'Escopo pendente'),[]);
  const decide=action=>rpc(a.instance,'decide_leader_access_request',{
    p_user_id:l.id,p_action:action,p_church_id:action==='approved'?churchA:null,
    p_directory_leader_id:action==='approved'?entryA:null,
  });
  await decide('approved');
  assert.equal(await readStatus(),'approved');
  const scope=async instance=>success(await instance.from('financial_scope').select('group_id'),'Escopo financeiro')
    .map(row=>row.group_id).sort();
  assert.deepEqual(await scope(leader),[groupA,retreatA].sort());
  assert.deepEqual(await scope(b.instance),[groupB,retreatB].sort());
  console.log('PASSOU aprovação com a mesma sessão e escopo das duas congregações.');

  stage='inscrição por líder e portal do participante';
  const contactsForm={p_age:20,p_phone:'48900000001',p_emergency_name:'Contato fictício',
    p_emergency_phone:'48900000002',p_emergency_relationship:'familiar'};
  const managedId=randomUUID();
  assert.equal(await rpc(leader,'register_managed_participant',{
    ...contactsForm,p_id:managedId,p_group_id:retreatA,p_name:'Liderado fictício',
  }),managedId);
  assert.equal((await balance(leader,managedId)).price_cents,28000);
  await rpc(p.instance,'complete_account_profile');
  const enroll=async (portal,group)=>{
    const options=await rpc(p.instance,'list_portal_leaders',{p_key:portal});
    const picked=options.find(row=>row.church_id===churchA);
    assert.equal(picked?.group_id,group,'Congregação fictícia ausente no portal');
    return rpc(p.instance,'save_retreat_participant_profile',{
      ...contactsForm,p_key:portal,p_group:group,p_leader:picked.leader_id,p_expected_price:28000,
    });
  };
  await assert.rejects(enroll(retreatPortal,retreatA),/save_retreat_participant_profile \(42501\)/);
  const registration=await enroll(participantPortal,groupA);
  for (const registrationId of [managedId,registration]) {
    const contacts=await rpc(leader,'read_registration_retreat_contacts',{p_registration:registrationId});
    assert.equal(contacts[0]?.emergency_contact_name,'Contato fictício','Contato de emergência ausente');
    assert.deepEqual(await rpc(b.instance,'read_registration_retreat_contacts',{p_registration:registrationId}),[]);
  }
  await rpc(leader,'change_registration_price',{
    p_registration_id:registration,p_price_cents:27000,p_reason:'Preço fictício',
  });
  assert.equal((await balance(leader,managedId)).price_cents,28000);
  console.log('PASSOU cadastro por líder, bloqueio de autoinscrição no retiro, portal de teste, contato e preço individual.');

  stage='primeiro Pix e comprovante privado';
  const payment=randomUUID();
  const effective=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Sao_Paulo',dateStyle:'short',timeStyle:'medium'})
    .format(new Date(Date.now()-120000)).replace(' ','T');
  assert.equal(await rpc(p.instance,'prepare_payment',{p_id:payment,p_registration_id:registration,p_amount_cents:5000,
    p_paid_on:effective.slice(0,10),p_method:'pix',p_note:null,p_receipt_extension:null}),'awaiting_receipt');
  const confirmPix=instance=>rpc(instance,'review_direct_pix',{p_id:payment,p_decision:'confirmed',p_effective:effective,
    p_reason:'Comprovante fictício',p_destination:'organization'});
  await assert.rejects(confirmPix(leader),/review_direct_pix \(42501\)/);
  assert.deepEqual(await balance(p.instance,registration),{price_cents:27000,confirmed_cents:0,balance_cents:27000});
  const key=await rpc(p.instance,'prepare_pix_receipt',{p_id:payment,p_extension:'png'});
  success(await p.instance.storage.from(bucket).upload(key,png,{contentType:'image/png',upsert:false}),'Upload privado');
  await rpc(p.instance,'finish_payment',{p_id:payment});
  assert.deepEqual(await balance(p.instance,registration),{price_cents:27000,confirmed_cents:0,balance_cents:27000});
  await assert.rejects(confirmPix(b.instance),/review_direct_pix \(42501\)/);
  await confirmPix(leader);
  assert.deepEqual(await balance(p.instance,registration),{price_cents:27000,confirmed_cents:5000,balance_cents:22000});
  assert.ok((await image(leader,key)).equals(png));
  await assertDenied(b.instance,key,registration);
  console.log('PASSOU Pix parcial, bloqueio sem comprovante, saldo e isolamento do arquivo privado.');

  stage='dump PostgreSQL, restauração e Storage';
  assert.match(key,/^[a-f0-9-]{36}\.png$/);
  const backup=join(directory,'backup');
  await mkdir(join(backup,'objects',bucket),{recursive:true,mode:0o700});
  const snapshot=db(source,'pg_dump',['--format=custom','--data-only','--table=public.*','--table=app_private.*',
    '--table=auth.users','--table=auth.identities']);
  await writeFile(join(backup,'database.dump'),snapshot,{flag:'wx',mode:0o600});
  const path=join(backup,'objects',bucket,key);
  const bytes=await image(leader,key);
  await writeFile(path,bytes,{flag:'wx',mode:0o600});
  await createManifest(backup);
  await verifyManifest(backup);
  const corrupted=join(directory,'adulterado');
  await mkdir(join(corrupted,'objects',bucket),{recursive:true,mode:0o700});
  await writeFile(join(corrupted,'database.dump'),snapshot,{flag:'wx',mode:0o600});
  await writeFile(join(corrupted,'manifest.json'),await readFile(join(backup,'manifest.json')),{flag:'wx',mode:0o600});
  const damaged=Buffer.from(bytes);
  damaged[0] ^= 1;
  await writeFile(join(corrupted,'objects',bucket,key),damaged,{flag:'wx',mode:0o600});
  await assert.rejects(verifyManifest(corrupted),/diverge do manifesto/);
  const inspect=`select jsonb_build_object(
    'inscricoes',(select jsonb_agg(to_jsonb(r) order by r.id) from public.registrations r),
    'saldos',(select jsonb_agg(to_jsonb(b) order by b.registration_id) from public.registration_balances b),
    'vinculos',(select jsonb_agg(to_jsonb(g) order by g.user_id,g.group_id) from public.group_leaders g),
    'aprovacoes',(select jsonb_agg(to_jsonb(h) order by h.id) from app_private.leader_access_history h),
    'pix',(select jsonb_agg(to_jsonb(s) order by s.id) from public.payment_submissions s),
    'conferencia',(select jsonb_agg(to_jsonb(e) order by e.submission_id) from app_private.financial_payment_evidence e),
    'auth',(select jsonb_agg(id order by id) from auth.users),
    'bucket_privado',(select not public from storage.buckets where id='payment-receipts'))`;
  const sourceInventory=JSON.parse(sql(source,inspect));
  assert.equal(sourceInventory.bucket_privado,true);
  console.log('PASSOU dump, manifesto e detecção de arquivo adulterado.');

  stage='revogação e bloqueio com sessão aberta';
  await decide('revoked');
  assert.equal(await readStatus(),'revoked');
  assert.deepEqual(success(await leader.from('financial_scope').select('group_id'),'Escopo revogado'),[]);
  await assertDenied(leader,key,registration);
  console.log('PASSOU revogação e bloqueio de inscrição e arquivo na mesma sessão.');

  stage='parada da origem e subida do destino';
  // Mantém os volumes do laboratório. Nunca para outros projetos.
  supabase(['stop','--workdir',source.workdir,'--project-id',source.id]);
  initialize(target,false);
  stage='restauração PostgreSQL e Storage no destino';
  await verifyManifest(backup);
  const savedDump=await readFile(join(backup,'database.dump'));
  const savedProof=await readFile(path);
  db(target,'pg_restore',['--data-only','--single-transaction','--exit-on-error'],{input:savedDump});
  success(await client(target,target.operator).storage.from(bucket).upload(key,savedProof,{contentType:'image/png',upsert:false}),'Restauração privada');
  assert.deepEqual(JSON.parse(sql(target,inspect)),sourceInventory);
  const [restoredLeader,restoredOutsider,restoredPerson]=await Promise.all(
    [applicant,outsider,person].map(account=>login(target,account)),
  );
  assert.deepEqual(await scope(restoredLeader),[groupA,retreatA].sort());
  assert.deepEqual(await scope(restoredOutsider),[groupB,retreatB].sort());
  assert.deepEqual(await balance(restoredPerson,registration),{price_cents:27000,confirmed_cents:5000,balance_cents:22000});
  assert.ok((await image(restoredLeader,key)).equals(savedProof));
  await assertDenied(restoredOutsider,key,registration);
  console.log('PASSOU restauração PostgreSQL/Storage, integridade e permissões no destino.');
  console.log('Evidências e pacote fictício: '+directory);
}

try {
  const resume=process.argv[2]==='--resume-after-auth';
  const browserOnly=process.argv[2]==='--release-browser';
  const releaseCheck=process.argv[2]==='--release-checks' || browserOnly;
  const shortcut=resume || releaseCheck;
  const selected=shortcut && !process.argv[3] ? null : await loadLab(process.argv[shortcut ? 3 : 2]);
  try { cmd('docker',['--version']); }
  catch (error) { throw new Error('Docker CLI: '+error.message); }
  let endpoint;
  try { endpoint=cmd('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}'],{encoding:'utf8'}).trim(); }
  catch (error) { throw new Error('Contexto Docker: '+error.message); }
  requireConfig(endpoint.startsWith('unix://'),'Contexto Docker','o contexto precisa usar um socket Unix local');
  requireConfig(!process.env.DOCKER_HOST || process.env.DOCKER_HOST===endpoint,'DOCKER_HOST',
    'a variável aponta para um endereço diferente do socket local selecionado');
  try { cmd('docker',['info','--format','{{.ServerVersion}}']); }
  catch (error) {
    if (error.message.includes('permissão negada')) {
      throw new Error('Socket Docker: o executor não tem acesso. Rode o ensaio no Terminal do Mac.');
    }
    throw new Error('Daemon Docker: '+error.message);
  }
  try { supabase(['--version']); }
  catch (error) { throw new Error('Supabase CLI: '+error.message); }
  const lab=selected ?? await findLab(releaseCheck);
  if (releaseCheck) {
    stage='destino restaurado do laboratório';
    const {directory,target}=lab;
    await verifyManifest(join(directory,'backup'));
    const name='supabase_db_'+target.id;
    const running=cmd('docker',['ps','--filter','name='+name,'--format','{{.Names}}'],{encoding:'utf8'}).trim();
    if (running.split('\n').includes(name)) connect(target);
    else start(target,false,target.id+'-private');
    const {runReleaseChecks}=await import('./local-release-checks.mjs');
    await runReleaseChecks({target,client:key=>client(target,key),query:text=>sql(target,text),browserOnly});
  } else {
    await runBackupLab(lab,resume);
  }
} catch (error) {
  // Subprocessos são convertidos em diagnósticos seguros antes de chegar aqui.
  const detail=error instanceof assert.AssertionError ? 'uma verificação obrigatória não passou' :
    error instanceof SyntaxError ? 'resposta inválida em JSON' :
    error?.code==='ERR_INVALID_URL' ? 'URL local inválida' : error.message;
  console.error('FALHOU em '+stage+': '+detail);
  process.exitCode=1;
}
