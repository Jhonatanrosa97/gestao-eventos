import { useEffect, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { currency } from './money';
import { expectedCents, type FinancialTotals } from './financialSummary';
import { makeCsv } from './financialCsv';

type Scope = {
  organization_id:string; organization_name:string; event_id:string; event_name:string;
  group_id:string | null; group_name:string | null;
};
type State = 'unpaid' | 'partial' | 'paid' | 'excess';
type Registration = Scope & {
  registration_id:string; participant_name:string; price_cents:number; confirmed_cents:number;
  pending_cents:number; balance_cents:number; excess_cents:number; payment_state:State;
};
type Summary = FinancialTotals & {rows:Registration[]};
type Confirmed = Scope & {
  submission_id:string; participant_name:string; paid_on:string; method:string; amount_cents:number;
};
const states:Record<State,string> = {
  unpaid:'Sem pagamento confirmado', partial:'Parcial', paid:'Quitado', excess:'Excedente',
};
const methods:Record<string,string> = {pix:'Pix',cash:'Dinheiro',transfer:'Transferência',other:'Outro'};
const pageSize = 25;
const csvPageSize = 250;
const formatted = (value:number) => currency.format(value / 100);
const csvAmount = (value:number) => (value / 100).toFixed(2).replace('.',',');
const dateLabel = (date:string) => date.split('-').reverse().join('/');
const sortNames = (a:string,b:string) => a.localeCompare(b,'pt-BR');

function options(rows:Scope[], id:'organization_id'|'event_id'|'group_id', label:'organization_name'|'event_name'|'group_name') {
  return [...new Map(rows.flatMap(row=>{
    const value = row[id], name = row[label];
    return value && name ? [[value,name] as const] : [];
  })).entries()].sort((a,b)=>sortNames(a[1],b[1]));
}

function downloadCsv(name:string,rows:(string|number)[][]) {
  const url = URL.createObjectURL(new Blob([makeCsv(rows)],{type:'text/csv;charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function FinancialReport({api,refreshKey,scopeEventId,leaderGroupIds}: {
  api:SupabaseClient; refreshKey:number; scopeEventId?:string; leaderGroupIds?:string[];
}) {
  const [scope,setScope] = useState<Scope[]>([]);
  const [organization,setOrganization] = useState('');
  const [event,setEvent] = useState('');
  const [group,setGroup] = useState('');
  const [state,setState] = useState('');
  const [page,setPage] = useState(0);
  const [version,setVersion] = useState(0);
  const [summary,setSummary] = useState<Summary | null>(null);
  const [loading,setLoading] = useState(true);
  const [scopeError,setScopeError] = useState(false);
  const [reportError,setReportError] = useState(false);
  const [exportStatus,setExportStatus] = useState('');
  const [exporting,setExporting] = useState(false);
  const [from,setFrom] = useState('');
  const [to,setTo] = useState('');

  useEffect(()=>{
    let current = true;
    async function load() {
      setScopeError(false);
      try {
        const matches:Scope[] = [];
        for (let offset=0;;offset+=csvPageSize) {
          const query=api.from('financial_scope').select('*').order('event_id').order('group_id')
            .range(offset,offset+csvPageSize-1);
          const {data,error} = await (scopeEventId ? query.eq('event_id',scopeEventId) : query).returns<Scope[]>();
          if (!current) return;
          if (error) throw Error();
          matches.push(...data);
          if (data.length<csvPageSize) break;
        }
        setScope(matches);
      } catch {
        if (current) setScopeError(true);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,refreshKey,version,scopeEventId]);

  const scopedEvent = scopeEventId ?? event;
  const scopedGroup = leaderGroupIds ? (leaderGroupIds.includes(group) ? group : leaderGroupIds[0]) : group;
  useEffect(()=>{
    let current = true;
    async function load() {
      setLoading(true);
      setReportError(false);
      try {
        const {data,error} = await api.rpc('read_financial_report',{
          p_organization_id:organization || null,p_event_id:scopedEvent || null,p_group_id:scopedGroup || null,
          p_state:state || null,p_offset:page*pageSize,p_limit:pageSize,
        });
        if (error || !data || typeof data !== 'object' || Array.isArray(data) ||
          !('total' in data) || !('rows' in data)) throw Error();
        const report = data as Summary;
        if (!current) return;
        if (page>0 && report.total<=page*pageSize) {
          setPage(Math.max(0,Math.ceil(report.total/pageSize)-1));
          return;
        }
        setSummary(report);
      } catch {
        if (current) {setSummary(null);setReportError(true);}
      } finally {
        if (current) setLoading(false);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,organization,scopedEvent,scopedGroup,state,page,version,refreshKey]);

  function filteredScope() {
    return {...(organization && {organization_id:organization}),...(scopedEvent && {event_id:scopedEvent}),...(scopedGroup && {group_id:scopedGroup})};
  }

  async function exportRegistrations() {
    const fields = {...filteredScope(),...(state && {payment_state:state})};
    const rows = [[
      'Organização','Evento','Igreja ou grupo','Participante','Valor da inscrição (R$)',
      'Confirmado (R$)','Em conferência (R$)','Em aberto (R$)','Excedente (R$)','Situação',
    ]];
    let cursor = '';
    while (true) {
      let query = api.from('financial_report_rows').select('*').match(fields).order('registration_id').limit(csvPageSize);
      if (cursor) query = query.gt('registration_id',cursor);
      const {data,error} = await query.returns<Registration[]>();
      if (error) throw Error();
      for (const row of data) rows.push([
        row.organization_name,row.event_name,row.group_name ?? '',row.participant_name,
        csvAmount(row.price_cents),csvAmount(row.confirmed_cents),csvAmount(row.pending_cents),
        csvAmount(row.balance_cents),csvAmount(row.excess_cents),states[row.payment_state],
      ]);
      if (data.length<csvPageSize) break;
      cursor = data[data.length-1].registration_id;
    }
    return rows;
  }

  async function exportConfirmed() {
    const rows = [['Organização','Evento','Igreja ou grupo','Participante','Data do pagamento','Meio de pagamento','Confirmado (R$)']];
    const fields = filteredScope();
    let cursor = '';
    while (true) {
      let query = api.from('confirmed_payment_report_rows').select('*').match(fields).order('submission_id').limit(csvPageSize);
      if (cursor) query = query.gt('submission_id',cursor);
      if (from) query = query.gte('paid_on',from);
      if (to) query = query.lte('paid_on',to);
      const {data,error} = await query.returns<Confirmed[]>();
      if (error) throw Error();
      for (const row of data) rows.push([
        row.organization_name,row.event_name,row.group_name ?? '',row.participant_name,dateLabel(row.paid_on),
        methods[row.method] ?? row.method,csvAmount(row.amount_cents),
      ]);
      if (data.length<csvPageSize) break;
      cursor = data[data.length-1].submission_id;
    }
    return rows;
  }

  async function exportReport(type:'registrations'|'payments') {
    if (exporting) return;
    if (type==='payments' && from && to && from>to) {
      setExportStatus('A data inicial deve vir antes da data final ou ser igual a ela.');
      return;
    }
    setExporting(true);
    setExportStatus('');
    try {
      const rows = type==='registrations' ? await exportRegistrations() : await exportConfirmed();
      if (rows.length===1) {setExportStatus('Nenhum registro para exportar com esses filtros.');return;}
      downloadCsv(type==='registrations' ? 'inscricoes-evento-em-dia.csv' : 'pagamentos-confirmados-evento-em-dia.csv',rows);
      setExportStatus('CSV gerado.');
    } catch {
      setExportStatus('Não foi possível gerar o CSV. Tente novamente.');
    } finally {
      setExporting(false);
    }
  }

  const organizations = options(scope,'organization_id','organization_name');
  const events = options(scope.filter(row=>!organization || row.organization_id===organization),'event_id','event_name');
  const groups = options(scope.filter(row=>(!organization || row.organization_id===organization) &&
    (!scopedEvent || row.event_id===scopedEvent) && (!leaderGroupIds || (row.group_id && leaderGroupIds.includes(row.group_id)))),'group_id','group_name');

  return <div className="catalog" id="dashboard-financial-report" tabIndex={-1}>
    <h2>Painel financeiro</h2>
    <div className="catalog-grid report-filters">
      {!scopeEventId && <><label>Organização<select value={organization} onChange={change=>{
        setOrganization(change.target.value);setEvent('');setGroup('');setPage(0);
      }}><option value="">Todas as permitidas</option>
        {organizations.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
      <label>Evento<select value={event} onChange={change=>{
        setEvent(change.target.value);setGroup('');setPage(0);
      }}><option value="">Todos os permitidos</option>
        {events.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label></>}
      <label>Igreja ou grupo<select value={scopedGroup} onChange={change=>{
        setGroup(change.target.value);setPage(0);
      }}>{!leaderGroupIds && <option value="">Todos os permitidos</option>}
        {groups.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
      <label>Situação da inscrição<select value={state} onChange={change=>{
        setState(change.target.value);setPage(0);
      }}><option value="">Todas</option>
        {Object.entries(states).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
    </div>
    <button type="button" className="secondary" onClick={()=>setVersion(v=>v+1)}>Atualizar painel</button>
    {scopeError && <p role="alert">Não foi possível carregar as opções de filtro.</p>}
    {reportError && <p role="alert">Não foi possível carregar o painel financeiro.</p>}
    {loading ? <p role="status">Carregando o financeiro…</p> : summary && <>
      <dl className="balance-summary">
        <div><dt>Total previsto</dt><dd>{formatted(expectedCents(summary))}</dd></div>
        <div><dt>Inscrições</dt><dd>{summary.total.toLocaleString('pt-BR')}</dd></div>
        <div><dt>Confirmado</dt><dd>{formatted(summary.confirmed_cents)}</dd></div>
        <div><dt>Em conferência</dt><dd>{formatted(summary.pending_cents)}</dd></div>
        <div><dt>Em aberto</dt><dd>{formatted(summary.balance_cents)}</dd></div>
        {summary.excess_cents > 0 && <div><dt>Excedente</dt><dd>{formatted(summary.excess_cents)}</dd></div>}
      </dl>
      {summary.total>0 ? <>
        <div className="report-table" tabIndex={0} role="region" aria-label="Tabela de inscrições financeiras">
          <table>
            <caption>Inscrições filtradas</caption>
            <thead><tr><th scope="col">Participante</th><th scope="col">Evento e grupo</th>
              <th scope="col">Confirmado</th><th scope="col">Em conferência</th><th scope="col">Em aberto</th>
              <th scope="col">Situação</th></tr></thead>
            <tbody>{summary.rows.map(row=><tr key={row.registration_id}>
              <th scope="row">{row.participant_name}</th><td>{row.event_name}<br />{row.group_name}</td>
              <td data-label="Confirmado">{formatted(row.confirmed_cents)}</td><td data-label="Em conferência">{formatted(row.pending_cents)}</td>
              <td data-label="Em aberto">{formatted(row.balance_cents)}</td><td data-label="Situação">{states[row.payment_state]}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {summary.total>pageSize && <div className="payment-actions">
          <button className="secondary" disabled={page===0} onClick={()=>setPage(v=>v-1)}>Anterior</button>
          <span>Página {page+1} de {Math.ceil(summary.total/pageSize)}</span>
          <button className="secondary" disabled={(page+1)*pageSize>=summary.total} onClick={()=>setPage(v=>v+1)}>Próxima</button>
        </div>}
      </> : <p>Nenhuma inscrição corresponde aos filtros.</p>}
    </>}
    <h3>Exportar relatórios</h3>
    <button type="button" className="secondary" disabled={exporting} onClick={()=>void exportReport('registrations')}>Baixar CSV de inscrições</button>
    <div className="report-dates">
      <h4>Pagamentos confirmados por data do pagamento</h4>
      <p>Usa os filtros de organização, evento e grupo.</p>
      <div className="catalog-grid report-filters">
        <label>Data inicial<input type="date" value={from} onChange={e=>setFrom(e.target.value)} /></label>
        <label>Data final<input type="date" value={to} onChange={e=>setTo(e.target.value)} /></label>
      </div>
      <button type="button" className="secondary" disabled={exporting} onClick={()=>void exportReport('payments')}>Baixar CSV de pagamentos confirmados</button>
    </div>
    <p role="status">{exporting ? 'Gerando CSV…' : exportStatus}</p>
  </div>;
}
