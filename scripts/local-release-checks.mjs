import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger, createServer } from 'vite';
import { participantPortal, retreatPortal } from './local-lab-fixture.mjs';
import { pauseSql, resumeSql } from './local-write-pause.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const browserPackage=createRequire(join(root,'node_modules','.evento-e2e','package.json'));
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const bucket='payment-receipts';
const password=()=>randomBytes(24).toString('hex')+'A!9';
const uuid=value=>typeof value==='string' && /^[a-f0-9-]{36}$/.test(value);
const receipt=value=>typeof value==='string' && /^[a-f0-9-]{36}\.png$/.test(value);
const contacts={p_age:20,p_phone:'48900000001',p_emergency_name:'Contato fictício',
  p_emergency_phone:'48900000002',p_emergency_relationship:'familiar'};
export const retreatDashboard={heading:'Visão geral',navigation:'Navegação do painel'};
const browserCheckName='Navegador, aprovação e revogação';
const observedEndpoints=new Set([
  'read_my_leader_access_request','read_leader_access_requests','decide_leader_access_request',
  'read_event_portal','submit_leader_access_request','read_financial_report',
  'register_managed_participant','financial_scope','registrations','group_leaders',
]);

function ensure(condition,label) {
  if (!condition) throw new Error(label);
}

function data(result,label) {
  const code=String(result.error?.code ?? result.error?.status ?? '');
  ensure(!result.error,label+' ('+(/^[A-Z0-9]{3,10}$/i.test(code) ? code : 'sem código seguro')+')');
  return result.data;
}

const rpc=async (api,name,args={})=>data(await api.rpc(name,args),'RPC '+name);

async function connectAccount(client,account) {
  const api=client();
  data(await api.auth.signInWithPassword(account),'Login da fixture');
  return api;
}

function inspectFixture(query) {
  const fixture=JSON.parse(query(`
    select jsonb_build_object(
      'valid', (select count(*)=1 and bool_and(name='Organização fictícia local') from public.organizations)
        and (select count(*)=2 and bool_and(participant_portal_key in ('${retreatPortal}','${participantPortal}')) from public.events)
        and (select bool_and(email like '%@example.invalid' and email_confirmed_at is not null) from auth.users),
      'admin',(select id from auth.users where email='admin@example.invalid'),
      'leader',(select id from auth.users where email='lider@example.invalid'),
      'person',(select id from auth.users where email='participante@example.invalid'),
      'retreat_group',(select g.id from public.event_groups g join public.events e on e.id=g.event_id
        join public.churches c on c.id=g.church_id where e.participant_portal_key='${retreatPortal}' and c.name='Congregação fictícia A'),
      'church',(select id from public.churches where name='Congregação fictícia A'),
      'payment',(select jsonb_build_object('registration',r.id,'group',r.group_id,'receipt',p.receipt_path)
        from public.payment_submissions p join public.registrations r on r.id=p.registration_id
        join public.events e on e.id=r.event_id join auth.users u on u.id=r.participant_id
        where e.participant_portal_key='${participantPortal}' and u.email='participante@example.invalid'
          and p.status='confirmed' and p.method='pix' and p.receipt_path is not null limit 1),
      'already_paused',to_regnamespace('eed_release_pause') is not null)`));
  ensure(fixture.valid && [fixture.admin,fixture.leader,fixture.person,fixture.retreat_group,fixture.church,
    fixture.payment?.registration,fixture.payment?.group].every(uuid) && receipt(fixture.payment?.receipt),
  'Destino sem a fixture fictícia restaurada esperada. Nenhuma escrita foi iniciada.');
  ensure(!fixture.already_paused,'Pausa anterior ainda presente no destino. Verifique o estado do banco local antes de repetir.');
  return fixture;
}

async function renewFixtureAccount(operator,id,email) {
  const secret=password();
  data(await operator.auth.admin.updateUserById(id,{password:secret}),'Renovação de senha fictícia');
  return {email,password:secret};
}

