import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium, devices } from '../node_modules/.evento-e2e/node_modules/playwright/index.mjs';
import { apiUrl, appUrl, mailUrl, localSql, setupFixture } from './v1-homologation-fixture.mjs';

const results=[];
const screenshots=[];
const errors=[];
const unexpectedOrigins=new Set();
const output=process.env.EED_QA_RESULTS;
assert.ok(output,'Informe EED_QA_RESULTS para salvar as evidências.');
await mkdir(output,{recursive:true});
const eventPath='/app/?evento=alta-frequencia-2027';
const name='Liderança de teste A';
const participant='Participante interno de teste';
let fixture, identitiesForTest, signedIn, calendar, paused, coverage, migrations, browser;
let admin, leader, outsider, visitor, personalId;

async function step(name,test) {
  try {
    await test();
    results.push({name,status:'passou'});
    console.log('OK '+name);
  } catch (error) {
    const lines=error.message.replace(/\u001b\[[0-9;]*m/g,'').replace(/(https?:\/\/[^\s'"<>]+)[?#][^\s'"<>]*/g,'$1?[omitido]').split('\n');
    const detail=[lines[0], lines.find(line=>line.includes('waiting for'))].filter(Boolean).join(' · ');
    results.push({name,status:'falhou',error:detail});
    console.error('FALHA '+name+' · '+detail);
    throw error;
  }
}

async function newPage(settings={}) {
  const context=await browser.newContext({serviceWorkers:'block',...settings});
  await context.route('**/*',route=>{
    const destination=new URL(route.request().url());
    if (destination.origin===appUrl || destination.origin===apiUrl) return route.continue();
    unexpectedOrigins.add(destination.origin);
    return route.abort();
  });
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror',error=>errors.push(error.message));
  return page;
}
const button=(page,name)=>page.getByRole('button',{name,exact:true});
const link=(page,name)=>page.getByRole('link',{name,exact:true});
const heading=(page,name)=>page.getByRole('heading',{name,exact:true});
const show = async locator => locator.waitFor({state:'visible'});
const absent = async locator => assert.equal(await locator.count(),0);
const notice = (page,text) => page.getByText(text,{exact:false}).first();
const app = (page,path=eventPath) => page.goto(appUrl+path);
async function shot(page,file) {
  await page.screenshot({path:join(output,file),fullPage:false,animations:'disabled'});
  screenshots.push(file);
}
async function noOverflow(page) {
  const width=await page.evaluate(()=>({viewport:innerWidth,page:document.documentElement.scrollWidth}));
  assert.ok(width.page<=width.viewport+1,'Rolagem horizontal indevida em '+width.viewport+' px.');
}
async function login(page,identity,path=eventPath) {
  await app(page,path);
  await page.locator('input[name=email]').fill(identity.email);
  await page.locator('input[name=password]').fill(identity.password);
  await button(page,'Entrar').click();
}
async function openPeople(page,groupId) {
  await button(page,'Meu grupo').first().click();
  const management=page.getByText('Gestão de participantes',{exact:true});
  await show(management);
  if (!(await management.evaluate(summary=>summary.parentElement.open))) await management.click();
  await page.locator('select[name=group]').selectOption(groupId);
}
async function fillParticipant(form,fullName,age,phone='48900000001') {
  await form.locator('[name=name]').fill(fullName);
  await form.locator('[name=age]').fill(String(age));
  await form.locator('[name=phone]').fill(phone);
  await form.locator('[name=emergencyName]').fill('Contato fictício');
  await form.locator('[name=emergencyPhone]').fill('48900000002');
  await form.locator('[name=relationship]').selectOption('familiar');
}
async function confirmationLink(email,subject=/confirm/i) {
  for (let attempt=0;attempt<25;attempt++) {
    const response=await fetch(mailUrl+'/api/v1/messages');
    assert.ok(response.ok,'Capturador de e-mail local indisponível.');
    const list=await response.json();
    const message=list.messages?.find(item=>item.To?.some(recipient=>recipient.Address===email) && subject.test(item.Subject));
    if (message) {
      const response=await fetch(mailUrl+'/api/v1/message/'+encodeURIComponent(message.ID));
      assert.ok(response.ok,'E-mail local indisponível.');
      const body=await response.json();
      const href=body.HTML?.match(/href="([^"]+)"/)?.[1] ?? body.Text?.match(/https?:\/\/\S+/)?.[0];
      assert.ok(href,'O e-mail de teste não contém link.');
      const verify=new URL(href.replaceAll('&amp;','&'));
      assert.equal(verify.origin,apiUrl,'O link de confirmação saiu do Supabase local.');
      assert.equal(verify.pathname,'/auth/v1/verify');
      assert.equal(new URL(verify.searchParams.get('redirect_to')).origin,appUrl);
      return verify.href;
    }
    await wait(350);
  }
  throw new Error('E-mail de confirmação ausente no capturador local.');
}

try {
  await step('Fixture descartável, migrations verificadas e pausa 18/18',async()=>{
    ({fixture,identitiesForTest,signedIn,calendar,paused,coverage,migrations}=await setupFixture());
    browser=await chromium.launch({
      executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,
    });
    visitor=await newPage({viewport:{width:1440,height:900}});
    leader=await newPage(devices['iPhone 13']);
    admin=await newPage({viewport:{width:1366,height:900}});
    outsider=await newPage(devices['Pixel 7']);
  });
  await step('Página pública e rota antiga sem autoinscrição',async()=>{
    await app(visitor,'/');
    await show(link(visitor,'Entrar no aplicativo').first());
    await absent(visitor.getByRole('link',{name:/inscreva|fazer inscrição/i}));
    await shot(visitor,'01-pagina-publica.png');
    await app(visitor,'/app/?evento=laboratorio-participante&cadastro=1');
    await show(button(visitor,'Entrar'));
    await absent(button(visitor,'Criar conta'));
    await app(visitor,eventPath+'#convite='+'a'.repeat(64));
    await show(notice(visitor,'Convite indisponível'));
    await absent(button(visitor,'Criar conta'));
    await button(visitor,'Ir para o aplicativo').click();
    await show(button(visitor,'Entrar'));
    assert.equal(localSql("select public.event_portal_is_open('laboratorio-participante');"),'f');
    for (const role of ['anon','authenticated']) {
      assert.equal(localSql(`select has_function_privilege('${role}',
        'public.save_retreat_participant_profile(text,integer,uuid,uuid,integer,text,text,text,text)',
        'EXECUTE');`),'f');
    }
  });
  await step('Primeiro acesso em tela móvel e e-mail ainda não confirmado',async()=>{
    await app(leader,'/');
    await link(leader,'Entrar no aplicativo').first().click();
    await link(leader,'Primeiro acesso').click();
    const signup=leader.locator('form').filter({has:button(leader,'Criar conta')});
    await show(heading(leader,'Primeiro acesso'));
    await noOverflow(leader);
    await shot(leader,'02-primeiro-acesso-iphone-390.png');
    await signup.locator('[name=name]').fill(name);
    await signup.locator('[name=email]').fill(identitiesForTest.applicant.email);
    const password=signup.locator('[name=password]');
    const toggle=button(signup,'Mostrar senha');
    await toggle.click();
    assert.equal(await password.getAttribute('type'),'text');
    await toggle.click();
    assert.equal(await password.getAttribute('type'),'password');
    await password.fill(identitiesForTest.applicant.password);
    await signup.locator('[name=confirmPassword]').fill('Diferente-ficticia-2026');
    await button(leader,'Criar conta').click();
    await show(notice(leader,'As senhas precisam ser iguais.'));
    await signup.locator('[name=confirmPassword]').fill(identitiesForTest.applicant.password);
    await button(leader,'Criar conta').click();
    await show(heading(leader,'Confirme seu e-mail'));
    await login(visitor,identitiesForTest.applicant);
    await show(notice(visitor,'Confirme o e-mail de cadastro antes de entrar.'));
  });
  await step('Confirmar pelo e-mail capturado e solicitar vínculo',async()=>{
    await leader.goto(await confirmationLink(identitiesForTest.applicant.email),{waitUntil:'domcontentloaded'});
    await leader.waitForURL(url=>url.origin===appUrl);
    const account=await signedIn('applicant');
    const request=link(leader,'Solicitar acesso');
    if (await request.count()) await request.first().click();
    else await app(leader,eventPath+'&solicitar-acesso=1');
    await show(heading(leader,'Solicitar acesso de líder'));
    await leader.locator('select[name=church]').selectOption({label:'Congregação fictícia A'});
    await leader.locator('input[name=phone]').fill('48900000000');
    await button(leader,'Enviar solicitação').click();
    await show(notice(leader,'Após a aprovação pela administração'));
    await absent(button(leader,'Cadastrar participante'));
    const selfApproval=await account.rpc('decide_leader_access_request',{p_user_id:identitiesForTest.applicant.id,
      p_action:'approved',p_church_id:fixture.churchA,p_directory_leader_id:fixture.entryA});
    assert.equal(selfApproval.error?.code,'42501');
    await shot(leader,'03-vinculo-pendente-iphone-390.png');
  });
  await step('Administrador aprova vínculo no evento em rascunho',async()=>{
    await login(admin,identitiesForTest.admin,'/app/');
    await show(heading(admin,'Solicitações de acesso'));
    const entry=admin.locator('details').filter({has:admin.locator('summary',{hasText:name})});
    await entry.locator('summary').click();
    await show(entry.getByText(/E-mail confirmado/));
    await entry.locator('select[name=entry]').selectOption(fixture.entryA);
    await button(entry,'Aprovar').click();
    await show(entry.locator('summary',{hasText:'Aprovado'}));
    fixture.retreatA=localSql(`select id from public.event_groups where event_id='${fixture.retreat}' and church_id='${fixture.churchA}';`);
    assert.match(fixture.retreatA,/^[0-9a-f-]{36}$/);
    await shot(admin,'04-aprovacao-administrador.png');
    await app(leader);
    await show(notice(leader,'Congregação fictícia A'));
    await show(notice(leader,'Rascunho'));
    await openPeople(leader,fixture.retreatA);
    await show(notice(leader,'O cadastro interno está suspenso'));
    await absent(button(leader,'Cadastrar participante'));
  });
  await step('Líder cadastra e edita participante no rascunho com a pausa ativa',async()=>{
    const {price,official}=await calendar();
    await app(leader);
    await openPeople(leader,fixture.retreatA);
    const create=leader.locator('form').filter({has:button(leader,'Cadastrar participante')});
    await show(button(leader,'Cadastrar participante'));
    await fillParticipant(create,participant,20);
    await button(leader,'Cadastrar participante').click();
    await show(notice(leader,'Participante cadastrado.'));
    const row=leader.getByText(participant+' ·',{exact:false}).first().locator('..');
    await button(row,'Ver contatos do retiro').click();
    await button(row,'Editar cadastro').click();
    await fillParticipant(row.locator('form'),participant+' editado',21,'48900000003');
    await button(row,'Salvar cadastro').click();
    await show(notice(leader,participant+' editado'));
    await noOverflow(leader);
    await shot(leader,'05-participante-interno-iphone-390.png');
    const a=await signedIn('applicant');
    const {data,error}=await a.from('registrations').select('id,price_cents,initial_financial_lot_id').eq('event_id',fixture.retreat);
    assert.ifError(error);
    assert.equal(data.length,1);
    assert.equal(data[0].price_cents,price);
    assert.ok(data[0].initial_financial_lot_id);
    personalId=data[0].id;
    if (official) {
      await app(visitor,'/eventos/alta-frequencia-2027/');
      await show(notice(visitor,'A partir de 02/02/2027'));
      await show(notice(visitor,'quite o saldo até'));
      assert.equal(await visitor.getByText(/parcelado/).count(),1);
      await visitor.locator('#lotes').scrollIntoViewIfNeeded();
      await visitor.locator('#lotes').screenshot({path:join(output,'10-calendario-oficial-site.png'),animations:'disabled'});
      screenshots.push('10-calendario-oficial-site.png');
      await button(leader,'Evento').click();
      await show(notice(leader,'A partir de 02/02/2027'));
      await show(notice(leader,'Saldo até 08/01/2027'));
      assert.equal(await leader.getByText(/parcelado/).count(),1);
      for (const lot of official.lots) {
        const formatted=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'}).format(lot.priceCents/100);
        await show(visitor.locator('#lotes').getByText(formatted,{exact:true}));
        const amount=leader.locator('.leader-lots').getByText(formatted,{exact:true});
        await show(amount);
        const lines=await amount.evaluate(element=>{
          const range=document.createRange();
          range.selectNodeContents(element);
          return range.getClientRects().length;
        });
        assert.equal(lines,1,'Preço quebrado em mais de uma linha no celular.');
      }
      await noOverflow(leader);
      await leader.locator('.leader-lots').screenshot({path:join(output,'11-calendario-oficial-app.png'),animations:'disabled'});
      screenshots.push('11-calendario-oficial-app.png');
    }
    paused();
  });
  await step('Segunda congregação isolada no painel e nas consultas',async()=>{
    await login(outsider,identitiesForTest.outsider);
    await show(notice(outsider,'Congregação fictícia B'));
    await openPeople(outsider,fixture.retreatB);
    await absent(outsider.getByText(participant+' editado',{exact:false}));
    const b=await signedIn('outsider');
    const result=await b.from('registrations').select('id').eq('id',personalId);
    assert.ifError(result.error);
    assert.deepEqual(result.data,[]);
    const edit=await b.rpc('update_managed_participant',{p_registration:personalId,p_name:'Edição proibida',
      p_age:21,p_phone:'48900000003',p_emergency_name:'Contato fictício',p_emergency_phone:'48900000002',
      p_emergency_relationship:'familiar'});
    assert.equal(edit.error?.code,'42501');
    await noOverflow(outsider);
    await shot(outsider,'06-isolamento-android-412.png');
  });
  await step('Pausa bloqueia recebimentos e ambos os buckets de comprovante',async()=>{
    const a=await signedIn('applicant');
    assert.equal((await a.rpc('read_financial_write_pause')).data,true);
    const proposed=await a.rpc('create_financial_operation',{
      p_id:randomUUID(),p_group:fixture.retreatA,p_kind:'payment',p_destination:'organization',p_amount:5000,
      p_method:'pix',p_reported:'2026-12-01T10:00:00',p_receiver:null,p_note:'Fixture',p_extension:'png',
      p_allocations:[{registration_id:personalId,amount_cents:5000}],
    });
    assert.equal(proposed.error?.code,'42501');
    for (const [bucket,path] of [
      ['payment-receipts','fixture.png'],['financial-receipts','fixture.png'],
    ]) {
      const attempt=await a.storage.from(bucket).upload(path,new Blob(['fixture'],{type:'image/png'}),{contentType:'image/png'});
      assert.ok(attempt.error,'O upload da fixture deveria estar bloqueado.');
      const error=(()=>{try {
        localSql(`insert into storage.objects(bucket_id,name) values ('${bucket}','fixture-pausa.png');`);
        return null;
      } catch (error) { return error; }})();
      assert.match(error?.message ?? '',/EED_WRITES_PAUSED/);
    }
    paused();
    assert.equal(localSql('select count(*) from app_private.financial_operations;'),'0');
    assert.equal(localSql("select count(*) from storage.objects where bucket_id in ('payment-receipts','financial-receipts');"),'0');
    await button(leader,'Pagamentos').click();
    await show(notice(leader,'A conferência dos comprovantes legados está disponível para consulta.'));
    await button(leader,'Recebimentos externos').click();
    await show(heading(leader,'Conferência financeira'));
    await absent(leader.getByText('Registrar recebimento externo',{exact:true}));
    await noOverflow(leader);
    await shot(leader,'07-financeiro-pausado-iphone-390.png');
  });

  await step('Duplicidade, Pix no iPhone, cartão no Android, saldos e revisão independente',async()=>{
    const a=await signedIn('applicant');
    const b=await signedIn('outsider');
    const reviewer=await signedIn('admin');
    const shared={
      p_name:participant+' editado',p_age:21,p_phone:'+55 (48) 90000-0003',
      p_emergency_name:'Contato fictício',p_emergency_phone:'48900000002',p_emergency_relationship:'familiar',
    };
    const duplicate=await a.rpc('register_managed_participant',{...shared,p_id:randomUUID(),p_group_id:fixture.retreatA});
    assert.equal(duplicate.error?.message,'EED_POSSIBLE_DUPLICATE_PARTICIPANT');
    const second=await b.rpc('register_managed_participant',{...shared,p_name:'Participante fictício Android',
      p_id:randomUUID(),p_group_id:fixture.retreatB});
    assert.ifError(second.error);
    const crossDuplicate=await b.rpc('update_managed_participant',{...shared,p_registration:second.data});
    assert.equal(crossDuplicate.error?.message,'EED_POSSIBLE_DUPLICATE_PARTICIPANT');
    localSql(`update app_private.event_operation_releases set manual_receipts=true where event_id='${fixture.retreat}';`);
    const localDate=new Date(Date.now()-4*3600000).toISOString().slice(0,16);
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6okQAAAAASUVORK5CYII=','base64');
    async function record(page,group,person,method,value,attachment) {
      await app(page);
      await button(page,'Pagamentos').click();
      await button(page,'Recebimentos externos').click();
      await notice(page,'Registrar recebimento externo').click();
      const form=page.locator('#novo-lancamento-financeiro form');
      const groupSelect=page.locator('#dashboard-financial-operations select').first();
      if (await groupSelect.inputValue()!==group) await groupSelect.selectOption(group);
      await form.locator('select[name=destination]').selectOption('organization');
      await form.locator('select[name=method]').selectOption(method);
      await form.locator('input[name=reported]').fill(localDate);
      await form.getByLabel('Valor total (R$)').fill(value);
      await form.getByRole('checkbox',{name:person,exact:true}).check();
      await form.getByLabel('Valor da parcela de '+person+' (R$)').fill(value);
      if (attachment) await form.locator('input[type=file]').setInputFiles({name:'fixture.png',mimeType:'image/png',buffer:png});
      await button(form,'Enviar para conferência').click();
      await show(notice(page,'Enviado para conferência do administrador.'));
      await noOverflow(page);
    }
    await record(leader,fixture.retreatA,participant+' editado','pix','30,00',true);
    await shot(leader,'12-pix-iphone.png');
    await record(outsider,fixture.retreatB,'Participante fictício Android','card','50,00',true);
    await shot(outsider,'13-cartao-android.png');
    const pending=await a.from('registration_balances').select('confirmed_cents,pending_cents,balance_cents').eq('registration_id',personalId).single();
    assert.ifError(pending.error);
    assert.deepEqual(pending.data,{confirmed_cents:0,pending_cents:3000,balance_cents:25000});
    const adminReport=await reviewer.rpc('read_financial_report',{
      p_organization_id:null,p_event_id:fixture.retreat,p_group_id:fixture.retreatA,p_state:null,p_offset:0,p_limit:25,
    });
    assert.ifError(adminReport.error);
    assert.equal(adminReport.data.pending_cents,3000);
    const unrelated=await b.from('registration_balances').select('registration_id,pending_cents').eq('registration_id',personalId);
    assert.ifError(unrelated.error);
    assert.deepEqual(unrelated.data,[]);
    const before=await a.rpc('read_financial_operations',{p_group:fixture.retreatA});
    assert.ifError(before.error);
    const pix=before.data.find(row=>row.method==='pix');
    assert.ok(pix?.receipt_path);
    const denial=await b.storage.from('financial-receipts').download(pix.receipt_path);
    assert.ok(denial.error);
    assert.ok(!(await a.storage.from('financial-receipts').download(pix.receipt_path)).error);
    const approval=await reviewer.rpc('review_financial_operation',{p_id:pix.id,p_decision:'confirmed',p_effective:localDate,p_reason:'Comprovante de ensaio'});
    assert.ifError(approval.error);
    const card=await a.rpc('create_financial_operation',{p_id:randomUUID(),p_group:fixture.retreatA,p_kind:'payment',p_destination:'organization',
      p_amount:2000,p_method:'card',p_reported:localDate,p_receiver:null,p_note:'Ensaio',p_extension:null,
      p_allocations:[{registration_id:personalId,amount_cents:2000}]});
    assert.ifError(card.error);
    const row=(await a.rpc('read_financial_operations',{p_group:fixture.retreatA})).data.find(row=>row.method==='card');
    assert.ifError((await a.rpc('submit_financial_operation',{p_id:row.id})).error);
    assert.ifError((await reviewer.rpc('review_financial_operation',{p_id:row.id,p_decision:'confirmed',p_effective:localDate,p_reason:'Cartão de ensaio'})).error);
    const final=await a.from('registration_balances').select('confirmed_cents,pending_cents,balance_cents').eq('registration_id',personalId).single();
    assert.ifError(final.error);
    assert.deepEqual(final.data,{confirmed_cents:5000,pending_cents:0,balance_cents:20000});
    const guarantee=await a.rpc('read_registration_lot',{p_registration:personalId}).single();
    assert.ifError(guarantee.error);
    assert.equal(guarantee.data.status,'guaranteed');
    assert.equal(guarantee.data.minimum_cents,5000);
    const deadline=localSql(`select concat_ws(',',app_private.financial_balance_deadline_status('${personalId}','2027-01-08',25000,'2027-01-09 02:59:59+00'),
      app_private.financial_balance_deadline_status('${personalId}','2027-01-08',25000,'2027-01-09 03:00:00+00'));`);
    assert.equal(deadline,'due,overdue');
    const ownId=randomUUID();
    assert.ifError((await reviewer.rpc('create_financial_operation',{p_id:ownId,p_group:fixture.retreatA,p_kind:'payment',
      p_destination:'organization',p_amount:500,p_method:'card',p_reported:localDate,p_receiver:null,p_note:null,p_extension:null,
      p_allocations:[{registration_id:personalId,amount_cents:500}]})).error);
    assert.ifError((await reviewer.rpc('submit_financial_operation',{p_id:ownId})).error);
    assert.equal((await reviewer.rpc('review_financial_operation',{p_id:ownId,p_decision:'confirmed',p_effective:localDate,p_reason:'Deve recusar'})).error?.code,'42501');
    assert.equal(localSql(`select status from app_private.financial_operations where id='${ownId}';`),'pending');
    paused();
  });
  if(migrations.some(file=>file.startsWith('20261224140926_'))) {
    await step('Dinheiro com recibo privado e cancelamento pelo autor no perfil iPhone',async()=>{
      const a=await signedIn('applicant');
      const b=await signedIn('outsider');
      const before=await a.from('registration_balances').select('confirmed_cents,pending_cents,balance_cents').eq('registration_id',personalId).single();
      assert.ifError(before.error);
      await app(leader);
      await button(leader,'Pagamentos').click();
      await button(leader,'Recebimentos externos').click();
      await notice(leader,'Registrar recebimento externo').click();
      const form=leader.locator('#novo-lancamento-financeiro form');
      await form.locator('select[name=destination]').selectOption('congregation');
      await form.locator('select[name=method]').selectOption('cash');
      await form.getByLabel('Nome de quem recebeu').fill('Recebedor de ensaio');
      await form.getByRole('checkbox',{name:/Confirmo o recebimento em dinheiro/}).check();
      await form.locator('input[name=reported]').fill(new Date(Date.now()-4*3600000).toISOString().slice(0,16));
      await form.getByLabel('Valor total (R$)').fill('15,00');
      await form.getByRole('checkbox',{name:participant+' editado',exact:true}).check();
      await form.getByLabel('Valor da parcela de '+participant+' editado (R$)').fill('15,00');
      const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6okQAAAAASUVORK5CYII=','base64');
      await form.locator('input[type=file]').setInputFiles({name:'recibo.png',mimeType:'image/png',buffer:png});
      await button(form,'Enviar para conferência').click();
      await show(notice(leader,migrations.some(file=>file.endsWith('_regional_receipts_and_remittances.sql'))
        ? 'Enviado para conferência da congregação.' : 'Enviado para conferência do administrador.'));
      const operations=await a.rpc('read_financial_operations',{p_group:fixture.retreatA});
      assert.ifError(operations.error);
      const cash=operations.data.find(row=>row.method==='cash');
      assert.equal(cash.status,'pending');
      assert.ok(cash.receipt_path);
      const pending=await a.from('registration_balances').select('confirmed_cents,pending_cents,balance_cents').eq('registration_id',personalId).single();
      assert.ifError(pending.error);
      assert.equal(pending.data.pending_cents,before.data.pending_cents+1500);
      assert.equal((await b.rpc('cancel_pending_financial_operation',{p_id:cash.id,p_reason:'Ensaio',p_confirmed:true})).error?.code,'42501');
      assert.ok((await b.storage.from('financial-receipts').download(cash.receipt_path)).error);
      const item=leader.locator('[data-operation-id="'+cash.id+'"]');
      await item.locator('summary').filter({hasText:'Cancelar recebimento'}).click();
      await item.getByLabel('Motivo do cancelamento').fill('Duplicidade simulada no ambiente local');
      await item.getByRole('checkbox',{name:/Confirmo o cancelamento/}).check();
      await button(item,'Confirmar cancelamento').click();
      await show(notice(leader,'Recebimento cancelado.'));
      const after=await a.from('registration_balances').select('confirmed_cents,pending_cents,balance_cents').eq('registration_id',personalId).single();
      assert.ifError(after.error);
      assert.deepEqual(after.data,before.data);
      assert.ok(!(await a.storage.from('financial-receipts').download(cash.receipt_path)).error);
      const result=(await a.rpc('read_financial_operations',{p_group:fixture.retreatA})).data.find(row=>row.id===cash.id);
      assert.equal(result.status,'cancelled');
      assert.equal(result.history.filter(row=>row.action==='cancelled').length,1);
      await noOverflow(leader);
      await shot(leader,'14-dinheiro-cancelado-iphone.png');
      paused();
    });
  }
  if (migrations.some(file=>file.endsWith('_regional_receipts_and_remittances.sql'))) {
    await step('Pix oficial: dados e cópia de somente 14 dígitos',async()=>{
      await visitor.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:appUrl});
      await app(visitor,'/eventos/alta-frequencia-2027/');
      await show(notice(visitor,'JESSICA RAMOS ADAO'));
      await show(notice(visitor,'65.323.157/0001-01'));
      await button(visitor,'Copiar chave Pix').click();
      await show(notice(visitor,'Chave Pix copiada.'));
      assert.equal(await visitor.evaluate(()=>navigator.clipboard.readText()),'65323157000101');
      await shot(visitor,'15-pix-oficial.png');
      await app(leader);
      await button(leader,'Evento').click();
      await show(notice(leader,'JESSICA RAMOS ADAO'));
      await show(notice(leader,'65.323.157/0001-01'));
      await noOverflow(leader);
    });
    await step('Conferência por destino, repasses, reversão e promoção simulada',async()=>{
      const a=await signedIn('applicant');
      const other=await signedIn('outsider');
      const reviewer=await signedIn('admin');
      const date=new Date(Date.now()-4*3600000).toISOString().slice(0,16);
      const person=randomUUID();
      assert.ifError((await a.rpc('register_managed_participant',{
        p_id:person,p_group_id:fixture.retreatA,p_name:'Participante da conferência regional',p_age:24,
        p_phone:'48900000455',p_emergency_name:'Contato do ensaio',p_emergency_phone:'48900000456',
        p_emergency_relationship:'familiar',
      })).error);
      const decision=(client,id,kind='confirmed')=>client.rpc('review_financial_operation',{
        p_id:id,p_decision:kind,p_effective:kind==='confirmed'?date:null,p_reason:'Evidência da conferência local',
      });
      const receive=async(client,id,destination,cents)=>{
        assert.ifError((await client.rpc('create_cash_receipt',{p_id:id,p_group:fixture.retreatA,p_destination:destination,p_amount:cents,
          p_reported:date,p_receiver:'Responsável de ensaio',p_note:null,p_extension:null,p_declared:true,
          p_allocations:[{registration_id:person,amount_cents:cents}]})).error);
        assert.ifError((await client.rpc('submit_financial_operation',{p_id:id})).error);
      };
      const localId=randomUUID(), directId=randomUUID();
      await receive(a,localId,'congregation',5000);
      assert.equal((await decision(other,localId)).error?.code,'42501');
      await app(leader);
      await button(leader,'Pagamentos').click();
      await button(leader,'Recebimentos externos').click();
      const item=leader.locator('[data-operation-id="'+localId+'"]');
      await item.locator('input[name=effective]').fill(date);
      await item.getByLabel('Justificativa').fill('Conferência de caixa no ensaio');
      await item.getByRole('checkbox',{name:/Conferi os dados/}).check();
      await button(item,'Confirmar recebimento').click();
      await show(notice(leader,'Conferência registrada.'));
      await shot(leader,'16-confirmacao-congregacao.png');
      assert.ifError((await decision(a,localId)).error);
      const lot=await a.rpc('read_registration_lot',{p_registration:person}).single();
      assert.ifError(lot.error);
      assert.equal(lot.data.status,'guaranteed');
      const balances=async()=> (await a.from('registration_balances').select('confirmed_cents,balance_cents').eq('registration_id',person).single()).data;
      assert.deepEqual(await balances(),{confirmed_cents:5000,balance_cents:20000});
      await receive(reviewer,directId,'organization',1000);
      assert.equal((await decision(reviewer,directId)).error?.code,'42501');
      assert.equal((await decision(a,directId)).error?.code,'42501');
      const target=(await a.auth.getUser()).data.user.id;
      const original=(await reviewer.auth.getUser()).data.user.id;
      const org=localSql(`select organization_id from public.events where id='${fixture.retreat}';`).trim();
      assert.equal(localSql("select has_function_privilege('authenticated','app_private.grant_regional_administrator(uuid,uuid,uuid,text)','execute');").trim(),'f');
      const prior=await a.from('organization_admins').select('user_id').eq('user_id',target);
      assert.deepEqual(prior.data,[]);
      localSql(`select app_private.grant_regional_administrator('${org}','${original}','${target}','Promoção simulada no banco local');`);
      const promoted=await a.from('organization_admins').select('organization_id').eq('user_id',target).single();
      assert.ifError(promoted.error);
      assert.equal(promoted.data.organization_id,org);
      assert.equal(localSql(`select count(*) from app_private.regional_administrator_audit where administrator_id='${target}';`).trim(),'1');
      assert.ifError((await decision(a,directId)).error);
      const cashBefore=await balances();
      assert.deepEqual(cashBefore,{confirmed_cents:6000,balance_cents:19000});
      const create=(id,cents,ref)=>a.rpc('create_congregation_remittance',{p_id:id,p_group:fixture.retreatA,p_amount:cents,
        p_reported:date,p_reference:ref,p_extension:'png'});
      const proof=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6okQAAAAASUVORK5CYII=','base64');
      const first=randomUUID(),second=randomUUID();
      assert.equal((await create(randomUUID(),5001,'BANCOEXCESSO')).error?.code,'22023');
      for (const [id,cents,ref] of [[first,2000,'BANCOLOCAL01'],[second,3000,'BANCOLOCAL02']]) {
        const r=await create(id,cents,ref);
        assert.ifError(r.error);
        assert.ifError((await a.storage.from('financial-receipts').upload(r.data,proof,{contentType:'image/png'})).error);
        assert.ok((await other.storage.from('financial-receipts').download(r.data)).error);
        assert.ifError((await a.rpc('submit_financial_operation',{p_id:id})).error);
        assert.equal((await decision(a,id)).error?.code,'42501');
        if (id===first) assert.equal((await create(randomUUID(),1000,'banco-local01')).error?.code,'23505');
        assert.ifError((await decision(reviewer,id)).error);
      }
      assert.deepEqual(await balances(),cashBefore);
      const custody=async()=> (await reviewer.rpc('read_financial_custody')).data.find(row=>row.group_id===fixture.retreatA);
      assert.equal((await custody()).custody_cents,0);
      assert.equal((await custody()).remitted_cents,5000);
      await app(leader);
      await button(leader,'Pagamentos').click();
      await button(leader,'Recebimentos externos').click();
      await notice(leader,'Repasses das congregações').click();
      await show(notice(leader,'Repassado R$ 50,00'));
      await shot(leader,'17-repasses-congregacao.png');
      assert.equal((await decision(reviewer,localId,'reversed')).error?.code,'22023');
      assert.ifError((await decision(reviewer,second,'reversed')).error);
      assert.equal((await custody()).custody_cents,3000);
      assert.deepEqual(await balances(),cashBefore);
      assert.ifError((await decision(reviewer,first,'reversed')).error);
      assert.ifError((await decision(reviewer,localId,'reversed')).error);
      assert.deepEqual(await balances(),{confirmed_cents:1000,balance_cents:24000});
      const reversedLot=await a.rpc('read_registration_lot',{p_registration:person}).single();
      assert.ifError(reversedLot.error);
      assert.equal(reversedLot.data.status,'review');
      // Remove only the simulated role to preserve the existing fixture roles downstream.
      localSql(`delete from public.organization_admins where organization_id='${org}' and user_id='${target}';`);
      paused();
    });
  }
  await step('Evento encerrado mantém consulta e fecha edição interna',async()=>{
    localSql(`update public.events set status='closed' where id='${fixture.retreat}';`);
    await app(leader);
    await show(notice(leader,'Encerrado'));
    await openPeople(leader,fixture.retreatA);
    await show(notice(leader,'As inscrições anteriores ficam disponíveis para consulta.'));
    await show(notice(leader,participant+' editado'));
    await absent(button(leader,'Cadastrar participante'));
    const previous=leader.locator('li').filter({has:leader.locator('strong',{hasText:participant+' editado'})});
    await button(previous,'Ver contatos do retiro').click();
    await show(notice(previous,'Contato fictício'));
    await absent(button(previous,'Editar cadastro'));
    const a=await signedIn('applicant');
    const attempted=await a.rpc('register_managed_participant',{p_id:randomUUID(),p_group_id:fixture.retreatA,
      p_name:'Cadastro bloqueado',p_age:20,p_phone:'48900000001',p_emergency_name:'Contato fictício',
      p_emergency_phone:'48900000002',p_emergency_relationship:'familiar'});
    assert.equal(attempted.error?.code,'22023');
    await shot(leader,'08-historico-encerrado-iphone-390.png');
    await app(admin,'/app/');
    await show(notice(admin,'Encerrado'));
    paused();
  });
  await step('Rotas sem erro JavaScript e responsividade em desktop, iPhone e Android', async()=>{
    await noOverflow(admin);
    const mobileAdmin=await newPage(devices['iPhone 13']);
    await login(mobileAdmin,identitiesForTest.admin,'/app/');
    await show(heading(mobileAdmin,'Painel administrativo'));
    await link(mobileAdmin,'Solicitações de acesso').click();
    await show(heading(mobileAdmin,'Solicitações de acesso'));
    await noOverflow(mobileAdmin);
    await shot(mobileAdmin,'09-administrador-iphone-390.png');
    await noOverflow(leader);
    await noOverflow(outsider);
    assert.deepEqual(errors,[]);
    assert.equal([...unexpectedOrigins].some(origin=>origin.includes('supabase.co')),false);
  });
} catch {
  process.exitCode=1;
} finally {
  await browser?.close();
  const report={
    environment:'Supabase CLI local isolado, GoTrue, PostgREST, PostgreSQL, Storage e Mailpit',
    frontend:'Build de homologação do candidato v1.0, Google Chrome com viewports desktop, iPhone e Android',
    migrations, coverage, results, screenshots, errors,
    remoteGatewaysContacted:false,
  };
  await writeFile(join(output,'resultado.json'),JSON.stringify(report,null,2)+'\n');
}
