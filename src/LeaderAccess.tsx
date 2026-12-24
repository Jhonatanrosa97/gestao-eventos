import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import './leader-entry.css';

type Church = {id:string;name:string};
export type AccessRequestState = 'pending'|'approved'|'rejected'|'revoked';
export type OwnAccessRequest = {status:AccessRequestState;church_name:string};
export const leaderRequestMeta = 'leader_access_application';

const titles:Record<AccessRequestState,string> = {
  pending:'Solicitação em análise', approved:'Acesso aprovado', rejected:'Solicitação rejeitada', revoked:'Acesso revogado',
};
const messages:Record<AccessRequestState,string> = {
  pending:'Após a aprovação pela administração, você poderá usar o painel da sua congregação.',
  approved:'Seu vínculo foi aprovado. Abra o painel do retiro para consultar seu grupo.',
  rejected:'Fale com a administração do retiro se precisar corrigir sua solicitação.',
  revoked:'Fale com a administração do retiro para esclarecer sua situação.',
};

export function LeaderAccessStatus({request,checking,stillPending,canRetry,groupAvailable,onRefresh}:{
  request:OwnAccessRequest;checking:boolean;stillPending:boolean;canRetry:boolean;groupAvailable:boolean;onRefresh:()=>void;
}) {
  return <div className="catalog">
    <h2>{titles[request.status]}</h2>
    <p><strong>{request.church_name}</strong></p>
    <p>{request.status==='approved' && !groupAvailable
      ? 'Seu vínculo foi aprovado. O painel do grupo ficará disponível quando o grupo do retiro for liberado.'
      : messages[request.status]}</p>
    {(request.status==='pending' || checking || canRetry) && <button type="button" className="secondary"
      disabled={checking} onClick={onRefresh}>{checking ? 'Consultando situação…' : 'Atualizar situação'}</button>}
    <p role="status">{checking ? 'Consultando sua solicitação…' : stillPending && request.status==='pending'
      ? 'Sua solicitação ainda está aguardando aprovação.' : ''}</p>
  </div>;
}

export function LeaderEntryNavigation({loginPath,signupPath,requestPath,selected}:{
  loginPath:string;signupPath:string;requestPath:string;selected:'login'|'signup'|'request';
}) {
  return <nav className="leader-entry-options" aria-label="Opções de acesso">
    <a href={loginPath} aria-current={selected==='login' ? 'page' : undefined}>Entrar</a>
    <a href={signupPath} aria-current={selected==='signup' ? 'page' : undefined}>Primeiro acesso</a>
    <a href={requestPath} aria-current={selected==='request' ? 'page' : undefined}>Solicitar acesso</a>
  </nav>;
}

export function LeaderAccessRequest({api,name,onSubmitted}:{
  api:SupabaseClient;name:string;onSubmitted:(request:OwnAccessRequest)=>void;
}) {
  const [churches,setChurches]=useState<Church[]>([]);
  const [loading,setLoading]=useState(true);
  const [loadError,setLoadError]=useState(false);
  const [retry,setRetry]=useState(0);
  const [busy,setBusy]=useState(false);
  const [status,setStatus]=useState('');

  useEffect(()=>{
    let current=true;
    async function load() {
      setLoading(true);
      setLoadError(false);
      try {
        const {data,error}=await api.rpc('list_leader_access_churches').overrideTypes<Church[], { merge: false }>();
        if (error || !data) throw Error();
        if (current) setChurches(Array.isArray(data) ? data : []);
      } catch {
        if (current) setLoadError(true);
      } finally {
        if (current) setLoading(false);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,retry]);

  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || loading) return;
    const fields=new FormData(event.currentTarget);
    const value=(key:string)=>String(fields.get(key) ?? '').trim();
    const phone=value('phone').replace(/[ .()-]/g,'');
    if (!/^\+?[0-9]{10,15}$/.test(phone)) {
      setStatus('Informe um WhatsApp válido com DDD.');
      return;
    }
    const churchId = value('church');
    if (!churches.some(church => church.id === churchId)) {
      setStatus('Selecione uma congregação disponível.');
      return;
    }
    if (name.trim().length < 2 || name.trim().length > 120) {
      setStatus('Confira seu nome completo com a organização antes de solicitar acesso.');
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      const {error}=await api.rpc('submit_leader_access_request',{
        p_church_id:churchId,p_full_name:name.trim(),p_display_name:value('displayName'),p_phone:phone,p_notes:value('notes'),
      });
      if (error) {
        setStatus(error.code==='42501' ? 'Confira se o e-mail está confirmado e se a conta está ativa.'
          : error.code==='22023' ? 'Confira o WhatsApp e selecione uma congregação disponível.'
          : 'Não foi possível enviar a solicitação. Tente novamente.');
        return;
      }
      const request=await api.rpc('read_my_leader_access_request').maybeSingle<OwnAccessRequest>();
      if (request.error || !request.data) {
        setStatus('A solicitação foi recebida. Atualize a página para consultar a situação.');
      } else onSubmitted(request.data);
    } catch {
      setStatus('Falha ao enviar. Confira a conexão e tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="leader-entry-request">
    <p>Escolha sua congregação. O acesso será liberado após a aprovação da administração.</p>
    <form onSubmit={submit} aria-busy={busy}>
      <label>Nome completo<input autoComplete="name" value={name} readOnly /></label>
      <label>Congregação<select name="church" defaultValue="" required disabled={loading || loadError}>
        <option value="">{loading?'Carregando congregações…':'Selecione sua congregação'}</option>
        {churches.map(church=><option key={church.id} value={church.id}>{church.name}</option>)}
      </select></label>
      {loadError && <>
        <p className="form-feedback" role="alert">Não foi possível carregar as congregações.</p>
        <button type="button" className="secondary" onClick={()=>setRetry(value=>value+1)}>Tentar novamente</button>
      </>}
      {!loading && !loadError && !churches.length && <p role="status">Nenhuma congregação está disponível para solicitação.</p>}
      <label>WhatsApp com DDD<input name="phone" type="tel" autoComplete="tel" maxLength={25} required /></label>
      <details>
        <summary>Informações opcionais</summary>
        <label>Nome de exibição<input name="displayName" autoComplete="nickname" minLength={2} maxLength={120} /></label>
        <label>Observações para a administração<textarea name="notes" maxLength={500} rows={2} /></label>
      </details>
      <button disabled={busy || loading || !churches.length}>{busy?'Enviando…':'Enviar solicitação'}</button>
    </form>
    <p className="form-feedback" role="status">{status}</p>
  </div>;
}
