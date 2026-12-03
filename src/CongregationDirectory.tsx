import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

type Leader = {
  id:string; full_name:string; display_name:string | null; user_id:string | null; active:boolean;
};
type Account = {user_id:string;profile:{display_name:string;active:boolean} | null};
type Count = {event_id:string;event_name:string;registration_count:number};
const leaderFields='id,full_name,display_name,user_id,active';

export function CongregationDirectory({api,churchId,organizationId,onChanged}:{
  api:SupabaseClient;churchId:string;organizationId:string;onChanged:()=>void;
}) {
  const [entries,setEntries] = useState<Leader[]>([]);
  const [accounts,setAccounts] = useState<Account[]>([]);
  const [counts,setCounts] = useState<Count[]>([]);
  const [editing,setEditing] = useState<Leader | null>(null);
  const [busy,setBusy] = useState(false);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState(false);
  const [revision,setRevision] = useState(0);
  const [formVersion,setFormVersion] = useState(0);
  const [status,setStatus] = useState('');

  useEffect(()=>{
    let current=true;
    async function load(){
      setLoading(true);
      setError(false);
      try {
        const [leaders,roster,enrollments] = await Promise.all([
          api.from('congregation_leaders').select(leaderFields).eq('church_id',churchId)
            .order('full_name').returns<Leader[]>(),
          api.from('organization_leaders').select('user_id,profile:profiles(display_name,active)')
            .eq('organization_id',organizationId).returns<Account[]>(),
          api.from('congregation_event_counts').select('event_id,event_name,registration_count')
            .eq('church_id',churchId).order('event_name').returns<Count[]>(),
        ]);
        if (leaders.error || roster.error || enrollments.error) throw Error();
        if (current) {setEntries(leaders.data);setAccounts(roster.data);setCounts(enrollments.data);}
      } catch {
        if (current) setError(true);
      } finally {
        if (current) setLoading(false);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,churchId,organizationId,revision]);

  async function save(event:FormEvent<HTMLFormElement>){
    event.preventDefault();
    if (busy || loading) return;
    const fields=new FormData(event.currentTarget);
    const full_name=String(fields.get('name') ?? '').trim();
    if (!full_name) {setStatus('Informe o nome do líder.');return;}
    const values={
      full_name,
      display_name:String(fields.get('display') ?? '').trim() || null,
      user_id:String(fields.get('account') ?? '') || null,
      active:fields.has('active'),
    };
    setBusy(true);
    setStatus('');
    try {
      const query=api.from('congregation_leaders');
      const change=editing ? query.update(values).eq('id',editing.id).eq('church_id',churchId)
        : query.insert({...values,church_id:churchId,organization_id:organizationId});
      const {error}=await change.select('id').single();
      if (error?.code==='23505') {setStatus('Essa conta já está vinculada a outro cadastro desta congregação.');return;}
      if (error) throw error;
      setEditing(null);
      setFormVersion(value=>value+1);
      setRevision(value=>value+1);
      onChanged();
      setStatus('Cadastro do líder salvo.');
    } catch {
      setStatus('Não foi possível salvar o cadastro do líder.');
    } finally {
      setBusy(false);
    }
  }

  const available=accounts.filter(account=>account.profile?.active ||
    (account.user_id===editing?.user_id && account.profile));
  return <div className="congregation-details">
    <h4>Líderes responsáveis</h4>
    {error && <p role="alert">Não foi possível carregar os detalhes. <button type="button" onClick={()=>setRevision(v=>v+1)}>Tentar novamente</button></p>}
    {loading && <p role="status">Carregando detalhes…</p>}
    {!loading && !error && <>
      {entries.length ? <ul>{entries.map(leader=><li key={leader.id}>
        <span>{leader.full_name}{leader.display_name ? ' (' + leader.display_name + ')' : ''}
          <small>{leader.active ? 'Ativo' : 'Inativo'} · {leader.user_id ? 'Conta vinculada' : 'Sem conta vinculada'}</small>
        </span>
        <button type="button" className="secondary" disabled={busy} onClick={()=>setEditing(leader)}
          aria-label={'Editar líder ' + leader.full_name}>Editar</button>
      </li>)}</ul> : <p>Nenhum líder cadastrado.</p>}
      <form key={editing?.id ?? formVersion} onSubmit={save}>
        <label>Nome completo<input name="name" maxLength={120} defaultValue={editing?.full_name} required /></label>
        <label>Nome de exibição (opcional)<input name="display" maxLength={120} defaultValue={editing?.display_name ?? ''} /></label>
        <label>Conta de líder já convidada<select name="account" defaultValue={editing?.user_id ?? ''}>
          <option value="">Sem conta vinculada</option>
          {available.map(account=><option key={account.user_id} value={account.user_id}>
            {account.profile?.display_name}{account.profile?.active ? '' : ' (bloqueada)'}
          </option>)}
        </select></label>
        <p>Para liberar o acesso, vincule a conta que aceitou um convite de líder e atribua o evento em Vínculos de líderes.</p>
        <label className="check-option"><input type="checkbox" name="active" defaultChecked={editing?.active ?? true} /> Líder ativo</label>
        <button disabled={busy}>{editing ? 'Salvar líder' : 'Cadastrar líder'}</button>
        {editing && <button type="button" className="secondary" disabled={busy} onClick={()=>setEditing(null)}>Cancelar edição do líder</button>}
      </form>
      <h4>Inscrições por evento</h4>
      {counts.length ? <ul>{counts.map(count=><li key={count.event_id}>
        {count.event_name} · {count.registration_count.toLocaleString('pt-BR')} inscrições
      </li>)}</ul> : <p>Nenhum evento vinculado a esta congregação.</p>}
    </>}
    <p role="status">{status}</p>
  </div>;
}