async function browserCheck({target,operator,admin,fixture,setStage,reports,stamp,diagnostics}) {
  let chromium;
  try { ({chromium}=browserPackage('playwright')); }
  catch { throw new Error('Playwright indisponível no runtime da suíte E2E deste projeto.'); }
  const executablePath=await access(chrome).then(()=>chrome,()=>undefined);
  let browser;
  try { browser=await chromium.launch({executablePath}); }
  catch { throw new Error('Chrome/Chromium não iniciou no executor. Rode pelo Terminal normal do Mac.'); }
  let vite;
  const pages=new Map();
  let stage='inicialização';
  const step=(action,expected)=>{
    const previous=diagnostics.steps.at(-1);
    if (previous) previous.completed=true;
    stage=action;
    setStage(action);
    diagnostics.steps.push({action,expected,completed:false});
  };
  try {
    ensure(target.key.startsWith('sb_publishable_'),'A API local não anunciou uma chave publishable aceita pelo frontend.');
    const logger=createLogger('silent');
    logger.warn=()=>{diagnostics.viteWarnings++;};
    logger.warnOnce=logger.warn;
    logger.error=()=>{diagnostics.viteErrors++;};
    vite=await createServer({
      root, configFile:false, envFile:false, customLogger:logger,
      define:{'import.meta.env.VITE_SUPABASE_URL':JSON.stringify(target.api),
        'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY':JSON.stringify(target.key)},
      server:{host:'127.0.0.1',port:0,hmr:false,watch:null},
    });
    try { await vite.listen(); }
    catch (error) { throw new Error('Vite loopback não iniciou ('+(error.code==='EPERM'?'listen EPERM':'porta indisponível')+').'); }
    const address=vite.httpServer.address();
    ensure(address && typeof address==='object','Vite não anunciou a porta local.');
    const origin='http://127.0.0.1:'+address.port;
    const suffix=randomUUID().slice(0,8);
    const applicant={email:'release-leader-'+suffix+'@example.invalid',password:password()};
    const label='Líder ensaio '+suffix;
    data(await operator.auth.admin.createUser({...applicant,email_confirm:true,user_metadata:{
      account_display_name:label, leader_access_application:{church_id:fixture.church,full_name:label,
        display_name:label,phone:contacts.p_phone,notes:null},
    }}),'Criação do líder fictício local');

    async function signIn(path,account,role) {
      const context=await browser.newContext({serviceWorkers:'block'});
      await context.route('**/*',route=>{
        const url=new URL(route.request().url());
        return [origin,target.api].includes(url.origin) ? route.continue() : route.abort();
      });
      const page=await context.newPage();
      pages.set(role,page);
      page.setDefaultTimeout(18000);
      const isPasswordLogin=request=>{
        const url=new URL(request.url());
        return url.origin===target.api && url.pathname==='/auth/v1/token' && url.searchParams.get('grant_type')==='password';
      };
      let logins=0;
      let navigations=0;
      page.on('pageerror',()=>{diagnostics.pageErrors++;});
      page.on('response',response=>{
        const url=new URL(response.url());
        if (url.origin!==target.api || !url.pathname.startsWith('/rest/v1/')) return;
        const endpoint=url.pathname.split('/').at(-1);
        if (observedEndpoints.has(endpoint) && diagnostics.http.length<200) {
          diagnostics.http.push({role,stage,endpoint,status:response.status()});
        }
      });
      page.on('request',request=>{if (isPasswordLogin(request)) logins++;});
      page.on('framenavigated',frame=>{if (frame===page.mainFrame()) navigations++;});
      await page.goto(origin+path);
      await page.locator('input[name=email]').fill(account.email);
      await page.locator('input[name=password]').fill(account.password);
      const [response]=await Promise.all([
        page.waitForResponse(res=>isPasswordLogin(res.request())),
        page.getByRole('button',{name:'Entrar',exact:true}).click(),
      ]);
      ensure(response.ok(),'Auth recusou a conta fictícia no navegador.');
      const {access_token:token}=await response.json();
      ensure(typeof token==='string','Auth local não retornou uma sessão.');
      return {page,token,logins:()=>logins,navigations:()=>navigations};
    }

    step('entrar como líder sem aprovação','Solicitação em análise');
    const leader=await signIn('/app/?evento='+retreatPortal,applicant,'líder');
    const {page}=leader;
    await page.getByRole('heading',{name:'Solicitação em análise',exact:true}).waitFor();
    const documentNavigations=leader.navigations();
    const headers={apikey:target.key,Authorization:'Bearer '+leader.token};
    const queryAsLeader=async path=>{
      const response=await page.request.get(target.api+'/rest/v1/'+path,{headers});
      ensure(response.ok(),'A consulta RLS pela sessão do navegador respondeu HTTP '+response.status()+'.');
      return response.json();
    };
    ensure((await queryAsLeader('financial_scope?select=group_id')).length===0,'A conta pendente recebeu escopo financeiro.');

    step('entrar como administrador','Painel administrativo');
    const {page:adminPage}=await signIn('/app/',admin,'administrador');
    await adminPage.getByRole('heading',{name:'Painel administrativo',exact:true}).waitFor();
    step('localizar a solicitação na fila','Solicitação fictícia marcada como Pendente');
    const row=adminPage.locator('#dashboard-leader-requests details').filter({
      has:adminPage.locator('summary').getByText(label,{exact:true}),
    });
    await row.locator('summary').filter({hasText:/Pendente/}).waitFor();
    step('abrir a solicitação','Ficha da solicitação expandida');
    await row.locator('summary').click();
    step('selecionar cadastro na congregação','Opção de adicionar novo responsável');
    await row.getByRole('combobox',{name:'Cadastro de líder'}).selectOption('new');
    const decide=async name=>{
      const [response]=await Promise.all([
        adminPage.waitForResponse(res=>{
          const url=new URL(res.url());
          return url.origin===target.api && url.pathname==='/rest/v1/rpc/decide_leader_access_request' &&
            res.request().method()==='POST';
        }),
        row.getByRole('button',{name,exact:true}).click(),
      ]);
      ensure(response.ok(),'A decisão administrativa respondeu HTTP '+response.status()+'.');
    };
    step('aprovar a solicitação na fila','RPC de aprovação aceita e solicitação marcada como Aprovado');
    await decide('Aprovar');
    await row.locator('summary').filter({hasText:/Aprovado/}).waitFor();
    step('clicar em Atualizar situação','Botão disponível na sessão pendente');
    await page.getByRole('button',{name:'Atualizar situação',exact:true}).click();
    const overview=page.getByRole('heading',{name:retreatDashboard.heading,exact:true});
    const navigation=page.getByRole('navigation',{name:retreatDashboard.navigation,exact:true});
    step('abrir o painel aprovado na mesma aba','Visão geral, Navegação do painel e Acesso ativo');
    await overview.waitFor();
    await navigation.waitFor();
    await page.getByText('Acesso ativo',{exact:true}).waitFor();
    step('consultar a inscrição sob a sessão aprovada','Escopo da congregação A e leitura da inscrição fictícia');
    const scope=await queryAsLeader('financial_scope?select=group_id');
    ensure(scope.length===1 && scope[0]?.group_id===fixture.retreat_group,'A aprovação concedeu escopo diferente do esperado.');
    const registration=randomUUID();
    const write=await page.request.post(target.api+'/rest/v1/rpc/register_managed_participant',{headers,
      data:{...contacts,p_id:registration,p_group_id:fixture.retreat_group,p_name:'Inscrição ensaio '+suffix},
    });
    ensure(write.ok(),'Inscrição fictícia não registrada pela sessão aprovada (HTTP '+write.status()+').');
    const record='registrations?select=id&id=eq.'+registration;
    ensure((await queryAsLeader(record)).length===1,'Líder aprovado não conseguiu consultar a inscrição fictícia.');

    step('revogar o líder pela fila','RPC de revogação aceita e solicitação marcada como Revogado');
    await row.getByRole('checkbox',{name:'Confirmo a revogação do acesso desta conta'}).check();
    await decide('Revogar acesso');
    await row.locator('summary').filter({hasText:/Revogado/}).waitFor();
    step('consultar o escopo com o token original revogado','Inscrição e escopo financeiro vazios');
    ensure((await queryAsLeader(record)).length===0,'A consulta original continuou autorizada após revogação.');
    ensure((await queryAsLeader('financial_scope?select=group_id')).length===0,'O escopo financeiro permaneceu após revogação.');
    step('verificar a tela com a mesma sessão revogada','Acesso revogado e painel modernizado removido');
    await page.bringToFront();
    await page.getByRole('heading',{name:'Acesso revogado',exact:true}).waitFor({timeout:25000});
    await overview.waitFor({state:'hidden'});
    await navigation.waitFor({state:'hidden'});
    ensure(leader.logins()===1 && leader.navigations()===documentNavigations,'A transição exigiu novo login ou navegação.');
    diagnostics.steps.at(-1).completed=true;
  } catch (error) {
    await Promise.allSettled([...pages].map(async ([role,page])=>{
      const headings=['Solicitação em análise','Acesso aprovado','Acesso revogado','Painel administrativo',
        'Painel do líder',retreatDashboard.heading,'Solicitações de acesso'];
      const observed=await Promise.all(headings.map(async name=>({
        name,visible:await page.getByRole('heading',{name,exact:true}).first().isVisible(),
      })));
      const status=diagnostics.visible[role]={
        headings:observed.filter(item=>item.visible).map(item=>item.name),
        navigation:await page.getByRole('navigation',{name:retreatDashboard.navigation,exact:true}).isVisible(),
        active:await page.getByText('Acesso ativo',{exact:true}).isVisible(),
        accessError:await page.getByRole('alert').filter({hasText:'Não foi possível consultar seu acesso'}).first().isVisible(),
      };
      const screenshot=stamp+(role==='líder'?'-lider.png':'-admin.png');
      await page.screenshot({path:join(reports,screenshot),mask:[page.locator('input, textarea')],timeout:3000});
      status.screenshot=screenshot;
    }));
    throw error;
  } finally {
    await browser.close();
    await vite?.close();
  }
}

