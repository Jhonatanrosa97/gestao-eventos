import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { currency } from './money';
import { EventPix, paymentSettingsFields, type EventPaymentSettings } from './EventPix';
import { validateReceipt } from './receiptFile';

const bucket = 'payment-receipts';
const methods = {pix:'Pix',card:'Cartão',cash:'Dinheiro',transfer:'Transferência',other:'Outro'};
const statuses = {awaiting_receipt:'Aguardando comprovante',pending:'Aguardando conferência',confirmed:'Confirmado',rejected:'Rejeitado',reversed:'Estornado'};
const money = (cents: number) => currency.format(cents / 100);
const localDate = (date:string) => date.split('-').reverse().join('/');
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
const needsPixReceipt = (payment:Payment) => payment.method==='pix' &&
  (payment.status==='awaiting_receipt' || (payment.status==='pending' && !payment.receipt_path));

const paymentFields = 'id,registration_id,amount_cents,paid_on,method,note,status,receipt_path,rejection_reason,origin,reversed_at,reversal_reason';

async function downloadReceipt(api:SupabaseClient,path:string) {
  const {data,error} = await api.storage.from(bucket).download(path);
  if (error || !data) throw Error();
  const {extension} = await validateReceipt(data,path);
  const url = URL.createObjectURL(data);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'comprovante.' + extension;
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
    <strong>{money(payment.amount_cents)} · {needsPixReceipt(payment)?statuses.awaiting_receipt:statuses[payment.status]}</strong>
    <p>{methods[payment.method]} · {localDate(payment.paid_on)}
      {payment.origin==='manual' ? ' · Lançado pelo líder' : ''}</p>
    {payment.rejection_reason && <p>Motivo da rejeição: {payment.rejection_reason}</p>}
    {payment.reversed_at && <p>Estornado em {historyDate.format(new Date(payment.reversed_at))} · {payment.reversal_reason}</p>}
  </>;
}

function BalanceSummary({balance,provisional=false}:{balance:Balance;provisional?:boolean}) {
  const percent = balance.price_cents > 0
    ? Math.min(100, Math.floor(100 * balance.confirmed_cents / balance.price_cents))
    : null;
  return <>
    {percent !== null && <label className="payment-progress">
      <span>Pagamento confirmado <strong>{percent}%</strong></span>
      <progress value={Math.min(balance.confirmed_cents, balance.price_cents)} max={balance.price_cents} />
    </label>}
    <dl className="balance-summary">
      <div><dt>{provisional?'Preço provisório':'Valor da inscrição'}</dt><dd>{money(balance.price_cents)}</dd></div>
      <div><dt>Pago e confirmado</dt><dd>{money(balance.confirmed_cents)}</dd></div>
      <div><dt>Aguardando conferência</dt><dd>{money(balance.pending_cents)}</dd></div>
      <div><dt>{provisional?'Saldo estimado':'Falta pagar'}</dt><dd>{money(balance.balance_cents)}</dd></div>
    </dl>
    {balance.excess_cents > 0 && <p>Valor excedente para conferência: {money(balance.excess_cents)}.</p>}
  </>;
}

type RegistrationLot = {
  status: 'legacy'|'guaranteed'|'review'|'provisional'|'unavailable'|'assigned'|'awaiting_deposit';
  lot_name: string | null;
  price_cents: number | null;
  minimum_cents: number | null;
};

