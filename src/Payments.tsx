import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { currency, parsePrice } from './money';
import { EventPix, paymentSettingsFields, type EventPaymentSettings } from './EventPix';

const bucket = 'payment-receipts';
const methods = {pix:'Pix',cash:'Dinheiro',transfer:'Transferência',other:'Outro'};
const statuses = {pending:'Aguardando conferência',confirmed:'Confirmado',rejected:'Rejeitado',reversed:'Estornado'};
const receiptTypes = {
  'image/png': {extension:'png', signature:[137,80,78,71,13,10,26,10]},
  'image/jpeg': {extension:'jpg', signature:[255,216,255]},
  'application/pdf': {extension:'pdf', signature:[37,80,68,70,45]},
};
const money = (cents: number) => currency.format(cents / 100);
const localDate = (date:string) => date.split('-').reverse().join('/');
const today = () => new Intl.DateTimeFormat('en-CA',{
  timeZone:'America/Sao_Paulo',year:'numeric',month:'2-digit',day:'2-digit',
}).format(new Date());

type Payment = {
  id: string; registration_id: string; amount_cents: number; paid_on: string;
  method: keyof typeof methods; note: string | null; status: keyof typeof statuses;
  receipt_path: string | null; rejection_reason: string | null;
  origin: 'participant' | 'manual'; reversed_at: string | null; reversal_reason: string | null;
};
type Balance = {
  registration_id: string; price_cents: number; confirmed_cents: number;
  pending_cents: number; balance_cents: number; excess_cents: number;
};
type ReviewRegistration = { profile: {display_name:string} | null;
  group: {name:string; event:{name:string} | null} | null;
};
type Attempt = {
  id:string; amount:number; date:string; method:string; note:string;
  file:File | null; extension:string | null;
};
const paymentFields = 'id,registration_id,amount_cents,paid_on,method,note,status,receipt_path,rejection_reason,origin,reversed_at,reversal_reason';

