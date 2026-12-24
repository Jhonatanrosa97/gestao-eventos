import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile, mkdir, writeFile, access} from 'node:fs/promises';
import {join} from 'node:path';

const require = createRequire(new URL('../node_modules/.evento-e2e/package.json', import.meta.url));
const {chromium} = require('playwright');
const config = JSON.parse(await readFile('.env.e2e.local', 'utf8'));
const app = 'http://127.0.0.1:5187';
const backend = 'https://dpvnuumqmxdefmoenofv.supabase.co';
const viteEnv = await readFile('.env.local','utf8');
const publishableKey=viteEnv.match(/^VITE_SUPABASE_PUBLISHABLE_KEY=(sb_publishable_[\w-]+)\s*$/m)?.[1];
if (!publishableKey) throw Error('Chave pública de homologação indisponível no arquivo local.');
const fixture = config.tag;
const stamp = new Date().toISOString().replace(/[:.]/g,'-');
const output = join('test-results','financial',fixture,stamp);
const results = [];
const screens = [];
const screenshots = new Map();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAoCAIAAADBrGu+AAAAWklEQVR4nO3PUQkAIBTAwJfBYoawfwdD+HEIgwW4zTr764YLGtCCBrSgAS1oQAsa0IIGtKABLWhACxrQgga0oAEtaEALGtCCBrSgAS1oQAsa0IIGtKABLXjsAqADqGqDYrwgAAAAAElFTkSuQmCC','base64');
const brasilia = date=>new Intl.DateTimeFormat('sv-SE',{
  timeZone:'America/Sao_Paulo',dateStyle:'short',timeStyle:'medium',
}).format(date).replace(' ','T').slice(0,16);
const effective = brasilia(new Date(Date.now()-2*60_000));
const safeError = error=>{
  let message=String(error?.message ?? error).split('\n').slice(0,3).join(' ');
  for (const user of Object.values(config.users)) message=message.replaceAll(user.password,'[oculto]');
  return message.replace(/(?:sb_secret_|eyJ)[\w.-]+/g,'[oculto]');
};

if (!/^e2e-[a-f0-9]{8}$/.test(fixture) ||
    !Object.values(config.users).every(user=>user.email.startsWith(fixture+'-') && user.email.endsWith('@example.test'))) {
  throw Error('Fixture fictícia inválida.');
}
const source = await fetch(app+'/src/supabase.ts',{signal:AbortSignal.timeout(5000)});
const viteModule=await source.text();
const servedUrl = viteModule.match(/"VITE_SUPABASE_URL"\s*:\s*"([^"]+)"/)?.[1];
const servedKey = viteModule.match(/"VITE_SUPABASE_PUBLISHABLE_KEY"\s*:\s*"([^"]+)"/)?.[1];
if (!source.ok || servedUrl!==backend || servedKey!==publishableKey) {
  throw Error('O módulo servido pelo Vite não confirma o endpoint de homologação. Nenhum login foi tentado.');
}
await mkdir(output,{recursive:true});
const chrome='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const installed=await access(chrome).then(()=>true,()=>false);
const browser=await chromium.launch(installed?{executablePath:chrome}:{});
const heading = (page,text)=>page.getByRole('heading',{name:text,exact:true});
const fields = page=>page.locator('#novo-lancamento-financeiro');
const reviews = page=>page.getByRole('region',{name:'Conferência financeira',exact:true});
const card = (page, id)=>reviews(page).locator(`[data-operation-id="${id}"]`);
const operationSpec={
  coletivo:{kind:'payment',amount:'70',distributions:[[fixture+' participante','40'],[fixture+' Inscrito A2','30']]},
  parcial:{kind:'remittance',amount:'30'},
  final:{kind:'remittance',amount:'40'},
};
let admin,a,b,participant,receiptPath,pixStatus,deferredReceiptId;
const operationNote=step=>fixture+' financeiro '+step;

async function rpc(page,name,args) {
  return page.evaluate(async ({name,args})=>{
    const {supabase}=await import('/src/supabase.ts');
    const {data,error}=await supabase.rpc(name,args);
    if (error) throw Error('RPC '+name+' falhou ('+(error.code ?? 'sem código')+').');
    return data;
  },{name,args});
}