export function ParticipantPayments({api,registrationId}:{api:SupabaseClient;registrationId:string}) {
  const [lot,setLot] = useState<RegistrationLot | null>(null);
  const [balance,setBalance] = useState<Balance | null>(null);
  const [payments,setPayments] = useState<Payment[]>([]);
  const [version,setVersion] = useState(0);
  const [status,setStatus] = useState('');
  const [loadError,setLoadError] = useState(false);

  useEffect(()=>{
    let current = true;
    async function load() {
      setLoadError(false);
      try {
        const [summary,history,registeredLot] = await Promise.all([
          api.from('registration_balances').select('*').eq('registration_id',registrationId).single<Balance>(),
          api.from('payment_submissions').select(paymentFields).eq('registration_id',registrationId)
            .neq('status','draft').order('created_at',{ascending:false}).returns<Payment[]>(),
          api.rpc('read_registration_lot',{p_registration:registrationId}).maybeSingle<RegistrationLot>(),
        ]);
        if (summary.error || history.error) throw Error();
        if (current) {setBalance(summary.data);setPayments(history.data);setLot(registeredLot.data);}
      } catch {
        if (current) setLoadError(true);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,registrationId,version]);

  const displayBalance=balance && lot?.status==='provisional' && lot.price_cents!==null
    ? {...balance,price_cents:lot.price_cents,balance_cents:Math.max(lot.price_cents-balance.confirmed_cents,0),
      excess_cents:Math.max(balance.confirmed_cents-lot.price_cents,0)}
    : balance;
  return <div className="payment-card">
    <h3>Pagamentos da inscrição</h3>
    <p>Para pagamentos e comprovantes, siga a orientação da organização. Aqui você consulta o histórico e o saldo.</p>
    {loadError && <p role="alert">Não foi possível atualizar o financeiro.</p>}
    <button type="button" className="secondary" onClick={()=>setVersion(v=>v+1)}>Atualizar saldo</button>
    {lot?.status==='guaranteed' && <p>Lote garantido · {lot.lot_name}</p>}
    {lot?.status==='assigned' && <p>Lote atribuído · {lot.lot_name}</p>}
    {lot?.status==='awaiting_deposit' && <p>Entrada a comprovar · {lot.lot_name}</p>}
    {lot?.status==='review' && <p>Garantia em revisão. O preço permanece até decisão administrativa.</p>}
    {lot?.status==='provisional' && lot.price_cents!==null && <p><strong>Aguardando entrada</strong> · {lot.lot_name}. O preço pode mudar até a garantia.</p>}
    {lot?.status==='unavailable' && <p>Sem lote vigente. A organização precisa conferir o preço antes de uma nova garantia.</p>}
    {displayBalance && lot?.status!=='unavailable' && <BalanceSummary balance={displayBalance} provisional={lot?.status==='provisional'} />}
    {balance && lot?.status==='unavailable' && <p>Confirmado {money(balance.confirmed_cents)} · Pendente {money(balance.pending_cents)}</p>}
    {!balance && !loadError && <p role="status">Carregando saldo…</p>}
    <p role="status">{status}</p>
    {payments.length > 0 && <ul className="payment-list">{payments.map(payment=><li key={payment.id} data-payment-id={payment.id}>
      <PaymentHistoryDetails payment={payment} />
      {payment.receipt_path && <ReceiptButton api={api} path={payment.receipt_path}
        onError={()=>setStatus('Não foi possível baixar o comprovante.')} />}
    </li>)}</ul>}
  </div>;
}

export function PaymentReview({api,groupIds,admin=false,onReviewed,onQueueChange,readOnly}:{
  api:SupabaseClient;groupIds:string[];admin?:boolean;readOnly:boolean;onReviewed:()=>void;
  onQueueChange?:(value:{loading:boolean;count:number|null})=>void;
}) {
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
      onQueueChange?.({loading:true,count:null});
      try {
        let query = api.from('payment_submissions').select(
          paymentFields + ',registration:registrations!inner(profile:profiles!registrations_participant_id_fkey(display_name),group:event_groups(name,event:events(name)))',
          onQueueChange ? {count:'exact'} : undefined,
        ).eq('status','pending').eq('origin','participant').or('method.neq.pix,receipt_path.not.is.null');
        if (!admin) query=query.in('registration.group_id',groups.split(',')).eq('method','pix').not('receipt_path','is',null);
        const {data,error,count}=await query.order('created_at').returns<(Payment & {registration:ReviewRegistration})[]>();
        if (error) throw Error();
        if (current) {setEntries(data);onQueueChange?.({loading:false,count});}
      } catch {
        if (current) {setEntries([]);setLoadError(true);onQueueChange?.({loading:false,count:null});}
      } finally {
        if (current) setLoading(false);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,admin,groups,version,onQueueChange]);

  async function review(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || busy || !selection) return;
    const fields = new FormData(event.currentTarget);
    const reason = String(fields.get('reason') ?? '').trim();
    if (selection.decision === 'rejected' && !reason) {setStatus('Preencha o motivo da rejeição.');return;}
    setBusy(true);
    try {
      const {error} = await api.rpc('review_direct_pix',{p_id:selection.id,p_decision:selection.decision,p_reason:reason,
        p_effective:fields.get('effective') || null,p_destination:fields.get('destination') || null});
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
    <h2>{admin?'Conferência de pagamentos dos participantes':'Pix enviados pelos participantes'}</h2>
    <button className="secondary" disabled={busy || loading} onClick={()=>setVersion(v=>v+1)}>Atualizar fila</button>
    <p role="status">{loading ? 'Carregando pagamentos…' : status}</p>
    {loadError && <p role="alert">Não foi possível carregar a fila.</p>}
    {!loading && !loadError && !entries.length && <p>Nenhum pagamento aguardando conferência.</p>}
    {entries.map(payment=><div className="payment-card" key={payment.id} data-payment-id={payment.id}>
      <h3>{payment.registration.profile?.display_name ?? 'Participante'} · {money(payment.amount_cents)}</h3>
      <p>{payment.registration.group?.event?.name} · {payment.registration.group?.name}</p>
      <p>{methods[payment.method]} · {localDate(payment.paid_on)}</p>
      {payment.note && <p>Observação: {payment.note}</p>}
      <div className="payment-actions">
        {payment.receipt_path && <ReceiptButton api={api} path={payment.receipt_path}
          onError={()=>setStatus('Não foi possível baixar o comprovante.')} />}
        {!readOnly && <>
          <button type="button" disabled={busy || loading} onClick={()=>setSelection({id:payment.id,decision:'confirmed'})}>Confirmar recebimento</button>
          <button type="button" className="secondary" disabled={busy || loading}
            onClick={()=>setSelection({id:payment.id,decision:'rejected'})}>Rejeitar</button>
        </>}
      </div>
      {!readOnly && selection?.id === payment.id && <form key={selection.decision} onSubmit={review}>
        {selection.decision === 'rejected'
          ? <label>Motivo da rejeição<textarea name="reason" maxLength={500} required /></label>
          : <>
            <p>Confira o recebimento de {money(payment.amount_cents)} antes de confirmar.</p>
            {<>
              <label>Data efetiva comprovada em Brasília<input type="datetime-local" name="effective" required /></label>
              <div className="financial-field">
                <label htmlFor={`pix-destination-${payment.id}`}>Destino</label>
                <select id={`pix-destination-${payment.id}`} name="destination" defaultValue="" required>
                  <option value="">Selecione</option>
                  <option value="organization">Recebido diretamente pela organização</option>
                  <option value="congregation">Recebido pela congregação</option>
                </select>
              </div>
              <label>Como o pagamento foi conferido<textarea name="reason" maxLength={500} required /></label>
            </>}
          </>}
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

export function ManagedPayments({api,userId,groups,refreshKey,onChanged,readOnly}:{
  api:SupabaseClient;userId:string;groups:{id:string;label:string;eventId:string}[];refreshKey:number;onChanged:()=>void;readOnly:boolean;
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
  const [batchIds,setBatchIds] = useState<Set<string> | null>(null);
  const historyPageSize=20;
  const eventId = groups.find(item=>item.id===group)?.eventId;
  const [pix,setPix] = useState<{eventId:string;settings:EventPaymentSettings|null;error:boolean}|null>(null);

  useEffect(()=>{
    if (!eventId) return;
    const selectedEventId = eventId;
    let current = true;
    async function loadPix() {
      try {
        const {data,error} = await api.from('event_payment_settings').select(paymentSettingsFields)
          .eq('event_id',selectedEventId).maybeSingle<EventPaymentSettings>();
        if (error) throw error;
        if (current) setPix({eventId:selectedEventId,settings:data,error:false});
      } catch {
        if (current) setPix({eventId:selectedEventId,settings:null,error:true});
      }
    }
    void loadPix();
    return ()=>{current=false;};
  },[api,eventId,retryLoad]);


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
  },[api,userId,group,retryLoad,refreshKey]);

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
        const page = records.data.slice(0,historyPageSize);
        const batches = await Promise.all(page.filter(payment=>payment.origin==='manual' && payment.status==='confirmed').map(async payment=>{
          const result=await api.rpc('is_financial_batch_payment',{p_submission:payment.id});
          if (result.error) throw result.error;
          return result.data===true ? payment.id : null;
        }));
        if (!current) return;
        setBatchIds(new Set(batches.filter(id=>id!==null)));
        setBalance(summary.data);
        setHistory(page);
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
    setBatchIds(null);
  }

  async function reverse(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || busy || !reverseId) return;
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
    <h2>Pagamentos por inscrição</h2>
    <label>Grupo para consultar<select value={group} disabled={busy} onChange={event=>{
      setGroup(event.target.value);setRegistrations([]);setLoadError('');chooseRegistration('');
    }}>
      <option value="">Selecione um grupo</option>
      {groups.map(item=><option value={item.id} key={item.id}>{item.label}</option>)}
    </select></label>
    {eventId && pix?.eventId===eventId && (pix.error
      ? <p role="alert">Não foi possível consultar o Pix do evento. <button type="button" className="secondary" onClick={()=>setRetryLoad(value=>value+1)}>Tentar novamente</button></p>
      : <EventPix key={eventId} settings={pix.settings} />)}
    {group && <label>Inscrição para consultar<select value={registration} disabled={busy} onChange={event=>{
      setLoadError('');chooseRegistration(event.target.value);
    }}>
      <option value="">Selecione uma inscrição</option>
      {registrations.map(item=><option value={item.id} key={item.id}>{item.profile?.display_name ?? 'Participante'}</option>)}
    </select></label>}
    {loadError && <p role="alert">{loadError} <button type="button" onClick={()=>{setLoadError('');setRetryLoad(v=>v+1);}}>Tentar novamente</button></p>}
    {registration && <div className="payment-card">
      {balance && <BalanceSummary balance={balance} />}
      {!readOnly && <p><a href="#novo-lancamento-financeiro">Registrar um novo recebimento</a></p>}
      <h3>Histórico da inscrição</h3>
      {loading && <p role="status">Carregando histórico…</p>}
      {!loading && !loadError && !history.length && <p>Nenhum pagamento registrado.</p>}
      {history.length > 0 && <ul className="payment-list">{history.map(payment=><li key={payment.id} data-payment-id={payment.id}>
        <PaymentHistoryDetails payment={payment} />
        {payment.note && <p>Observação: {payment.note}</p>}
        {batchIds?.has(payment.id) && <p>Parcela de uma operação conferida. O estorno é feito sobre a operação completa.</p>}
        <div className="payment-actions">
          {payment.receipt_path && <ReceiptButton api={api} path={payment.receipt_path}
            onError={()=>setStatus('Não foi possível baixar o comprovante.')} />}
          {!readOnly && payment.status==='confirmed' && batchIds && !batchIds.has(payment.id) && reverseId!==payment.id && <button type="button" className="secondary" disabled={busy || loading}
            onClick={()=>{setReverseId(payment.id);setStatus('');}}>Estornar lançamento</button>}
        </div>
        {!readOnly && reverseId===payment.id && <form onSubmit={reverse}>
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