async function downloadReceipt(api:SupabaseClient,path:string) {
  const {data,error} = await api.storage.from(bucket).download(path);
  if (error || !data) throw Error();
  const url = URL.createObjectURL(data);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'comprovante.' + path.split('.').at(-1);
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function ReceiptButton({api,path,onError}:{api:SupabaseClient;path:string;onError:()=>void}) {
  const [busy,setBusy] = useState(false);
  return <button type="button" className="secondary" disabled={busy} onClick={async ()=>{
    setBusy(true);
    try { await downloadReceipt(api,path); }
    catch { onError(); }
    finally { setBusy(false); }
  }}>{busy ? 'Baixando…' : 'Baixar comprovante'}</button>;
}

const historyDate = new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo',dateStyle:'short',timeStyle:'short'});

function PaymentHistoryDetails({payment}:{payment:Payment}) {
  return <>
    <strong>{money(payment.amount_cents)} · {statuses[payment.status]}</strong>
    <p>{methods[payment.method]} · {localDate(payment.paid_on)}
      {payment.origin==='manual' ? ' · Lançado pelo líder' : ''}</p>
    {payment.rejection_reason && <p>Motivo da rejeição: {payment.rejection_reason}</p>}
    {payment.reversed_at && <p>Estornado em {historyDate.format(new Date(payment.reversed_at))} · {payment.reversal_reason}</p>}
  </>;
}

function BalanceSummary({balance}:{balance:Balance}) {
  const percent = balance.price_cents > 0
    ? Math.min(100, Math.floor(100 * balance.confirmed_cents / balance.price_cents))
    : null;
  return <>
    {percent !== null && <label className="payment-progress">
      <span>Pagamento confirmado <strong>{percent}%</strong></span>
      <progress value={Math.min(balance.confirmed_cents, balance.price_cents)} max={balance.price_cents} />
    </label>}
    <dl className="balance-summary">
      <div><dt>Valor da inscrição</dt><dd>{money(balance.price_cents)}</dd></div>
      <div><dt>Pago e confirmado</dt><dd>{money(balance.confirmed_cents)}</dd></div>
      <div><dt>Aguardando conferência</dt><dd>{money(balance.pending_cents)}</dd></div>
      <div><dt>Falta pagar</dt><dd>{money(balance.balance_cents)}</dd></div>
    </dl>
    {balance.excess_cents > 0 && <p>Valor excedente para conferência: {money(balance.excess_cents)}.</p>}
  </>;
}

export function ParticipantPayments({api,registrationId,eventId}:{api:SupabaseClient;registrationId:string;eventId?:string}) {
  const [settings,setSettings] = useState<EventPaymentSettings | null>(null);
  const [balance,setBalance] = useState<Balance | null>(null);
  const [payments,setPayments] = useState<Payment[]>([]);
  const [version,setVersion] = useState(0);
  const [attempt,setAttempt] = useState<Attempt | null>(null);
  const [busy,setBusy] = useState(false);
  const [status,setStatus] = useState('');
  const [loadError,setLoadError] = useState(false);
  const [formVersion,setFormVersion] = useState(0);

  useEffect(()=>{
    let current = true;
    async function load() {
      setLoadError(false);
      try {
        const [summary,history,paymentSettings] = await Promise.all([
          api.from('registration_balances').select('*').eq('registration_id',registrationId).single<Balance>(),
          api.from('payment_submissions').select(paymentFields).eq('registration_id',registrationId)
            .neq('status','draft').order('created_at',{ascending:false}).returns<Payment[]>(),
          eventId ? api.from('event_payment_settings').select(paymentSettingsFields).eq('event_id',eventId)
            .maybeSingle<EventPaymentSettings>() : {data:null,error:null},
        ]);
        if (summary.error || history.error || paymentSettings.error) throw Error();
        if (current) {setBalance(summary.data);setPayments(history.data);setSettings(paymentSettings.data);}
      } catch {
        if (current) setLoadError(true);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,registrationId,eventId,version]);

  async function send(item:Attempt) {
    setStatus('');
    try {
      const prepared = await api.rpc('prepare_payment',{
        p_id:item.id,p_registration_id:registrationId,p_amount_cents:item.amount,p_paid_on:item.date,
        p_method:item.method,p_note:item.note,p_receipt_extension:item.extension,
      });
      if (prepared.error) throw Error();
      if (prepared.data === 'draft' && item.file) {
        const path = item.id + '.' + item.extension;
        const uploaded = await api.storage.from(bucket).upload(path,item.file,{contentType:item.file.type,upsert:false});
        if (uploaded.error) {
          // An interrupted response can leave the first upload in Storage.
          const existing = await api.storage.from(bucket).exists(path);
          if (!existing.data || existing.error) throw Error();
        }
        const {error} = await api.rpc('finish_payment',{p_id:item.id});
        if (error) throw Error();
      }
      setAttempt(null);
      setFormVersion(value=>value+1);
      setVersion(value=>value+1);
      setStatus('Pagamento informado. O saldo será atualizado após a conferência do líder.');
    } catch {
      setStatus('O envio não foi concluído. Tente novamente para continuar o mesmo envio.');
    } finally {
      setBusy(false);
    }
  }

  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || attempt) return;
    const fields = new FormData(event.currentTarget);
    const amount = parsePrice(String(fields.get('amount') ?? ''));
    if (amount === null || amount <= 0) {setStatus('Informe um valor maior que zero, em reais.');return;}
    const selected = fields.get('receipt');
    const file = selected instanceof File && selected.name ? selected : null;
    const type = file && receiptTypes[file.type as keyof typeof receiptTypes];
    setBusy(true);
    if (file) {
      try {
        if (!type || file.size > 5*1024*1024) throw Error();
        const prefix = new Uint8Array(await file.slice(0,type.signature.length).arrayBuffer());
        if (!type.signature.every((byte,index)=>prefix[index]===byte)) throw Error();
      } catch {
        setStatus('Selecione um JPG, PNG ou PDF válido de até 5 MB.');
        setBusy(false);
        return;
      }
    }
    const item = {id:crypto.randomUUID(),amount,date:String(fields.get('date')),method:String(fields.get('method')),
      note:String(fields.get('note') ?? ''),file,extension:type ? type.extension : null};
    setAttempt(item);
    await send(item);
  }

  return <>
    {balance && <EventPix key={eventId} settings={settings} />}
    <div className="payment-card">
    <h3>Pagamentos da inscrição</h3>
    {loadError && <p role="alert">Não foi possível atualizar o financeiro.</p>}
    <button type="button" className="secondary" disabled={busy} onClick={()=>setVersion(v=>v+1)}>Atualizar saldo</button>
    {balance && <BalanceSummary balance={balance} />}
    {!balance && !loadError && <p role="status">Carregando saldo…</p>}
    <form key={formVersion} onSubmit={submit}>
      <fieldset disabled={busy || Boolean(attempt)}>
        <legend>Informar pagamento parcial</legend>
        <label>Valor pago (R$)<input name="amount" inputMode="decimal" required /></label>
        <label>Data do pagamento<input name="date" type="date" defaultValue={today()} max={today()} required /></label>
        <label>Meio de pagamento<select name="method">{Object.entries(methods).map(([value,label])=>
          <option key={value} value={value}>{label}</option>)}</select></label>
        <label>Observação<textarea name="note" maxLength={500} /></label>
        {settings?.accepts_receipts !== false && <label>Comprovante opcional (JPG, PNG ou PDF de até 5 MB)
          <input name="receipt" type="file" accept="image/jpeg,image/png,application/pdf" />
        </label>}
        <button disabled={!balance}>Enviar para conferência</button>
      </fieldset>
    </form>
    {attempt && !busy && <div className="payment-actions">
      <button onClick={()=>{setBusy(true);void send(attempt);}}>Tentar envio novamente</button>
      <button className="secondary" onClick={()=>{setAttempt(null);setStatus('Envio encerrado nesta tela. Atualize o saldo para conferir se foi recebido.');setVersion(v=>v+1);}}>Encerrar tentativa</button>
    </div>}
    <p role="status">{busy ? 'Enviando…' : status}</p>
    {payments.length > 0 && <ul className="payment-list">{payments.map(payment=><li key={payment.id}>
      <PaymentHistoryDetails payment={payment} />
      {payment.receipt_path && <ReceiptButton api={api} path={payment.receipt_path}
        onError={()=>setStatus('Não foi possível baixar o comprovante.')} />}
    </li>)}</ul>}
    </div>
  </>;
}

export function PaymentReview({api,groupIds,onReviewed}:{api:SupabaseClient;groupIds:string[];onReviewed:()=>void}) {
  const [entries,setEntries] = useState<(Payment & {registration: ReviewRegistration})[]>([]);
  const [version,setVersion] = useState(0);
  const [status,setStatus] = useState('');
  const [loadError,setLoadError] = useState(false);
  const [loading,setLoading] = useState(true);
  const [selection,setSelection] = useState<{id:string;decision:'confirmed'|'rejected'} | null>(null);
  const [busy,setBusy] = useState(false);
  const groups = groupIds.join(',');

  useEffect(()=>{
    let current = true;
    async function load() {
      setLoading(true);
      setLoadError(false);
      try {
        const {data,error} = await api.from('payment_submissions').select(
          paymentFields + ',registration:registrations!inner(profile:profiles!registrations_participant_id_fkey(display_name),group:event_groups(name,event:events(name)))',
        ).in('registration.group_id',groups.split(',')).eq('status','pending')
          .order('created_at').returns<(Payment & {registration:ReviewRegistration})[]>();
        if (error) throw Error();
        if (current) setEntries(data);
      } catch {
        if (current) {setEntries([]);setLoadError(true);}
      } finally {
        if (current) setLoading(false);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,groups,version]);

  async function review(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !selection) return;
    const reason = String(new FormData(event.currentTarget).get('reason') ?? '').trim();
    if (selection.decision === 'rejected' && !reason) {setStatus('Preencha o motivo da rejeição.');return;}
    setBusy(true);
    try {
      const {error} = await api.rpc('review_payment',{p_id:selection.id,p_decision:selection.decision,p_reason:reason});
      if (error) throw Error();
      setStatus(selection.decision === 'confirmed' ? 'Pagamento confirmado. O saldo foi atualizado.' : 'Pagamento rejeitado. O saldo não mudou.');
      setSelection(null);
      setVersion(v=>v+1);
      onReviewed();
    } catch {
      setStatus('Não foi possível concluir a conferência. Atualize a fila e tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="catalog">
    <h2>Conferência de pagamentos</h2>
    <button className="secondary" disabled={busy || loading} onClick={()=>setVersion(v=>v+1)}>Atualizar fila</button>
    <p role="status">{loading ? 'Carregando pagamentos…' : status}</p>
    {loadError && <p role="alert">Não foi possível carregar a fila.</p>}
    {!loading && !loadError && !entries.length && <p>Nenhum pagamento aguardando conferência.</p>}
    {entries.map(payment=><div className="payment-card" key={payment.id}>
      <h3>{payment.registration.profile?.display_name ?? 'Participante'} · {money(payment.amount_cents)}</h3>
      <p>{payment.registration.group?.event?.name} · {payment.registration.group?.name}</p>
      <p>{methods[payment.method]} · {localDate(payment.paid_on)}</p>
      {payment.note && <p>Observação: {payment.note}</p>}
      <div className="payment-actions">
        {payment.receipt_path && <ReceiptButton api={api} path={payment.receipt_path}
          onError={()=>setStatus('Não foi possível baixar o comprovante.')} />}
        <button type="button" disabled={busy || loading} onClick={()=>setSelection({id:payment.id,decision:'confirmed'})}>Confirmar recebimento</button>
        <button type="button" className="secondary" disabled={busy || loading}
          onClick={()=>setSelection({id:payment.id,decision:'rejected'})}>Rejeitar</button>
      </div>
      {selection?.id === payment.id && <form key={selection.decision} onSubmit={review}>
        {selection.decision === 'rejected'
          ? <label>Motivo da rejeição<textarea name="reason" maxLength={500} required /></label>
          : <p>Confira o recebimento de {money(payment.amount_cents)} antes de confirmar.</p>}
        <div className="payment-actions">
          <button disabled={busy || loading}>{selection.decision === 'confirmed' ? 'Confirmar pagamento' : 'Confirmar rejeição'}</button>
          <button type="button" className="secondary" disabled={busy} onClick={()=>setSelection(null)}>Cancelar</button>
        </div>
      </form>}
    </div>)}
  </div>;
}

type PayableRegistration = {
  id:string;
  profile:{display_name:string} | null;
};

export function ManagedPayments({api,userId,groups,refreshKey,onChanged}:{
  api:SupabaseClient;userId:string;groups:{id:string;label:string}[];refreshKey:number;onChanged:()=>void;
}) {
  const [group,setGroup] = useState('');
  const [registration,setRegistration] = useState('');
  const [registrations,setRegistrations] = useState<PayableRegistration[]>([]);
  const [history,setHistory] = useState<Payment[]>([]);
  const [reverseId,setReverseId] = useState<string | null>(null);
  const [status,setStatus] = useState('');
  const [busy,setBusy] = useState(false);
  const [balance,setBalance] = useState<Balance | null>(null);
  const [loading,setLoading] = useState(false);
  const [loadError,setLoadError] = useState('');
  const [retryLoad,setRetryLoad] = useState(0);
  const [historyPage,setHistoryPage] = useState(0);
  const [hasNext,setHasNext] = useState(false);
  const attempt = useRef<{id:string;fingerprint:string} | null>(null);
  const historyPageSize=20;

  useEffect(()=>{
    if (!group) return;
    let current=true;
    async function load() {
      try {
        const rows:PayableRegistration[]=[];
        for (let offset=0;;offset+=200) {
          const {data,error}=await api.from('registrations').select('id,profile:profiles!registrations_participant_id_fkey(display_name)')
            .eq('group_id',group).neq('participant_id',userId).order('id').range(offset,offset+199).returns<PayableRegistration[]>();
          if (error) throw error;
          if (!current) return;
          rows.push(...data);
          if (data.length<200) break;
        }
        setRegistrations(rows.sort((a,b)=>(a.profile?.display_name ?? '').localeCompare(b.profile?.display_name ?? '','pt-BR')));
      } catch {
        if (current) setLoadError('Não foi possível carregar as inscrições do grupo.');
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,userId,group,retryLoad]);

  useEffect(()=>{
    if (!registration) return;
    let current=true;
    async function load() {
      setLoading(true);
      try {
        const offset=historyPage*historyPageSize;
        const [summary,records]=await Promise.all([
          api.from('registration_balances').select('*').eq('registration_id',registration).single<Balance>(),
          api.from('payment_submissions').select(paymentFields).eq('registration_id',registration).neq('status','draft')
            .order('created_at',{ascending:false}).order('id').range(offset,offset+historyPageSize).returns<Payment[]>(),
        ]);
        if (summary.error || records.error) throw Error();
        if (!current) return;
        setBalance(summary.data);
        setHistory(records.data.slice(0,historyPageSize));
        setHasNext(records.data.length>historyPageSize);
      } catch {
        if (current) {setBalance(null);setHistory([]);setLoadError('Não foi possível carregar o histórico.');}
      } finally {
        if (current) setLoading(false);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,registration,refreshKey,retryLoad,historyPage]);

  function chooseRegistration(id:string) {
    setRegistration(id);
    setHistory([]);
    setBalance(null);
    setReverseId(null);
    setHistoryPage(0);
    setHasNext(false);
    setStatus('');
    attempt.current=null;
  }

  async function record(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !registration) return;
    const form=event.currentTarget;
    const fields=new FormData(form);
    const amount=parsePrice(String(fields.get('amount') ?? ''));
    if (amount===null || amount<=0) {setStatus('Informe um valor maior que zero.');return;}
    const args={
      p_registration_id:registration,p_amount_cents:amount,p_paid_on:String(fields.get('date')),
      p_method:String(fields.get('method')),p_note:String(fields.get('note') ?? '').trim(),
      p_acknowledged:fields.has('acknowledged'),
    };
    const fingerprint=JSON.stringify(args);
    if (attempt.current?.fingerprint!==fingerprint) attempt.current={id:crypto.randomUUID(),fingerprint};
    setBusy(true);
    setStatus('');
    try {
      const {error}=await api.rpc('record_manual_payment',{p_id:attempt.current.id,...args});
      if (error) throw error;
      attempt.current=null;
      form.reset();
      setHistoryPage(0);
      onChanged();
      setStatus('Recebimento registrado e confirmado.');
    } catch {
      setStatus('Não foi possível confirmar o registro. Tente novamente com os mesmos dados para evitar duplicidade.');
    } finally {
      setBusy(false);
    }
  }

  async function reverse(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !reverseId) return;
    const fields=new FormData(event.currentTarget);
    const reason=String(fields.get('reason') ?? '').trim();
    if (!reason) {setStatus('Informe a justificativa do estorno.');return;}
    setBusy(true);
    setStatus('');
    try {
      const {error}=await api.rpc('reverse_payment',{
        p_id:reverseId,p_reason:reason,p_acknowledged:fields.has('acknowledged'),
      });
      if (error) throw error;
      onChanged();
      setReverseId(null);
      setStatus('Estorno registrado no histórico. O saldo foi recalculado.');
    } catch {
      setStatus('Não foi possível registrar o estorno. Atualize o histórico e confira seu acesso.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="catalog">
    <h2>Lançamentos e estornos</h2>
    <label>Grupo para consultar<select value={group} disabled={busy} onChange={event=>{
      setGroup(event.target.value);setRegistrations([]);setLoadError('');chooseRegistration('');
    }}>
      <option value="">Selecione um grupo</option>
      {groups.map(item=><option value={item.id} key={item.id}>{item.label}</option>)}
    </select></label>
    {group && <label>Inscrição para consultar<select value={registration} disabled={busy} onChange={event=>{
      setLoadError('');chooseRegistration(event.target.value);
    }}>
      <option value="">Selecione uma inscrição</option>
      {registrations.map(item=><option value={item.id} key={item.id}>{item.profile?.display_name ?? 'Participante'}</option>)}
    </select></label>}
    {loadError && <p role="alert">{loadError} <button type="button" onClick={()=>{setLoadError('');setRetryLoad(v=>v+1);}}>Tentar novamente</button></p>}
    {registration && <div className="payment-card">
      {balance && <BalanceSummary balance={balance} />}
      <form key={registration} onSubmit={record}>
        <fieldset disabled={busy || !balance}>
          <legend>Registrar recebimento manual</legend>
          <label>Valor recebido (R$)<input name="amount" inputMode="decimal" required /></label>
          <label>Data do recebimento<input name="date" type="date" defaultValue={today()} max={today()} required /></label>
          <label>Meio de pagamento<select name="method">{Object.entries(methods).map(([value,label])=>
            <option key={value} value={value}>{label}</option>)}</select></label>
          <label>Observação<textarea name="note" maxLength={500} /></label>
          <label className="check-option"><input type="checkbox" name="acknowledged" required /> Conferi o recebimento desse valor.</label>
          <button>Registrar e confirmar</button>
        </fieldset>
      </form>
      <h3>Histórico da inscrição</h3>
      {loading && <p role="status">Carregando histórico…</p>}
      {!loading && !loadError && !history.length && <p>Nenhum pagamento registrado.</p>}
      {history.length > 0 && <ul className="payment-list">{history.map(payment=><li key={payment.id}>
        <PaymentHistoryDetails payment={payment} />
        {payment.note && <p>Observação: {payment.note}</p>}
        <div className="payment-actions">
          {payment.receipt_path && <ReceiptButton api={api} path={payment.receipt_path}
            onError={()=>setStatus('Não foi possível baixar o comprovante.')} />}
          {payment.status==='confirmed' && reverseId!==payment.id && <button type="button" className="secondary" disabled={busy || loading}
            onClick={()=>{setReverseId(payment.id);setStatus('');}}>Estornar lançamento</button>}
        </div>
        {reverseId===payment.id && <form onSubmit={reverse}>
          <p>O valor será retirado do total confirmado da inscrição.</p>
          <label>Justificativa do estorno<textarea name="reason" maxLength={500} required /></label>
          <label className="check-option"><input type="checkbox" name="acknowledged" required /> Confirmo a correção no histórico financeiro.</label>
          <div className="payment-actions">
            <button disabled={busy || loading}>Confirmar estorno</button>
            <button type="button" className="secondary" disabled={busy} onClick={()=>setReverseId(null)}>Cancelar</button>
          </div>
        </form>}
      </li>)}</ul>}
      {(historyPage>0 || hasNext) && <div className="payment-actions">
        <button className="secondary" disabled={busy || loading || historyPage===0} onClick={()=>setHistoryPage(v=>v-1)}>Anteriores</button>
        <button className="secondary" disabled={busy || loading || !hasNext} onClick={()=>setHistoryPage(v=>v+1)}>Mais antigos</button>
      </div>}
    </div>}
    <p role="status">{status}</p>
  </div>;
}