async function pauseCheck({client,query,admin,operator,fixture,setStage}) {
  const leaderCredentials=await renewFixtureAccount(operator,fixture.leader,'lider@example.invalid');
  const personCredentials=await renewFixtureAccount(operator,fixture.person,'participante@example.invalid');
  const [leader,person,manager]=await Promise.all([leaderCredentials,personCredentials,admin].map(account=>connectAccount(client,account)));
  const {group,registration,receipt:knownProof}=fixture.payment;
  const getBalance=async()=>data(await person.from('registration_balances').select('confirmed_cents,balance_cents')
    .eq('registration_id',registration).single(),'Leitura de saldo');
  const getCustody=async()=> (await rpc(leader,'read_financial_custody')).find(item=>item.group_id===group);
  const getProof=async()=>Buffer.from(await data(await leader.storage.from(bucket).download(knownProof),'Leitura do comprovante').arrayBuffer());
  const dateTime=new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Sao_Paulo',dateStyle:'short',timeStyle:'medium'})
    .format(new Date(Date.now()-120000)).replace(' ','T');
  const reason='Ensaio fictício de pausa';
  const enroll=randomUUID();
  const pix=randomUUID();
  const receiptPayment=randomUUID();
  const cash=randomUUID();
  const remittance=randomUUID();

  const enrollment=()=>leader.rpc('register_managed_participant',{
    ...contacts,p_id:enroll,p_group_id:fixture.retreat_group,p_name:reason,
  });
  const prepare=id=>person.rpc('prepare_payment',{p_id:id,p_registration_id:registration,p_amount_cents:100,
    p_paid_on:dateTime.slice(0,10),p_method:'pix',p_note:reason,p_receipt_extension:null});
  const operation=(id,kind,amount,allocations)=>rpc(leader,'create_financial_operation',{
    p_id:id,p_group:group,p_kind:kind,p_destination:kind==='payment'?'congregation':'organization',
    p_amount:amount,p_method:'cash',p_reported:dateTime,p_receiver:'Recebedor fictício',p_note:reason,p_extension:null,
    p_allocations:allocations,
  });
  const submit=id=>rpc(leader,'submit_financial_operation',{p_id:id});
  const confirm=id=>manager.rpc('review_financial_operation',{
    p_id:id,p_decision:'confirmed',p_effective:dateTime,p_reason:reason,
  });
  const snapshot=()=>query(`select jsonb_build_object(
    'enrollment',(select count(*) from public.registrations where id='${enroll}'),
    'pix',(select count(*) from public.payment_submissions where id='${pix}'),
    'proof',(select count(*) from storage.objects where bucket_id='${bucket}' and name='${key}'),
    'remittance',(select status from app_private.financial_operations where id='${remittance}'),
    'payment_status',(select status from public.payment_submissions where id='${receiptPayment}'))`);

  setStage('pausa — preparação de repasse e comprovante fictícios');
  await operation(cash,'payment',1000,[{registration_id:registration,amount_cents:1000}]);
  await submit(cash);
  data(await confirm(cash),'Confirmação do caixa fictício');
  await operation(remittance,'remittance',100,[]);
  await submit(remittance);
  data(await prepare(receiptPayment),'Preparação de Pix com upload');
  const key=await rpc(person,'prepare_pix_receipt',{p_id:receiptPayment,p_extension:'png'});
  ensure(receipt(key),'Chave inesperada para o comprovante fictício.');
  const proof=await getProof();
  const upload=()=>person.storage.from(bucket).upload(key,proof,{contentType:'image/png',upsert:false});
  const before=snapshot();
  const balance=await getBalance();
  const custody=await getCustody();
  ensure(custody && Number(custody.custody_cents)>=100,'A fixture não tem saldo disponível para repasse.');

  setStage('pausa — instalação do bloqueio no backend');
  query(pauseSql);
  try {
    const blocked=async (action,label)=>{
      const result=await action();
      ensure(result.error?.code==='PT503' && result.error.message==='EED_WRITES_PAUSED',label+' não retornou o bloqueio esperado.');
    };
    setStage('pausa — bloqueio de inscrição, Pix, Storage e repasse');
    await blocked(enrollment,'Inscrição');
    await blocked(()=>prepare(pix),'Pix');
    await blocked(()=>confirm(remittance),'Repasse');
    ensure((await upload()).error,'O comprovante foi aceito durante a pausa.');
    ensure(snapshot()===before,'A tentativa bloqueada alterou algum registro.');
    ensure(JSON.stringify(await getBalance())===JSON.stringify(balance),'O saldo mudou durante a pausa.');
    ensure((await getProof()).equals(proof),'A leitura privada deixou de retornar o comprovante original.');
  } finally {
    query(resumeSql);
  }

  setStage('retomada — mesmas operações e reconciliação');
  ensure(data(await enrollment(),'Inscrição após a pausa')===enroll,'A inscrição não voltou a funcionar.');
  ensure(data(await prepare(pix),'Pix após a pausa')==='awaiting_receipt','O Pix retornou em estado inesperado.');
  data(await upload(),'Upload da mesma chave após a pausa');
  await rpc(person,'finish_payment',{p_id:receiptPayment});
  data(await confirm(remittance),'Repasse após a pausa');
  const after=JSON.parse(snapshot());
  const afterCustody=await getCustody();
  ensure(after.enrollment===1 && after.pix===1 && after.proof===1 && after.remittance==='confirmed' &&
    after.payment_status==='pending','O estado final indica lançamento incompleto ou duplicado.');
  ensure(Number(afterCustody?.custody_cents)===Number(custody.custody_cents)-100 &&
    Number(afterCustody?.remitted_cents)===Number(custody.remitted_cents)+100,'O repasse não baixou o caixa exatamente uma vez.');
  ensure(JSON.stringify(await getBalance())===JSON.stringify(balance),'O repasse ou Pix pendente alterou o saldo da inscrição.');
}