async function findOperation(step) {
  const rows=await rpc(a,'read_financial_operations',{p_group:config.ids.groupA});
  const expected=operationSpec[step];
  const matching=rows.filter(row=>row.note===operationNote(step));
  assert.ok(matching.length<=1,'Operação fictícia duplicada: '+step);
  const item=matching[0];
  if (!item) {
    const unmarked=rows.some(row=>row.kind===expected.kind && Number(row.amount_cents)===Number(expected.amount)*100);
    assert.ok(!unmarked,'Operação sem identificador na fixture. Preserve-a e prepare outra fixture.');
    return null;
  }
  assert.match(item.id,/^[a-f0-9-]{36}$/i);
  assert.equal(item.kind,expected.kind);
  assert.equal(Number(item.amount_cents),Number(expected.amount)*100);
  assert.equal(item.destination,expected.kind==='payment'?'congregation':'organization');
  assert.deepEqual(item.allocations.map(row=>[row.registration_id,Number(row.amount_cents)]).sort(),
    step==='coletivo'?[[config.ids.reg,4000],[config.ids.other,3000]].sort():[]);
  assert.ok(['draft','pending','confirmed'].includes(item.status),'Estado incompatível para '+step);
  return item;
}

async function picture(page,label) {
  const file=join(output,label+'.png');
  await page.screenshot({path:file,fullPage:true,animations:'disabled'});
  screenshots.set(label,file);
}

async function login(role,welcome) {
  const context = await browser.newContext({viewport:{width:1440,height:950},acceptDownloads:true});
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    // Restrict the authenticated test to the local app and the staging backend.
    return url.origin===app || url.origin===backend ? route.continue() : route.abort();
  });
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(app+'/app/');
  const user=config.users[role];
  await page.locator('input[name=email]').fill(user.email);
  await page.locator('input[name=password]').fill(user.password);
  const response=page.waitForResponse(r=>r.url().startsWith(backend+'/auth/v1/token') && r.request().method()==='POST');
  await page.getByRole('button',{name:'Entrar',exact:true}).click();
  const auth=await response;
  assert.equal(auth.status(),200,'Login fictício recusado pelo Auth de homologação');
  await heading(page,welcome).waitFor();
  return page;
}

function amount(page,label,value) {
  const metric=page.locator('dl div').filter({has:page.getByText(label,{exact:true})});
  return metric.getByText(new RegExp(value.replaceAll('.','\\.'))).waitFor();
}
async function reload(page,name) {
  await page.reload();
  await heading(page,name).waitFor();
}
async function completeOperation(step) {
  const page=a;
  const {kind,amount:total,distributions}=operationSpec[step];
  const existing=await findOperation(step);
  if (existing?.status==='draft') {
    await rpc(a,'submit_financial_operation',{p_id:existing.id});
    await reload(a,'Minhas congregações');
    return existing.id;
  }
  if (existing) return existing.id;
  const form=fields(page);
  if (!await form.evaluate(el=>el.open)) await form.locator('summary').click();
  await form.getByRole('combobox',{name:'Operação',exact:true}).selectOption(kind);
  if (kind==='payment') await form.getByRole('combobox',{name:'Destino',exact:true}).selectOption('congregation');
  await form.getByRole('combobox',{name:'Método',exact:true}).selectOption('cash');
  await form.locator('[name=reported]').fill(effective);
  await form.locator('[name=receiver]').fill('Tesouraria fictícia');
  await form.getByLabel('Valor total (R$)',{exact:true}).fill(total);
  if (distributions) {
    const search=form.getByRole('searchbox',{name:'Buscar participante',exact:true});
    const foreign=form.getByRole('checkbox',{name:fixture+' Inscrito B1',exact:true});
    await search.clear();
    await form.getByRole('checkbox',{name:distributions[0][0],exact:true}).waitFor();
    await search.fill(fixture+' Inscrito B1');
    assert.equal(await foreign.count(),0,'A busca retornou inscrito de outra congregação');
    for (const [name,value] of distributions) {
      await search.fill(name);
      const checkbox=form.getByRole('checkbox',{name,exact:true});
      await checkbox.check();
      assert.ok(await checkbox.isChecked());
      await form.getByRole('textbox',{name:`Valor da parcela de ${name} (R$)`,exact:true}).fill(value);
    }
    await search.clear();
    assert.equal(await form.getByRole('checkbox',{checked:true}).count(),distributions.length);
    await form.getByText(/Falta distribuir R\$\s*0,00/).waitFor();
    await picture(page,'lider-celular-distribuicao');
  }
  await form.getByLabel('Observações',{exact:true}).fill(operationNote(step));
  await form.getByRole('button',{name:'Enviar para conferência',exact:true}).click();
  await reviews(page).getByText('Enviado para conferência do administrador.',{exact:true}).waitFor();
  const saved=await findOperation(step);
  assert.equal(saved?.status,'pending');
  return saved.id;
}
async function decide(step) {
  const current=await findOperation(step);
  assert.ok(current,'Operação fictícia ausente: '+step);
  if (current.status==='confirmed') {
    assert.equal(current.history.filter(entry=>entry.action==='confirmed').length,1);
    return 'Conferência anterior verificada sem novo crédito.';
  }
  assert.equal(current.status,'pending');
  await reload(admin,'Painel administrativo');
  const entry=card(admin,current.id);
  await entry.locator('[name=effective]').fill(effective);
  await entry.locator('[name=reason]').fill('Conferência fictícia automatizada');
  await entry.getByRole('button',{name:'Registrar decisão',exact:true}).click();
  await reviews(admin).getByText('Conferência registrada.',{exact:true}).waitFor();
}
async function selectLotEvent(page) {
  const section=page.getByRole('region',{name:'Lotes e preços',exact:true});
  await section.waitFor();
  const eventField=section.getByRole('combobox',{name:'Evento',exact:true});
  await eventField.waitFor();
  await eventField.locator('option').filter({hasText:fixture+' Evento fictício'}).waitFor({state:'attached'});
  if (await eventField.inputValue()!==config.ids.event) await eventField.selectOption(config.ids.event);
}
async function decisionForm() {
  const panel=admin.locator('details').filter({has:admin.locator('summary',{hasText:'Garantias e exceções individuais'})});
  if (!await panel.evaluate(el=>el.open)) await panel.locator('summary').click();
  const select=panel.getByRole('combobox',{name:'Participante',exact:true});
  const option=select.locator('option').filter({hasText:fixture+' participante'});
  await option.waitFor({state:'attached'});
  await select.selectOption(config.ids.reg);
  return panel;
}

