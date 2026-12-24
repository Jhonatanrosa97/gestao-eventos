import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

type Contact = {phone:string; city:string; state_code:string; display_name:string};
const states = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');

export function LeaderContact({api,email}:{api:SupabaseClient;email?:string}) {
  const [contact,setContact] = useState<Contact | null>(null);
  const [retry,setRetry] = useState(0);
  const [status,setStatus] = useState('');
  const [loadError,setLoadError] = useState(false);
  const [busy,setBusy] = useState(false);

  useEffect(()=>{
    let current = true;
    async function load() {
      setLoadError(false);
      try {
        const [contact,name] = await Promise.all([
          api.rpc('read_my_leader_contact').maybeSingle<Omit<Contact,'display_name'>>(),api.rpc('read_my_leader_name'),
        ]);
        if (contact.error || name.error) throw Error();
        if (current) setContact({...contact.data ?? {phone:'',city:'',state_code:''},display_name:String(name.data ?? '')});
      } catch {
        if (current) setLoadError(true);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,retry]);

  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setStatus('');
    try {
      const {error} = await api.rpc('save_my_leader_contact',{
        p_phone:String(fields.get('phone')),p_city:String(fields.get('city')),p_state_code:String(fields.get('state')),
      });
      if (error) throw error;
      const {error:nameError} = await api.rpc('save_my_leader_name',{p_display_name:String(fields.get('displayName'))});
      if (nameError) {
        setStatus('Contato salvo. Não foi possível atualizar o nome de exibição.');
        return;
      }
      setStatus('Dados do líder salvos.');
    } catch {
      setStatus('Não foi possível salvar. Confira o telefone com DDD, a cidade e o estado.');
    } finally {
      setBusy(false);
    }
  }

  return <details className="catalog" open={contact ? !contact.phone : undefined}>
    <summary>Meu cadastro de líder</summary>
    {email && <p>E-mail de acesso <strong>{email}</strong></p>}
    {loadError ? <button type="button" className="secondary" onClick={()=>setRetry(value=>value+1)}>Tentar carregar meus dados novamente</button> :
      contact ? <form onSubmit={save}>
        <div className="catalog-grid">
          <label>Nome de exibição<input name="displayName" minLength={2} maxLength={120} defaultValue={contact.display_name} required /></label>
          <label>WhatsApp com DDD<input name="phone" type="tel" autoComplete="tel" defaultValue={contact.phone} maxLength={25} required /></label>
          <label>Cidade<input name="city" autoComplete="address-level2" defaultValue={contact.city} minLength={2} maxLength={100} required /></label>
          <label>Estado<select name="state" autoComplete="address-level1" defaultValue={contact.state_code} required>
            <option value="">Selecione a UF</option>
            {states.map(state=><option key={state}>{state}</option>)}
          </select></label>
        </div>
        <button disabled={busy}>{busy ? 'Salvando…' : 'Salvar meus dados'}</button>
        <p role="status">{status}</p>
      </form> : <p role="status">Carregando seus dados…</p>}
  </details>;
}