async function previousBrowserOutcome(reports,query) {
  const names=(await readdir(reports)).filter(name=>/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/.test(name));
  for (const name of names.sort().reverse()) {
    const report=await readFile(join(reports,name),'utf8').then(JSON.parse).catch(()=>null);
    if (!Array.isArray(report?.results)) continue;
    const browser=report.results.find(item=>item.name===browserCheckName && item.result==='falhou' && !item.diagnostics);
    if (!browser) continue;
    const stamp=name.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.json$/,'T$1:$2:$3.$4Z');
    if (!Number.isFinite(Date.parse(stamp))) continue;
    const finished=new Date(stamp).toISOString();
    const matches=JSON.parse(query(`
      with candidates as (
        select u.id,r.created_at,r.user_id
        from auth.users u left join app_private.leader_access_requests r on r.user_id=u.id
        where u.email ~ '^release-leader-[0-9a-f]{8}@example[.]invalid$'
          and u.created_at between '${finished}'::timestamptz-interval '3 minutes' and '${finished}'::timestamptz
      )
      select coalesce(jsonb_agg(jsonb_build_object(
        'pendingCreated', c.created_at <= '${finished}'::timestamptz,
        'approved',exists(select 1 from app_private.leader_access_history h where h.user_id=c.id
          and h.action='approved' and h.recorded_at<='${finished}'::timestamptz),
        'revoked',exists(select 1 from app_private.leader_access_history h where h.user_id=c.id
          and h.action='revoked' and h.recorded_at<='${finished}'::timestamptz)
      )),'[]'::jsonb) from candidates c`));
    return {report:name,candidates:matches.length,...(matches.length===1 ? matches[0] : {})};
  }
  return null;
}