const stages = [
  ['Login de administrador, participante e dois líderes de congregação',async()=>{
    admin=await login('admin','Painel administrativo');
    a=await login('lider-a','Minhas congregações');
    b=await login('lider-b','Minhas congregações');
    participant=await login('participante','Pagamentos da inscrição');
    await picture(admin,'administrador-desktop'); await picture(a,'lider-desktop'); await picture(participant,'participante-desktop');
  }],
  ['Isolamento das congregações',async()=>{
    await a.getByText(new RegExp(fixture+' Congregação A')).first().waitFor();
    await b.getByText(new RegExp(fixture+' Congregação B')).first().waitFor();
    assert.equal(await a.getByText(new RegExp(fixture+' Congregação B')).count(),0);
    assert.equal(await b.getByText(new RegExp(fixture+' Congregação A')).count(),0);
  }],
  ['Configuração de lote no painel administrativo',async()=>{
    const section=admin.getByRole('region',{name:'Lotes e preços'});
    await selectLotEvent(admin);
    const lots=await rpc(admin,'read_financial_lot_schedule',{p_event:config.ids.event});
    const first=lots.find(lot=>lot.name===fixture+' Primeiro lote');
    assert.ok(first,'Lote inicial da fixture ausente');
    const visible=section.locator(`[data-lot-id="${first.id}"]`);
    await visible.waitFor();
    await visible.getByRole('heading').filter({hasText:first.status}).waitFor();
    const next=lots.find(lot=>lot.name===fixture+' Próximo lote');
    if (next) {
      assert.equal(next.price_cents,28000);
      await section.locator(`[data-lot-id="${next.id}"]`).waitFor();
      return 'Lote de teste já criado em execução anterior; conferido sem recriar.';
    }
    const form=section.locator('form').filter({has:heading(admin,'Novo lote')});
    await form.getByLabel('Nome',{exact:true}).fill(fixture+' Próximo lote');
    await form.getByLabel('Início',{exact:true}).fill(brasilia(new Date(Date.now()+9*86400000)));
    await form.getByLabel('Encerramento',{exact:true}).fill(brasilia(new Date(Date.now()+15*86400000)));
    for (const [key,value] of [['price','280'],['official','100'],['minimum','100']]) {
      await form.locator('[name='+key+']').fill(value);
    }
    await form.getByRole('button',{name:'Salvar lote'}).click();
    await section.getByText('Lote salvo.',{exact:true}).waitFor();
    const saved=(await rpc(admin,'read_financial_lot_schedule',{p_event:config.ids.event}))
      .find(lot=>lot.name===fixture+' Próximo lote');
    assert.ok(saved && saved.status==='programado' && saved.price_cents===28000,'Novo lote fora do estado esperado');
    await section.locator(`[data-lot-id="${saved.id}"]`).waitFor();
  }],
  ['Pagamento parcial e upload real de comprovante',async()=>{
    const existing = await participant.evaluate(async registrationId=>{
      const {supabase}=await import('/src/supabase.ts');
      const {data,error}=await supabase.from('payment_submissions')
        .select('receipt_path,status').eq('registration_id',registrationId)
        .eq('method','pix').eq('amount_cents',6000).not('receipt_path','is',null);
      if (error) throw Error('Não foi possível verificar o Pix fictício pendente.');
      return data;
    },config.ids.reg);
    assert.ok(existing.length<=1,'Mais de um Pix pendente na fixture; execução interrompida para evitar duplicação.');
    if (existing.length) {
      ({receipt_path:receiptPath,status:pixStatus}=existing[0]);
      assert.ok(['draft','pending','confirmed','reversed'].includes(pixStatus),'Pix fictício em estado incompatível.');
      assert.match(receiptPath,/^[a-f0-9-]{36}\.png$/i);
      if (pixStatus==='draft') {
        await rpc(participant,'finish_payment',{p_id:receiptPath.slice(0,-4)});
        pixStatus='pending';
        await reload(participant,'Pagamentos da inscrição');
      }
      if (pixStatus==='pending') await amount(participant,'Aguardando conferência','60,00');
      return 'Upload anterior reaproveitado; o próximo cenário compara os bytes do arquivo.';

    }
    await participant.getByText('Aguardando entrada',{exact:true}).waitFor();
    await amount(participant,'Preço provisório','250,00');
    await participant.locator('textarea[name=note]').fill(fixture+' financeiro pix');
    await participant.getByLabel('Valor pago (R$)',{exact:true}).fill('60');
    await participant.locator('input[name=receipt]').setInputFiles({name:'comprovante-ficticio.png',mimeType:'image/png',buffer:png});
    const upload=participant.waitForResponse(r=>r.url().startsWith(backend+'/storage/v1/object/payment-receipts/') && r.request().method()==='POST');
    await participant.getByRole('button',{name:'Enviar para conferência',exact:true}).click();
    const response=await upload;
    assert.ok(response.ok(),'Upload do arquivo fictício recusado');
    receiptPath=new URL(response.url()).pathname.split('/').at(-1);
    assert.match(receiptPath,/^[a-f0-9-]{36}\.png$/i);
    await participant.getByText(/Pagamento informado/).waitFor();
    await amount(participant,'Aguardando conferência','60,00');
    pixStatus='pending';
  }],
  ['Comprovante autorizado e endereço direto negado ao outro líder',async()=>{
    await reload(a,'Minhas congregações');
    if (pixStatus!=='pending') {
      const history=a.locator('#financial-registration-history');
      await history.locator('summary').click();
      await history.getByRole('combobox',{name:'Grupo para consultar',exact:true}).selectOption(config.ids.groupA);
      await history.getByRole('combobox',{name:'Inscrição para consultar',exact:true}).selectOption(config.ids.reg);
    }
    const download=a.waitForEvent('download');
    await a.locator(`[data-payment-id="${receiptPath.slice(0,-4)}"]`).getByRole('button',{name:'Baixar comprovante',exact:true}).click();
    const received=await download;
    const path=await received.path();
    assert.deepEqual(await readFile(path),png,'Arquivo baixado diverge do enviado');
    const direct = async page=>page.evaluate(async ({backend,receiptPath,publishableKey})=>{
      const {supabase}=await import('/src/supabase.ts');
      const {data:{session}}=await supabase.auth.getSession();
      if (!session) return {status:0,bytes:0};
      const response=await fetch(backend+'/storage/v1/object/authenticated/payment-receipts/'+receiptPath,{
        headers:{Authorization:'Bearer '+session.access_token,apikey:publishableKey},
      });
      return {status:response.status,bytes:(await response.arrayBuffer()).byteLength};
    },{backend,receiptPath,publishableKey});
    assert.deepEqual(await direct(a),{status:200,bytes:png.byteLength});
    assert.ok([400,401,403,404].includes((await direct(b)).status),'Outro líder conseguiu acesso direto');
  }],
  ['Conferência de Pix pelo líder autorizado',async()=>{
    if (pixStatus!=='pending') return 'Pix já conferido; preservado estado '+pixStatus+'.';
    await a.locator(`[data-payment-id="${receiptPath.slice(0,-4)}"]`).getByRole('button',{name:'Confirmar recebimento',exact:true}).click();
    const form=a.locator('form').filter({has:a.getByRole('button',{name:'Confirmar pagamento',exact:true})});
    const destination=form.getByRole('combobox',{name:'Destino',exact:true});
    await destination.waitFor();
    assert.deepEqual(await destination.locator('option').evaluateAll(options=>options.map(option=>option.value)),
      ['','organization','congregation']);
    await form.getByLabel('Data efetiva comprovada em Brasília').fill(effective);
    await destination.selectOption('organization');
    await form.getByLabel('Como o pagamento foi conferido').fill('Comprovante fictício conferido');
    await form.getByRole('button',{name:'Confirmar pagamento',exact:true}).click();
    await a.getByText(/Pagamento confirmado\. O saldo foi atualizado/).waitFor();
    await reload(participant,'Pagamentos da inscrição');
    await amount(participant,'Saldo estimado','190,00');
    pixStatus='confirmed';
  }],
  ['Coletivo em dinheiro, com valores parciais em tela móvel',async()=>{
    await a.setViewportSize({width:390,height:844});
    const id=await completeOperation('coletivo');
    await picture(a,'lider-celular-coletivo');
    const operation=card(a,id);
    await operation.waitFor();
    assert.equal(await operation.getByRole('button',{name:'Registrar decisão'}).count(),0);
  }],
  ['Aprovação administrativa e garantia de preço',async()=>{
    const previous=await decide('coletivo');
    if (pixStatus==='reversed') return previous;
    await reload(participant,'Pagamentos da inscrição');
    await participant.getByText(/Lote garantido/).waitFor();
    await amount(participant,'Pago e confirmado','100,00');
    await amount(participant,'Falta pagar','150,00');
  }],
  ['Repasses parcial e total sem novo crédito',async()=>{
    await completeOperation('parcial');
    await decide('parcial');
    const custody=reviews(a).locator('#financial-custody');
    if (!await custody.evaluate(el=>el.open)) await custody.locator('summary').click();
    await reload(a,'Minhas congregações');
    await custody.locator('summary').click();
    if ((await findOperation('final'))?.status!=='confirmed') await custody.getByText(/A repassar R\$\s*40,00/).waitFor();
    await completeOperation('final');
    await decide('final');
    await reload(a,'Minhas congregações'); await custody.locator('summary').click();
    await custody.getByText(/A repassar R\$\s*0,00/).waitFor();
    await reload(participant,'Pagamentos da inscrição'); await amount(participant,'Pago e confirmado',pixStatus==='reversed'?'40,00':'100,00');
  }],
  ['Estorno e decisão administrativa auditada',async()=>{
    const history=a.locator('#financial-registration-history');
    if (pixStatus!=='reversed') {
      if (!await history.evaluate(el=>el.open)) await history.locator('summary').click();
      await history.getByRole('combobox',{name:'Grupo para consultar',exact:true}).selectOption(config.ids.groupA);
      await history.getByRole('combobox',{name:'Inscrição para consultar',exact:true}).selectOption(config.ids.reg);
      const pix=history.locator(`[data-payment-id="${receiptPath.slice(0,-4)}"]`);
      await pix.getByRole('button',{name:'Estornar lançamento'}).click();
      await pix.getByLabel('Justificativa do estorno').fill('Estorno fictício');
      await pix.getByRole('checkbox').check();
      await pix.getByRole('button',{name:'Confirmar estorno'}).click();
      await a.getByText(/Estorno registrado no histórico/).waitFor();
      await reload(participant,'Pagamentos da inscrição');
      await participant.getByText(/Garantia em revisão/).waitFor();
      await amount(participant,'Valor da inscrição','250,00');
      pixStatus='reversed';
    }
    await reload(admin,'Painel administrativo'); await admin.setViewportSize({width:390,height:844});
    await selectLotEvent(admin);
    const panel=await decisionForm();
    const record=(await rpc(admin,'read_guarantee_panel',{p_event:config.ids.event})).find(row=>row.registration_id===config.ids.reg);
    if (record?.status==='guaranteed' && record.history.some(entry=>entry.action==='kept')) {
      await panel.getByText('Preço mantido',{exact:true}).waitFor();
      return 'Estorno e manutenção já auditados; conferidos sem repetir.';
    }
    await panel.getByRole('combobox',{name:'Decisão',exact:true}).selectOption('keep');
    await panel.getByLabel('Justificativa').fill('Manutenção fictícia após conferência');
    await panel.getByRole('button',{name:'Registrar decisão',exact:true}).click();
    await panel.getByText('Decisão registrada no histórico.',{exact:true}).waitFor();
    await panel.getByText('Preço mantido',{exact:true}).waitFor();
  }],
  ['Estado final estável e sem duplicação',async()=>{
    for (const step of Object.keys(operationSpec)) {
      const operation=await findOperation(step);
      assert.equal(operation?.status,'confirmed');
      assert.equal(operation.history.filter(entry=>entry.action==='confirmed').length,1);
    }
    const payments=await participant.evaluate(async id=>{
      const {supabase}=await import('/src/supabase.ts');
      const {data,error}=await supabase.from('payment_submissions').select('method,amount_cents,status,note').eq('registration_id',id);
      if (error) throw Error('Não foi possível conferir o saldo final.');
      return data;
    },config.ids.reg);
    assert.deepEqual(payments.filter(row=>row.note!==fixture+' pix anexo posterior').map(row=>[row.method,row.amount_cents,row.status]).sort(),
      [['cash',4000,'confirmed'],['pix',6000,'reversed']]);
    const guarantee=(await rpc(admin,'read_guarantee_panel',{p_event:config.ids.event})).find(row=>row.registration_id===config.ids.reg);
    assert.equal(guarantee?.status,'guaranteed');
    assert.equal(guarantee.price_cents,25000);
    assert.equal(guarantee.history.filter(entry=>entry.action==='kept').length,1);
    const custody=(await rpc(a,'read_financial_custody')).find(row=>row.group_id===config.ids.groupA);
    assert.equal(Number(custody?.custody_cents),0);
    assert.equal(Number(custody?.remitted_cents),7000);
  }],
  ['Pix sem arquivo e anexo posterior no mesmo lançamento',async()=>{
    const note=fixture+' pix anexo posterior';
    const readPix=()=>participant.evaluate(async ({registrationId,note})=>{
      const {supabase}=await import('/src/supabase.ts');
      const {data,error}=await supabase.from('payment_submissions').select('id,status,receipt_path,amount_cents')
        .eq('registration_id',registrationId).eq('method','pix').eq('note',note);
      if (error) throw Error('Não foi possível verificar o Pix desta etapa.');
      return data;
    },{registrationId:config.ids.reg,note});
    await participant.setViewportSize({width:390,height:844});
    let rows=await readPix();
    assert.ok(rows.length<=1,'Pix de anexo posterior duplicado');
    if (!rows.length) {
      const form=participant.locator('form').filter({has:participant.getByRole('button',{name:'Enviar para conferência',exact:true})});
      await form.getByLabel('Valor pago (R$)',{exact:true}).fill('5');
      await form.getByLabel('Observação',{exact:true}).fill(note);
      await form.getByRole('button',{name:'Enviar para conferência',exact:true}).click();
      await participant.getByText(/Pix registrado. Anexe o comprovante/).waitFor();
      rows=await readPix();
      assert.equal(rows.length,1);
    }
    const saved=rows[0];
    assert.equal(saved.amount_cents,500);
    const payment=participant.locator(`[data-payment-id="${saved.id}"]`);
    if (saved.status==='awaiting_receipt') {
      await payment.getByText(/Aguardando comprovante/).waitFor();
      await reload(a,'Minhas congregações');
      assert.equal(await a.locator(`[data-payment-id="${saved.id}"]`).count(),0,'Pix sem anexo apareceu na fila');
      await picture(participant,'participante-pix-sem-comprovante');
      await payment.getByLabel('Comprovante deste Pix').setInputFiles({name:'pix-teste.png',mimeType:'image/png',buffer:png});
      await payment.getByRole('button',{name:'Anexar comprovante',exact:true}).click();
      await participant.getByText(/Comprovante anexado. O mesmo lançamento/).waitFor();
    }
    const attached=await readPix();
    assert.equal(attached.length,1);
    assert.equal(attached[0].id,saved.id);
    assert.ok(['pending','rejected'].includes(attached[0].status),'O anexo precisa ficar disponível sem confirmar o pagamento');
    assert.match(attached[0].receipt_path,/^[a-f0-9-]{36}\.png$/i);
    await amount(participant,'Falta pagar','210,00');
    if (attached[0].status==='pending') {
      await reload(a,'Minhas congregações');
      await a.locator(`[data-payment-id="${saved.id}"]`).getByRole('button',{name:'Confirmar recebimento',exact:true}).waitFor();
    }
    deferredReceiptId=saved.id;
  }],
  ['Reprovação de Pix no celular preserva o saldo e registra o motivo',async()=>{
    const id=deferredReceiptId;
    assert.ok(id,'Pix fictício da etapa anterior ausente');
    const reason='Comprovante fictício divergente';
    const payment=participant.locator(`[data-payment-id="${id}"]`);
    await participant.setViewportSize({width:390,height:844});
    await reload(participant,'Pagamentos da inscrição');
    await amount(participant,'Falta pagar','210,00');
    await reload(b,'Minhas congregações');
    await b.getByRole('button',{name:'Atualizar fila',exact:true}).and(b.locator(':enabled')).waitFor();
    assert.equal(await b.locator(`[data-payment-id="${id}"]`).count(),0,'Pix de outra congregação apareceu na fila');
    if (!(await payment.getByText(/Rejeitado/).count())) {
      await a.setViewportSize({width:390,height:844});
      await reload(a,'Minhas congregações');
      const card=a.locator(`[data-payment-id="${id}"]`);
      await card.getByRole('button',{name:'Rejeitar',exact:true}).click();
      const decision=card.getByRole('button',{name:'Confirmar rejeição',exact:true});
      const justification=card.getByRole('textbox',{name:'Motivo da rejeição',exact:true});
      await decision.click();
      assert.equal(await justification.evaluate(input=>input.validity.valueMissing),true);
      await card.getByRole('button',{name:'Cancelar',exact:true}).click();
      assert.equal(await decision.count(),0);
      await card.getByRole('button',{name:'Rejeitar',exact:true}).click();
      await justification.fill(reason);
      await picture(a,'lider-celular-confirmar-reprovacao');
      await decision.click();
      await a.getByText('Pagamento rejeitado. O saldo não mudou.',{exact:true}).waitFor();
      await reload(participant,'Pagamentos da inscrição');
    }
    await payment.getByText(/Rejeitado/).waitFor();
    await payment.getByText('Motivo da rejeição: '+reason,{exact:true}).waitFor();
    await amount(participant,'Falta pagar','210,00');
    await picture(participant,'participante-celular-pix-rejeitado');
  }],
  ['Primeiro acesso, recuperação e link inválido sem enviar e-mail',async()=>{
    const publicContext=await browser.newContext();
    let signupCalls=0;
    try {
      await publicContext.route('**/*',route=>{
        const url=new URL(route.request().url());
        if (url.origin===backend && url.pathname==='/auth/v1/signup' && route.request().method()==='POST') {
          signupCalls++;
          const body=route.request().postDataJSON();
          assert.equal(body.email,'primeiro-acesso@example.invalid');
          assert.equal(body.data.leader_access_application.full_name,'Liderança fictícia');
          assert.ok(body.data.leader_access_application.church_id);
          assert.equal(url.searchParams.get('redirect_to'),app+'/app/');
          return route.fulfill({json:{id:'00000000-0000-4000-8000-000000000001',email:body.email}});
        }
        if (![app,backend].includes(url.origin) || (url.origin===backend && route.request().method()!=='GET' &&
            url.pathname.startsWith('/auth/v1/'))) return route.abort();
        return route.continue();
      });
      const page=await publicContext.newPage();
      page.setDefaultTimeout(12000);
      for (const width of [360,390,430]) {
        await page.setViewportSize({width,height:844});
        await page.goto(app+'/app/?evento=alta-frequencia-2027&solicitar-acesso=1');
        await heading(page,'Solicitar acesso de líder').waitFor();
        await page.getByRole('button',{name:'Enviar solicitação',exact:true}).waitFor();
        await page.getByRole('link',{name:'Voltar ao login',exact:true}).waitFor();
        await page.getByRole('link',{name:'Painel do líder',exact:true}).waitFor();
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));
        await picture(page,'primeiro-acesso-'+width);
      }
      const submitSignup=page.getByRole('button',{name:'Enviar solicitação',exact:true});
      await submitSignup.click();
      assert.equal(signupCalls,0);
      await page.getByLabel('Nome completo',{exact:true}).fill('Liderança fictícia');
      await page.getByLabel('E-mail',{exact:true}).fill('primeiro-acesso@example.invalid');
      await page.getByLabel('WhatsApp com DDD').fill('48900000000');
      const church=page.getByRole('combobox',{name:'Congregação'});
      await church.locator('option').nth(1).waitFor({state:'attached'});
      await church.selectOption({index:1});
      await page.getByLabel('Senha',{exact:true}).fill('SenhaFicticia-12345');
      await page.getByLabel('Confirmar senha',{exact:true}).fill('SenhaDiferente-12345');
      await submitSignup.click();
      await page.getByText('Use pelo menos 12 caracteres e confirme a mesma senha.',{exact:true}).waitFor();
      assert.equal(signupCalls,0);
      await page.getByLabel('Confirmar senha',{exact:true}).fill('SenhaFicticia-12345');
      await submitSignup.click();
      await page.getByRole('status').filter({hasText:'Confira seu e-mail.'}).waitFor();
      assert.equal(signupCalls,1);
      await page.getByRole('link',{name:'Voltar ao login',exact:true}).click();
      await page.getByRole('button',{name:'Esqueci minha senha',exact:true}).click();
      await heading(page,'Recuperar senha').waitFor();
      await picture(page,'recuperar-senha-430');
      await page.goto(app+'/app/?error_code=otp_expired');
      await page.getByRole('alert').filter({hasText:/expirou|utilizado/}).waitFor();
    } finally { await publicContext.close(); }
  }],
  ['Painel do líder do retiro com totais e navegação',async()=>{
    const page=await a.context().newPage();
    try {
      // Mapeia o portal visual ao evento fictício. Financeiro e RLS continuam no Supabase.
      await page.route(backend+'/rest/v1/rpc/read_event_portal',route=>route.fulfill({
        json:{event_id:config.ids.event,event_status:'open',participant_form:false},
      }));
      const totals=await rpc(a,'read_financial_report',{
        p_organization_id:null,p_event_id:config.ids.event,p_group_id:config.ids.groupA,p_state:null,p_offset:0,p_limit:1,
      });
      await page.goto(app+'/app/?evento=alta-frequencia-2027');
      const nav=page.getByRole('navigation',{name:'Navegação do painel'});
      await heading(page,'Visão geral').waitFor();
      const currency=new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
      const money=cents=>currency.format(cents/100);
      const metric=label=>page.getByRole('term').filter({hasText:new RegExp('^'+label+'$')}).locator('..').getByRole('definition');
      assert.equal(await metric('Confirmado').innerText(),money(totals.confirmed_cents));
      assert.equal(await metric('Em aberto').innerText(),money(totals.balance_cents));
      assert.equal(await page.getByRole('link',{name:'Painel administrativo',exact:true}).count(),0);
      await picture(page,'painel-lider-desktop');
      for (const width of [360,390,430,768]) {
        await page.setViewportSize({width,height:844});
        for (const tab of ['Visão geral','Meu grupo','Pagamentos','Pendências','Relatórios','Evento']) {
          await nav.getByRole('button',{name:tab,exact:true}).click();
          await heading(page,tab).waitFor();
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),tab+' em '+width+' px');
        }
        await nav.getByRole('button',{name:'Visão geral',exact:true}).click();
        await picture(page,'painel-lider-'+width);
      }
      await nav.getByRole('button',{name:'Meu grupo',exact:true}).click();
      await page.getByRole('searchbox',{name:'Nome do participante'}).fill('Registro inexistente no piloto');
      await page.getByRole('button',{name:'Buscar',exact:true}).click();
      await page.getByText('Nenhuma inscrição encontrada com esses filtros.',{exact:true}).waitFor();
      await nav.getByRole('button',{name:'Relatórios',exact:true}).click();
      await page.getByRole('button',{name:'Baixar CSV de pagamentos confirmados',exact:true}).waitFor();
    } finally { await page.close(); }
  }],
  ['Painéis em celular sem rolagem horizontal da página',async()=>{
    for (const [page,role,name] of [[admin,'administrador','Painel administrativo'],[a,'lider-a','Minhas congregações'],
      [b,'lider-b','Minhas congregações'],[participant,'participante','Pagamentos da inscrição']]) {
      await heading(page,name).waitFor();
      for (const width of [360,390,430]) {
        await page.setViewportSize({width,height:844});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1),
          role+' apresenta rolagem horizontal em '+width+' px');
        if (role==='administrador' || role==='lider-a') {
          const shortcuts=page.getByRole('navigation',{name:'Atalhos do painel',exact:true});
          await shortcuts.getByRole('link',{name:'Conferência e repasses',exact:true}).click();
          assert.equal(new URL(page.url()).hash,'#dashboard-financial-operations');
          await reviews(page).waitFor();
          if (role==='administrador') {
            await shortcuts.getByRole('link',{name:'Lotes e garantias',exact:true}).click();
            assert.equal(new URL(page.url()).hash,'#dashboard-lots');
          }
        }
        await picture(page,role+'-celular-'+width);
      }
    }
  }],
];

