import { OfficialRetreatPix } from './OfficialRetreatPix';
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { altaFrequencia2027, appPath } from './eventBranding';
import { AppMasthead } from './AppMasthead';
import { expectedCents, type FinancialTotals } from './financialSummary';
import { currency } from './money';
import { FinancialOperations } from './FinancialOperations';
import { ManagedPayments, PaymentReview } from './Payments';
import { Invitations } from './Invitations';
import { LeaderContact } from './LeaderContact';
import { eventStatusLabels, type ManagedEvent } from './eventStatus';
import { altaFrequenciaMinimumEntry,lotPaymentMethods,type EventLot } from './eventLots';
import './leader-dashboard.css';

const FinancialReport = lazy(async () => ({default:(await import('./FinancialReport')).FinancialReport}));
const sections = [
  ['overview', 'Visão geral', 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z'],
  ['group', 'Meu grupo', 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M20 21v-2a4 4 0 0 0-3-4 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M17 3a4 4 0 0 1 0 8'],
  ['payments', 'Pagamentos', 'M3 5h18v14H3z M3 9h18 M7 15h4'],
  ['tasks', 'Pendências', 'M12 3 2 21h20L12 3z M12 9v5 M12 17v1'],
  ['reports', 'Relatórios', 'M4 3v18h17 M8 17v-4 M13 17V8 M18 17V5'],
  ['event', 'Evento', 'M3 5h18v16H3z M3 10h18 M8 3v4 M16 3v4'],
] as const;
type Area = typeof sections[number][0];
type Group = {id:string; label:string; eventId:string};
type Overview = FinancialTotals & {unpaid:number; partial:number};
type Participant = {
  registration_id:string; group_name:string; participant_name:string; payment_state:keyof typeof paymentStates;
  price_cents:number; confirmed_cents:number; pending_cents:number; balance_cents:number;
};
const paymentStates = {unpaid:'Em aberto',partial:'Parcial',paid:'Quitado',excess:'Excedente'};
const amount = (cents:number) => currency.format(cents / 100);
const integer = (value:number) => value.toLocaleString('pt-BR');
const localDate = (date:string) => date.split('-').reverse().join('/');
const pageSize = 20;

export function LeaderDashboard({api,groups,eventId,name,eventName,email,userId,event,financialPaused,showAdmin,revision,
  catalogRevision,onChanged,onSignOut,signingOut,notice,noticeRole,selectableEvents=[],onSelectEvent}: {
  api:SupabaseClient;groups:Group[];eventId:string;name:string;eventName:string;email?:string;userId:string;
  event:ManagedEvent;financialPaused:boolean;showAdmin:boolean;revision:number;catalogRevision:number;onChanged:()=>void;
  onSignOut:()=>void;signingOut:boolean;notice?:string;noticeRole:'status'|'alert';
  selectableEvents?:ManagedEvent[];onSelectEvent?:(id:string)=>void;
}) {
  const [area,setArea] = useState<Area>('overview');
  const [queue,setQueue] = useState<{loading:boolean;count:number|null}>({loading:true,count:null});
  const [summary,setSummary] = useState<Overview|null>(null);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState(false);
  const [retry,setRetry] = useState(0);
  const [participantState,setParticipantState] = useState('');
  const [paymentTarget,setPaymentTarget] = useState<'review'|'activity'>('activity');
  const heading = useRef<HTMLHeadingElement>(null);
  const focusOnNavigation = useRef(false);
  const groupIds = groups.map(group=>group.id);
  const groupScope = groupIds.join(',');
  const groupNames = [...new Set(groups.map(group=>group.label))].join(' · ');

  useEffect(()=>{
    let current = true;
    async function load() {
      setLoading(true);
      setError(false);
      try {
        const totals = await Promise.all(groupScope.split(',').map(async groupId=>{
          const results = await Promise.all([null,'unpaid','partial'].map(p_state =>
            api.rpc('read_financial_report',{
              p_organization_id:null,p_event_id:eventId,p_group_id:groupId,p_state,p_offset:0,p_limit:1,
            }),
          ));
          const [all,unpaid,partial] = results;
          if (all.error || unpaid.error || partial.error || !all.data || !unpaid.data || !partial.data) throw Error();
          return {...all.data as FinancialTotals,unpaid:(unpaid.data as FinancialTotals).total,partial:(partial.data as FinancialTotals).total};
        }));
        if (current) setSummary(totals.reduce((sum,row)=>({
          total:sum.total+row.total,confirmed_cents:sum.confirmed_cents+row.confirmed_cents,
          pending_cents:sum.pending_cents+row.pending_cents,balance_cents:sum.balance_cents+row.balance_cents,
          excess_cents:sum.excess_cents+row.excess_cents,unpaid:sum.unpaid+row.unpaid,partial:sum.partial+row.partial,
        })));
      } catch {
        if (current) {setSummary(null);setError(true);}
      } finally {
        if (current) setLoading(false);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,eventId,groupScope,revision,retry]);

  useEffect(()=>{
    if (focusOnNavigation.current) {
      heading.current?.focus();
      focusOnNavigation.current=false;
    }
  },[area]);

  function navigate(next:Area) {
    if (next===area) return;
    focusOnNavigation.current=true;
    setArea(next);
  }

  function openGroup(state='') {
    setParticipantState(state);
    navigate('group');
  }

  function openPayments(target:'review'|'activity') {
    setPaymentTarget(target);
    navigate('payments');
  }

  const confirmed = summary?.confirmed_cents ?? 0;
  const outstanding = summary?.balance_cents ?? 0;
  const expected = summary ? expectedCents(summary) : 0;
  const progress = summary && expected>0 ? Math.min(100,Math.round((confirmed-summary.excess_cents)*100/expected)) : 0;

  const paymentQueue = <PaymentReview api={api} readOnly={financialPaused} groupIds={groupIds} onReviewed={onChanged} onQueueChange={setQueue} />;

  return <>
    <AppMasthead>
      {showAdmin && <a href={appPath}>Administração</a>}
      <button type="button" onClick={onSignOut} disabled={signingOut}>{signingOut?'Saindo…':'Sair'}</button>
    </AppMasthead>
    <main className="leader-workspace">
      <div className="leader-page-title">
        <h1 ref={heading} tabIndex={-1}>{sections.find(([id])=>id===area)?.[1]}</h1>
         {selectableEvents.length>1 ? <label>Evento
          <select value={eventId} onChange={change=>onSelectEvent?.(change.target.value)}>
            {selectableEvents.map(item=><option key={item.id} value={item.id}>{item.name} · {eventStatusLabels[item.status]}</option>)}
          </select>
        </label> : <span>{eventName} · {eventStatusLabels[event.status]}</span>}
      </div>
      {area==='overview' && <div className="leader-banner app-scope-banner">
        <div>
          <h2>Olá, {name}.</h2>
          <p>{groupNames}</p>
        </div>
        <img src={altaFrequencia2027.assets.creamMark} alt="" width="358" height="429" />
      </div>}
      <nav className="leader-rail workspace-nav" aria-label="Navegação do painel">
        {sections.map(([id,label,path])=><button key={id} type="button" onClick={()=>id==='group'?openGroup():navigate(id)}
          aria-current={area===id?'page':undefined}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d={path} /></svg>{label}
        </button>)}
      </nav>

      <div className="leader-body">
      {notice && <p className="app-feedback" role={noticeRole}>{notice}</p>}
      {area==='overview' && <>
        {loading ? <p className="app-feedback" role="status">Carregando visão geral…</p> : error ?
          <div className="app-feedback app-retry" role="alert"><p>Não foi possível carregar a visão geral.</p>
            <button type="button" onClick={()=>setRetry(value=>value+1)}>Tentar novamente</button></div> : summary && <>
          {summary.total===0 ? <div className="app-empty">
            <h2>Seu grupo ainda não tem inscrições</h2>
            <button type="button" onClick={()=>openGroup()}>Abrir opções de inscrição</button>
          </div> : <>
            <dl className="workspace-metrics leader-metrics">
              <Metric label="Inscrições" value={integer(summary.total)} />
              <Metric label="Quitadas" value={integer(summary.total-summary.unpaid-summary.partial)} />
              <Metric label="Parcialmente pagas" value={integer(summary.partial)} />
              <Metric label="Sem pagamento confirmado" value={integer(summary.unpaid)} />
            </dl>
            <div className="leader-panel leader-progress">
              <div className="leader-panel-title"><h2>Progresso financeiro</h2><strong>{progress}%</strong></div>
              <progress aria-label="Percentual do valor previsto já coberto" max="100" value={progress} />
              <dl className="workspace-metrics leader-metrics leader-money">
                <Metric label="Total previsto" value={amount(expected)} />
                <Metric label="Confirmado" value={amount(confirmed)} />
                <Metric label="Em aberto" value={amount(outstanding)} />
                <Metric label="Em conferência" value={amount(summary.pending_cents)} />
              </dl>
            </div>
          </>}
        </>}
      </>}
      {(area==='overview' || area==='tasks') && <div className="leader-panel leader-actions">
        <h2>{area==='overview' ? 'O que precisa de atenção' : 'Ações necessárias'}</h2>
        {area==='tasks' && loading && <p role="status">Consultando saldos…</p>}
        {area==='tasks' && error && <p role="alert">Não foi possível consultar os saldos.</p>}
        <Action title="Comprovantes aguardando validação"
          description={queue.loading?'Consultando fila…':queue.count===null?'Fila indisponível':queue.count===0?'Nenhum comprovante pendente':integer(queue.count)+' para conferir'}
          onClick={()=>openPayments('review')} />
        <Action title="Inscrições com pagamento parcial" description={summary && !loading ? integer(summary.partial)+' inscrições' : undefined}
          onClick={()=>openGroup('partial')} />
        <Action title="Inscrições sem pagamento confirmado" description={summary && !loading ? integer(summary.unpaid)+' inscrições' : undefined}
          onClick={()=>openGroup('unpaid')} />
        {area==='overview' && <Action title="Recebimentos externos" onClick={()=>openPayments('activity')} />}
      </div>}
      {area==='group' && <>
        <GroupRegistrations key={participantState} api={api} eventId={eventId} revision={revision} groupScope={groupScope} initialState={participantState} />
        <details className="leader-panel leader-disclosure">
          <summary>Gestão de participantes</summary>
          <Invitations api={api} paused={financialPaused} userId={userId} organizations={[]} leaderGroupIds={groupIds}
            onPriceChanged={onChanged} catalogRevision={catalogRevision} />
        </details>
      </>}
      {area==='payments' && financialPaused && <p className="app-feedback" role="status">
        A conferência dos comprovantes legados está disponível para consulta.
      </p>}
      {area==='payments' && <div className="leader-switches" role="group" aria-label="Áreas de pagamento">
        <button type="button" className="secondary" aria-pressed={paymentTarget==='review'} onClick={()=>setPaymentTarget('review')}>Conferir Pix</button>
        <button type="button" className="secondary" aria-pressed={paymentTarget==='activity'} onClick={()=>setPaymentTarget('activity')}>Recebimentos externos</button>
      </div>}
      <div hidden={area!=='payments' || paymentTarget!=='review'} className="leader-panel leader-component">{paymentQueue}</div>
      {area==='payments' && <>
        {paymentTarget==='activity' && <div className="leader-panel leader-component">
          <FinancialOperations api={api} userId={userId} revision={revision} admin={false} groups={groups} onChanged={onChanged} />
        </div>}
        <details className="leader-panel leader-disclosure" id="financial-registration-history">
          <summary>Histórico por inscrição</summary>
          <ManagedPayments api={api} readOnly={financialPaused} userId={userId} groups={groups} refreshKey={revision} onChanged={onChanged} />
        </details>
      </>}
      {area==='reports' && <div className="leader-panel leader-component">
        <Suspense fallback={<p role="status">Carregando relatórios…</p>}>
          <FinancialReport api={api} scopeEventId={eventId} leaderGroupIds={groupIds} refreshKey={revision} />
        </Suspense>
      </div>}
      {area==='event' && <>
        <EventDetails api={api} event={event} groupNames={groupNames} />
        <div className="leader-panel leader-component"><LeaderContact api={api} email={email} /></div>
      </>}
      </div>
    </main>
  </>;
}

function Metric({label,value}:{label:string;value:string}) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>;
}

function Action({title,description,onClick}:{title:string;description?:string;onClick:()=>void}) {
  return <button type="button" className="leader-action" onClick={onClick}>
    <span><strong>{title}</strong>{description && <small>{description}</small>}</span>
    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6" /></svg>
  </button>;
}

function GroupRegistrations({api,eventId,revision,groupScope,initialState}:{
  api:SupabaseClient;eventId:string;revision:number;groupScope:string;initialState:string;
}) {
  const [input,setInput] = useState('');
  const [search,setSearch] = useState('');
  const [state,setState] = useState(initialState);
  const [page,setPage] = useState(0);
  const [retry,setRetry] = useState(0);
  const [result,setResult] = useState<{rows:Participant[];total:number}|null>(null);
  const [error,setError] = useState(false);

  useEffect(()=>{
    let current = true;
    async function load() {
      setResult(null);
      setError(false);
      try {
        let query=api.from('financial_report_rows')
          .select('registration_id,group_name,participant_name,payment_state,price_cents,confirmed_cents,pending_cents,balance_cents',{count:'exact'})
          .eq('event_id',eventId).in('group_id',groupScope.split(','));
        if (state) query=query.eq('payment_state',state);
        if (search) query=query.ilike('participant_name','%'+search.replace(/[\\%_*]/g,character=>'\\'+character)+'%');
        const {data,count,error}=await query.order('participant_name').order('registration_id')
          .range(page*pageSize,(page+1)*pageSize-1).returns<Participant[]>();
        if (error || count===null) throw Error();
        if (!current) return;
        if (page>0 && page*pageSize>=count) setPage(Math.max(0,Math.ceil(count/pageSize)-1));
        else setResult({rows:data,total:count});
      } catch {
        if (current) setError(true);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,eventId,groupScope,page,revision,retry,search,state]);

  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSearch(input.trim());
    setPage(0);
  }

  return <div className="leader-panel">
    <h2>Inscrições</h2>
    <form className="leader-filters" onSubmit={submit}>
      <label>Nome do participante<input type="search" value={input} maxLength={120}
        onChange={event=>{setInput(event.target.value);if (!event.target.value) {setSearch('');setPage(0);}}} /></label>
      <button type="submit">Buscar</button>
      <label>Situação financeira<select value={state} onChange={event=>{setState(event.target.value);setPage(0);}}>
        <option value="">Todas</option>
        {Object.entries(paymentStates).map(([value,label])=><option key={value} value={value}>{label}</option>)}
      </select></label>
    </form>
    {error ? <div><p role="alert">Não foi possível carregar as inscrições.</p>
      <button type="button" onClick={()=>setRetry(value=>value+1)}>Tentar novamente</button></div> :
      !result ? <p role="status">Carregando inscrições…</p> : <>
        {result.total===0 ? <p>{search || state ? 'Nenhuma inscrição encontrada com esses filtros.' : 'Ainda não há inscrições neste evento.'}</p> :
          <p role="status">{integer(result.total)} {result.total===1?'inscrição':'inscrições'}</p>}
        {result.rows.map(row=><details className="leader-person" key={row.registration_id}>
          <summary><span><strong>{row.participant_name}</strong><small>{row.group_name}</small></span>
            <span className="leader-person-state" data-state={row.payment_state}>{paymentStates[row.payment_state]}</span>
            <span className="leader-person-balance">{amount(row.balance_cents)}<small>Em aberto</small></span>
          </summary>
          <dl className="workspace-metrics leader-metrics leader-money">
            <Metric label="Valor individual" value={amount(row.price_cents)} />
            <Metric label="Confirmado" value={amount(row.confirmed_cents)} />
            <Metric label="Em conferência" value={amount(row.pending_cents)} />
            <Metric label="Saldo restante" value={amount(row.balance_cents)} />
          </dl>
        </details>)}
        {result.total>pageSize && <div className="payment-actions leader-pagination">
          <button type="button" className="secondary" disabled={page===0} onClick={()=>setPage(value=>value-1)}>Anterior</button>
          <span>Página {page+1} de {Math.ceil(result.total/pageSize)}</span>
          <button type="button" className="secondary" disabled={(page+1)*pageSize>=result.total}
            onClick={()=>setPage(value=>value+1)}>Próxima</button>
        </div>}
      </>}
  </div>;
}

function EventDetails({api,event,groupNames}:{api:SupabaseClient;event:ManagedEvent;groupNames:string}) {
  const portalKey=event.participant_portal_key;
  const [lots,setLots] = useState<EventLot[]|null>(null);
  const [error,setError] = useState(false);
  const [retry,setRetry] = useState(0);
  useEffect(()=>{
    if (!portalKey) return;
    let current = true;
    setError(false);
    void (async ()=>{
      try {
        const {data,error} = await api.rpc('read_event_lots',{p_key:portalKey});
        if (error) throw error;
        if (current) setLots(Array.isArray(data) ? data as EventLot[] : []);
      } catch {
        if (current) setError(true);
      }
    })();
    return ()=>{current=false;};
  },[api,portalKey,retry]);

  function detail(label:string,value:ReactNode) {
    return <div><dt>{label}</dt><dd>{value}</dd></div>;
  }

  return <div className="leader-panel">
    <h2>{event.name}</h2>
    <dl className="leader-event-details">
      {event.starts_on && detail('Datas',[localDate(event.starts_on), event.ends_on && localDate(event.ends_on)].filter(Boolean).join(' a '))}
      {(event.venue || event.city || event.state_code) && detail('Local',[event.venue,event.city,event.state_code].filter(Boolean).join(' · '))}
      {detail('Congregações autorizadas',groupNames)}
      {detail('Situação do evento',eventStatusLabels[event.status])}
    </dl>
    {portalKey && <><h3>Lotes e prazos</h3>
    {error ? <><p role="alert">Não foi possível consultar os lotes.</p><button type="button" onClick={()=>setRetry(value=>value+1)}>Tentar novamente</button></> :
      !lots ? <p role="status">Carregando lotes…</p> : lots.length===0 ? <p>Nenhum lote divulgado para este evento.</p> :
        <ul className="leader-lots">{lots.map(lot=><li key={lot.starts_on}>
          <div><strong>{lot.lot_number}º lote{lot.active_today?' · Vigente':''}</strong>
            <small>{lot.ends_on ? localDate(lot.starts_on)+' a '+localDate(lot.ends_on) : 'A partir de '+localDate(lot.starts_on)}</small>
            <small>{lotPaymentMethods(lot)}</small>
            {portalKey===altaFrequencia2027.key
              ? <small>Mínimo acumulado de {amount(altaFrequenciaMinimumEntry)} em recebimentos confirmados no mesmo lote{lot.balance_due_on?' · Saldo até '+localDate(lot.balance_due_on):''}.</small>
              : lot.pix_deposit_cents!==null && <small>Entrada de {amount(lot.pix_deposit_cents)} via Pix dentro do período do lote{lot.balance_due_on?' · Saldo até '+localDate(lot.balance_due_on):''}.</small>}
          </div>
          <strong>{amount(lot.price_cents)}</strong>
        </li>)}</ul>}</>}
    {portalKey===altaFrequencia2027.key && <OfficialRetreatPix />}
    {portalKey===altaFrequencia2027.key && <a href={altaFrequencia2027.publicPath}>Página oficial do retiro</a>}
  </div>;
}
