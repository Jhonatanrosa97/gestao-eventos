import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

type Option = { id: string; name: string };
type Church = Option & {active:boolean};
type Authorization = {church_id:string;user_id:string};
type Leader = { user_id: string; profile: { display_name: string; active: boolean } | null };
type AssignmentEvent = Option & { event_groups: {
  id: string;
  church_id: string | null;
  name: string;
  group_leaders: { user_id: string }[];
}[] };

export function LeaderAssignments({api, organizationId, churches, events, revision, restricted, onChange}: {
  api: SupabaseClient; organizationId: string; churches: Church[]; events: Option[]; revision: number; restricted:boolean;onChange: () => void;
}) {
  const [saved, setSaved] = useState<{roster: Leader[]; events: AssignmentEvent[]; authorized:Authorization[]} | null>(null);
  const [churchId,setChurchId] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState('');
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    async function load() {
      setLoadError(false);
      try {
        const [leaders, assignments, authorized] = await Promise.all([
          api.from('organization_leaders').select('user_id,profile:profiles(display_name,active)')
            .eq('organization_id', organizationId).returns<Leader[]>(),
          api.from('events').select('id,name,event_groups(id,church_id,name,group_leaders(user_id))')
            .eq('organization_id', organizationId).order('name').returns<AssignmentEvent[]>(),
          restricted ? api.from('congregation_leaders').select('church_id,user_id').eq('organization_id',organizationId)
            .eq('active',true).not('user_id','is',null).returns<Authorization[]>() : {data:[],error:null},
        ]);
        if (leaders.error || assignments.error || authorized.error) throw Error();
        if (current) setSaved({roster: leaders.data, events: assignments.data, authorized:authorized.data});
      } catch {
        if (current) setLoadError(true);
      }
    }
    void load();
    return () => { current = false; };
  }, [api, organizationId, revision, refresh, restricted]);

  async function changeAssignment(eventId: string, churchId: string, leaderId: string, assign: boolean) {
    if (busy) return;
    setBusy(true);
    setStatus('');
    try {
      const {error} = await api.rpc('set_church_leader', {
        p_event_id: eventId, p_church_id: churchId, p_leader_id: leaderId, p_assign: assign,
      });
      if (error) throw Error();
      setStatus(assign ? 'Vínculo salvo.' : 'Vínculo removido.');
      setRefresh(value => value + 1);
      onChange();
    } catch {
      setStatus('Não foi possível salvar a alteração. Confira a organização e se o líder está ativo.');
    } finally {
      setBusy(false);
    }
  }

  function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void changeAssignment(String(form.get('event')), String(form.get('church')), String(form.get('leader')), true);
  }

  if (loadError) return <div className="catalog">
    <h3>Vínculos de líderes</h3>
    <p role="alert">Não foi possível consultar os vínculos.</p>
    <button className="secondary" onClick={() => setRefresh(value => value + 1)}>Tentar novamente</button>
  </div>;
  if (!saved) return <p role="status">Carregando vínculos de líderes…</p>;

  const activeChurches = churches.filter(item=>item.active);
  const congregationAccounts = new Set(saved.authorized.filter(entry=>entry.church_id===churchId).map(entry=>entry.user_id));
  const eligible = saved.roster.filter(item => item.profile?.active && (!restricted || congregationAccounts.has(item.user_id)))
    .sort((a, b) => (a.profile?.display_name ?? '').localeCompare(b.profile?.display_name ?? '', 'pt-BR'));
  const linked = saved.events.flatMap(event => event.event_groups.flatMap(group =>
    group.group_leaders.map(leader => ({event, group, leaderId: leader.user_id})),
  ));

  return <div className="catalog">
    <h3>Vínculos de líderes</h3>
    {events.length>0 && activeChurches.length>0 ? <form onSubmit={assign}>
      <label>Evento<select name="event" required defaultValue="">
        <option value="" disabled>Selecione um evento</option>
        {events.map(event => <option key={event.id} value={event.id}>{event.name}</option>)}
      </select></label>
      <label>Congregação<select name="church" required value={churchId} onChange={event=>setChurchId(event.target.value)}>
        <option value="" disabled>Selecione uma congregação</option>
        {activeChurches.map(church => <option key={church.id} value={church.id}>{church.name}</option>)}
      </select></label>
      <label>Líder<select key={churchId} name="leader" required defaultValue="" disabled={!eligible.length}>
        <option value="" disabled>Selecione um líder</option>
        {eligible.map(leader => <option key={leader.user_id} value={leader.user_id}>{leader.profile?.display_name}</option>)}
      </select></label>
      {churchId && !eligible.length && <p>Vincule uma conta de líder ativa no cadastro desta congregação.</p>}
      <button disabled={busy || !eligible.length}>Vincular líder</button>
    </form> : <p>Cadastre uma congregação ativa e um evento para criar um vínculo.</p>}
    <p role="status">{status}</p>
    {linked.length ? <ul className="assignments">
      {linked.map(({event, group, leaderId}) => {
        const churchId = group.church_id;
        const name = saved.roster.find(leader => leader.user_id === leaderId)?.profile?.display_name ?? 'Líder';
        const church = churches.find(item => item.id === churchId)?.name ?? group.name;
        return <li key={group.id + leaderId}>
          <span>{name} · {church} · {event.name}</span>
          {churchId && <button className="secondary" disabled={busy}
            aria-label={`Remover vínculo de ${name} em ${church}, ${event.name}`}
            onClick={() => void changeAssignment(event.id, churchId, leaderId, false)}>Remover vínculo</button>}
        </li>;
      })}
    </ul> : <p>Nenhum líder vinculado a um evento nesta organização.</p>}
  </div>;
}
