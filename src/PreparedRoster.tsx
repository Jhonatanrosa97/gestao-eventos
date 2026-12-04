import { useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

type Entry = {church_id:string;church_name:string;leader_name:string;linked:boolean};

export function PreparedRoster({api,eventId}: {api:SupabaseClient;eventId:string}) {
  const [entries,setEntries] = useState<Entry[]|null>(null);
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState(false);
  const churches = new Map<string,Entry[]>();
  for (const entry of entries ?? []) {
    const items = churches.get(entry.church_id) ?? [];
    items.push(entry);
    churches.set(entry.church_id,items);
  }

  async function load() {
    if (loading) return;
    setLoading(true);
    setError(false);
    try {
      const {data,error} = await api.rpc('read_prepared_event_roster',{p_event:eventId});
      if (error || !Array.isArray(data)) throw Error();
      setEntries(data as Entry[]);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  return <div className="congregation-details">
    <h4>Congregações e líderes preparados</h4>
    <button type="button" className="secondary" disabled={loading} onClick={load}>{entries ? 'Atualizar lista' : 'Consultar lista do evento'}</button>
    {error && <p role="alert">Não foi possível consultar a lista.</p>}
    {entries && <>
      <p>{churches.size} congregações · {entries.length} líderes · {entries.filter(item=>item.linked).length} contas vinculadas</p>
      {Array.from(churches,([id,items])=><details key={id}>
        <summary>{items[0].church_name}</summary>
        <ul>{items.map((leader,index)=><li key={index}>{leader.leader_name}{leader.linked ? '' : ' · Conta a vincular'}</li>)}</ul>
      </details>)}
    </>}
  </div>;
}
