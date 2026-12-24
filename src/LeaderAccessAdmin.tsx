import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AccessRequestState } from './LeaderAccess';

type Church={id:string;name:string};
type Leader={id:string;church_id:string;full_name:string;user_id:string|null;active:boolean};
type History={action:AccessRequestState;actor:string;at:string;church:string|null};
type AccessRequest={
  user_id:string;requested_church_id:string;church_name:string;full_name:string;display_name:string|null;
  phone:string;notes:string|null;email:string;email_confirmed:boolean;status:AccessRequestState;created_at:string;history:History[];
};
const statusLabel:Record<AccessRequestState,string>={pending:'Pendente',approved:'Aprovado',rejected:'Rejeitado',revoked:'Revogado'};
const date=(value:string)=>new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeStyle:'short',timeZone:'America/Sao_Paulo'}).format(new Date(value));

export type AccessOverview = {pending:number|null; churches:number|null};

export function LeaderAccessAdmin({api,onOverview}:{api:SupabaseClient;onOverview:(overview:AccessOverview)=>void}) {
  const [requests,setRequests]=useState<AccessRequest[]|null>(null);
  const [churches,setChurches]=useState<Church[]>([]);
  const [leaders,setLeaders]=useState<Leader[]>([]);
  const [revision,setRevision]=useState(0);
  const [busy,setBusy]=useState(false);
  const [status,setStatus]=useState('');
  const [loadError,setLoadError]=useState(false);

  useEffect(()=>{
    let current=true;
    async function load() {
      setLoadError(false);
      try {
        const [requests,churches,leaders]=await Promise.all([
          api.rpc('read_leader_access_requests').overrideTypes<AccessRequest[], { merge: false }>(),
          api.rpc('list_leader_access_churches').overrideTypes<Church[], { merge: false }>(),
          api.from('congregation_leaders').select('id,church_id,full_name,user_id,active').order('full_name').returns<Leader[]>(),
        ]);
        if (requests.error || churches.error || leaders.error) throw Error();
        if (current) {
          const queue = Array.isArray(requests.data) ? requests.data : [];
          const directory = Array.isArray(churches.data) ? churches.data : [];
          setRequests(queue);
          setChurches(directory);
          onOverview({pending:queue.filter(request=>request.status==='pending').length, churches:directory.length});
          setLeaders(leaders.data);
        }
      } catch {
        if (current) {
          setLoadError(true);
          onOverview({pending:null, churches:null});
        }
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,onOverview,revision]);

  async function decide(event:FormEvent<HTMLFormElement>,request:AccessRequest) {
    event.preventDefault();
    if (busy) return;
    const action=(event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
    if (action!=='approved' && action!=='rejected' && action!=='revoked') return;
    const fields=new FormData(event.currentTarget);
    const church=fields.get('church');
    const entry=fields.get('entry');
    if (action==='approved' && (!church || !entry)) {
      setStatus('Escolha a congregação e o cadastro de líder para aprovar.');
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      const {error}=await api.rpc('decide_leader_access_request',{
        p_user_id:request.user_id,p_action:action,p_church_id:action==='approved'?church:null,
        p_directory_leader_id:action==='approved' && entry!=='new'?entry:null,
      });
      if (error) throw error;
      setStatus('Decisão registrada.');
      setRevision(value=>value+1);
    } catch {
      setStatus('Não foi possível registrar a decisão. Confira se a conta e o vínculo ainda estão disponíveis.');
    } finally { setBusy(false); }
  }

  return <section className="admin-area" id="dashboard-leader-requests" tabIndex={-1} aria-labelledby="access-requests-title">
    <div className="app-section-heading">
      <h2 id="access-requests-title">Solicitações de acesso</h2>
      <button type="button" className="secondary" disabled={busy} onClick={()=>setRevision(value=>value+1)}>
        {loadError ? 'Tentar novamente' : 'Atualizar solicitações'}
      </button>
    </div>
    {loadError ? <p className="app-feedback" role="alert">Não foi possível consultar as solicitações.</p> : requests===null ?
      <p className="app-feedback" role="status">Carregando solicitações…</p> : requests.length===0 ?
      <div className="app-empty">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-4M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0m4-4a4 4 0 0 1 0 8" />
        </svg>
        <h3>Nenhuma solicitação na fila</h3>
        <p>Os pedidos enviados pelos líderes aparecerão aqui.</p>
      </div> :
      requests.map(request=><RequestRow key={request.user_id} request={request} churches={churches}
        leaders={leaders} busy={busy} onDecide={event=>void decide(event,request)} />)}
    <p className="app-feedback" role="status">{status}</p>
    {leaders.length>0 && <details className="admin-active-leaders">
      <summary>Líderes ativos por congregação</summary>
      <ul>{churches.map(church=>{
        const active=leaders.filter(leader=>leader.church_id===church.id && leader.active && leader.user_id);
        return <li key={church.id}><strong>{church.name}</strong> · {active.length ? active.map(leader=>leader.full_name).join(', ') : 'Aguardando ativação'}</li>;
      })}</ul>
    </details>}
  </section>;
}

function RequestRow({request,churches,leaders,busy,onDecide}:{
  request:AccessRequest;churches:Church[];leaders:Leader[];busy:boolean;onDecide:(event:FormEvent<HTMLFormElement>)=>void;
}) {
  const [church,setChurch]=useState(request.requested_church_id);
  const [entry,setEntry]=useState('');
  const [revoke,setRevoke]=useState(false);
  const entries=leaders.filter(leader=>leader.church_id===church && leader.active && (!leader.user_id || leader.user_id===request.user_id));
  return <details className="payment-card">
    <summary><strong>{request.full_name}</strong> · {request.church_name} · {statusLabel[request.status]}</summary>
    <p>{request.email} · {request.email_confirmed?'E-mail confirmado':'E-mail pendente'}</p>
    <p>WhatsApp {request.phone} · {date(request.created_at)}</p>
    {request.display_name && <p>Nome de exibição {request.display_name}</p>}
    {request.notes && <p>{request.notes}</p>}
    {request.status==='pending' && <form onSubmit={onDecide}>
      <label>Congregação aprovada<select name="church" value={church} onChange={event=>{setChurch(event.target.value);setEntry('');}} required>
        {churches.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <label>Cadastro de líder<select name="entry" value={entry} onChange={event=>setEntry(event.target.value)} required>
        <option value="">Selecione um cadastro</option>
        {entries.map(item=><option key={item.id} value={item.id}>{item.full_name}</option>)}
        <option value="new">Adicionar novo responsável nesta congregação</option>
      </select></label>
      <div className="payment-actions">
        <button value="approved" disabled={busy || !request.email_confirmed}>Aprovar</button>
        <button value="rejected" className="secondary" formNoValidate disabled={busy}>Rejeitar</button>
      </div>
    </form>}
    {request.status==='approved' && <form onSubmit={onDecide}>
      <label className="check-option"><input type="checkbox" checked={revoke} onChange={event=>setRevoke(event.target.checked)} /> Confirmo a revogação do acesso desta conta</label>
      <button value="revoked" className="secondary" disabled={busy || !revoke}>Revogar acesso</button>
    </form>}
    {request.history.length>0 && <ul aria-label="Histórico da solicitação">{request.history.map((entry,index)=><li key={index}>
      {statusLabel[entry.action]} · {entry.actor} · {entry.church} · {date(entry.at)}
    </li>)}</ul>}
  </details>;
}