export async function runReleaseChecks({target,client,query,browserOnly=false}) {
  const fixture=inspectFixture(query);
  const reports=join(root,'test-results','local-release');
  await mkdir(reports,{recursive:true,mode:0o700});
  const stamp=new Date().toISOString().replace(/[:.]/g,'-');
  const previous=browserOnly ? await previousBrowserOutcome(reports,query) : null;
  if (previous?.candidates===1) {
    console.log('Banco da rodada anterior: solicitação '+(previous.pendingCreated?'criada':'ausente')+
      ', aprovação '+(previous.approved?'registrada':'ausente')+
      ', revogação '+(previous.revoked?'registrada':'ausente')+'.');
  }
  const operator=client(target.operator);
  const admin=await renewFixtureAccount(operator,fixture.admin,'admin@example.invalid');
  const checks={target,fixture,client,query,operator,admin};
  const results=[];
  const diagnostics={steps:[],http:[],visible:{},pageErrors:0,viteWarnings:0,viteErrors:0};
  const selected=[[browserCheckName,browserCheck]];
  if (!browserOnly) selected.push(['Pausa e retomada de escritas',pauseCheck]);
  let stage;
  for (const [name,test] of selected) {
    const evidence=name===browserCheckName ? {diagnostics} : {};
    stage='pré-requisitos';
    try {
      await test({...checks,reports,stamp,diagnostics,setStage:value=>{stage=value;}});
      results.push({name,result:'passou',...evidence});
      console.log('PASSOU '+name+'.');
    } catch (error) {
      const reason=error.name==='TimeoutError' ? 'o estado esperado não apareceu no navegador' : error.message.split('\n')[0];
      results.push({name,result:'falhou',stage,reason,...evidence});
      console.error('FALHOU '+name+' ('+stage+'): '+reason);
    }
  }
  const report=join(reports,stamp+'.json');
  const previousBrowser=previous ? {previousBrowser:previous} : {};
  await writeFile(report,JSON.stringify({environment:'laboratório local restaurado',results,...previousBrowser},null,2)+'\n',
    {mode:0o600,flag:'wx'});
  console.log('Relatório sem credenciais: '+report);
  if (results.some(item=>item.result==='falhou')) process.exitCode=1;
}