try {
  let failed=false;
  for (const [name,run] of stages) {
    if (failed) {results.push({teste:name,status:'não executado — depende da etapa anterior'});continue;}
    try {
      const detalhe=await run();
      results.push({teste:name,status:'passou',detalhe});
      console.log('PASSOU '+name);
    } catch (error) {
      // Capture only safe selector state, never browser storage, requests, HTML or entered values.
      const diagnostico = await Promise.all(Object.entries({admin, liderA:a, liderB:b, participante:participant})
        .filter(([,page])=>page && !page.isClosed()).map(async ([perfil,page])=>{
          try {
            return {perfil,tela:new URL(page.url()).pathname,
              seletorEvento:await page.getByRole('region',{name:'Lotes e preços',exact:true}).getByRole('combobox',{name:'Evento',exact:true}).count(),
              cartoesLote:await page.locator('[data-lot-id]').count(),
              formulariosPix:await page.locator('form').filter({has:page.getByRole('button',{name:'Confirmar pagamento',exact:true})}).count(),
              participantesColetivo:await page.getByRole('group',{name:'Distribuição por inscrito',exact:true}).getByRole('checkbox').count(),
              camposDestino:await page.getByRole('combobox',{name:'Destino',exact:true}).count()};
          } catch { return {perfil,indisponivel:true}; }
        }));
      results.push({teste:name,status:'falhou',erro:safeError(error),diagnostico});
      console.error('FALHOU '+name+' — '+safeError(error));
      failed=true;
      process.exitCode=1;
    }
  }
} finally {
  await browser.close();
  screens.push(...screenshots.values());
  await writeFile(join(output,'relatorio.json'),JSON.stringify({fixture,backend,results,screens},null,2));
  console.log('Relatório e capturas em '+output);
}
