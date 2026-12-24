import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { currency, parsePrice } from './money';
import { useEventOperations } from './eventOperations';
import { ManagedParticipantFields, RegistrationContacts, participantFields } from './RetreatContacts';

const tokenKey = 'evento-em-dia.invitation';
type Organization = {id: string; name: string};
type Group = {
  id: string; name: string;
  event: {id:string;status:string;name: string; organization_id: string; default_price_cents: number; participant_portal_key:string|null} | null;
};
type Registration = {id: string; participant_id:string; price_cents: number; profile: {display_name: string;managed_participant?:boolean} | null; declaredAge?:number};

export function currentInvitation() {
  const fragment = new URLSearchParams(location.hash.slice(1)).get('convite');
  if (fragment && /^[a-f0-9]{64}$/.test(fragment)) {
    try {
      sessionStorage.setItem(tokenKey, fragment);
      history.replaceState(null, '', location.pathname + location.search);
    } catch {
      // O convite aberto ainda funciona quando o navegador restringe o armazenamento.
    }
    return fragment;
  }
  try {
    return sessionStorage.getItem(tokenKey);
  } catch {
    return null;
  }
}

export function clearCurrentInvitation() {
  try { sessionStorage.removeItem(tokenKey); } catch { /* Pode estar indisponível no navegador. */ }
  if (new URLSearchParams(location.hash.slice(1)).has('convite')) {
    history.replaceState(null, '', location.pathname + location.search);
  }
}

export function InvitationAcceptance({api, token, session, onExit}: {
  api: SupabaseClient; token: string; session: Session | null; onExit: (accepted: boolean) => void;
}) {
  const [signup, setSignup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  function exit(accepted: boolean) {
    clearCurrentInvitation();
    onExit(accepted);
  }

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get('email')).trim();
    const password = String(form.get('password'));
    setBusy(true);
    setMessage('');
    try {
      if (signup) {
        const {data, error} = await api.auth.signUp({email, password, options: {
          emailRedirectTo: new URL(location.pathname+location.search,location.origin).href,
        }});
        if (error) throw error;
        if (!data.session) setMessage('Se for uma conta nova, confirme seu e-mail e volte a este convite. Se já tiver conta, entre com sua senha.');
      } else {
        const {error} = await api.auth.signInWithPassword({email, password});
        if (error) throw error;
      }
    } catch {
      setMessage(signup ? 'Não foi possível criar a conta. Confira os dados ou tente entrar com uma conta existente.' : 'Não foi possível entrar. Confira o e-mail e a senha.');
    } finally {
      setBusy(false);
    }
  }

  async function accept() {
    setBusy(true);
    setMessage('');
    try {
      const {error} = await api.rpc('accept_invitation',{p_token:token});
      if (error) {
        setMessage(error.code === '23505'
          ? 'Já existe uma inscrição para esta conta no evento. Fale com a organização para ajustar o cadastro.'
          : 'Convite indisponível. Confira se você entrou com o e-mail convidado e se o convite ainda está válido.');
        return;
      }
      exit(true);
    } catch {
      setMessage('Não foi possível aceitar agora. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  return <div>
    {session ? <>
      <p>Você está usando a conta <strong>{session.user.email}</strong>.</p>
      <button disabled={busy} onClick={accept}>Aceitar convite</button>
      <button className="secondary" disabled={busy} onClick={async () => {
        setBusy(true);
        setMessage('');
        try {
          const {error} = await api.auth.signOut({scope:'local'});
          if (error) throw error;
        } catch { setMessage('Não foi possível trocar de conta.'); }
        finally { setBusy(false); }
      }}>Trocar de conta</button>
    </> : <>
      <p>Use o e-mail para o qual o convite foi criado.</p>
      <form key={String(signup)} onSubmit={authenticate}>
        <label>E-mail<input type="email" name="email" autoComplete="username" required /></label>
        <label>Senha<input type="password" name="password" minLength={signup ? 8 : undefined}
          autoComplete={signup ? 'new-password' : 'current-password'} required /></label>
        <button disabled={busy}>{signup ? 'Criar conta' : 'Entrar para aceitar'}</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => {
          setMessage('');
          setSignup(!signup);
        }}>{signup ? 'Já tenho conta' : 'Criar uma conta com este e-mail'}</button>
      </form>
    </>}
    <p role="status">{message}</p>
    <button className="secondary" disabled={busy} onClick={() => exit(false)}>Voltar</button>
  </div>;
}

export function Invitations({api, userId, organizations, leaderGroupIds, catalogRevision, onPriceChanged, paused}: {
  api: SupabaseClient; userId:string; organizations: Organization[]; leaderGroupIds: string[]; catalogRevision: number; onPriceChanged:()=>void; paused:boolean;
}) {
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupId, setGroupId] = useState('');
  const [kind, setKind] = useState<'participant' | 'leader'>('participant');
  const [registrations, setRegistrations] = useState<Registration[] | null>(null);
  const [editingPrice, setEditingPrice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [loadError, setLoadError] = useState('');
  const [link, setLink] = useState('');
  const [revision, setRevision] = useState(0);
  const registrationAttempt = useRef<{id:string;fields:string}|null>(null);
  const selectedEvent = groups.find(group=>group.id===groupId)?.event;
  const mayRegister = leaderGroupIds.includes(groupId);
  const operations=useEventOperations(api,selectedEvent?.id,catalogRevision);
  const mayEdit=Boolean(operations.status?.participant_writes && selectedEvent?.status!=='closed');
  const canEditParticipants = Boolean(selectedEvent && selectedEvent.status!=='closed' && !paused);
  const orgIds = organizations.map(org=>org.id).join(',');
  const assignedIds = leaderGroupIds.join(',');

  useEffect(() => {
    let current = true;
    const organizationIds = orgIds.split(',');
    const assigned = assignedIds.split(',');
    async function loadGroups() {
      setLoadError('');
      try {
        const {data, error} = await api.from('event_groups')
          .select('id,name,event:events(id,name,organization_id,status)').order('name').returns<Group[]>();
        if (error) throw error;
        if (current) setGroups(data.filter(group => group.event &&
          (organizationIds.includes(group.event.organization_id) || assigned.includes(group.id))));
      } catch {
        if (current) setLoadError('Não foi possível carregar os grupos.');
      }
    }
    void loadGroups();
    return () => { current = false; };
  }, [api, orgIds, assignedIds, revision, catalogRevision]);

  useEffect(() => {
    if (!groupId) return;
    let current = true;
    async function loadRegistrations() {
      try {
        const [registrations,ages] = await Promise.all([
          api.from('registrations').select('id,participant_id,price_cents,profile:profiles!registrations_participant_id_fkey(display_name,managed_participant)')
            .eq('group_id',groupId).returns<Registration[]>(),
          api.rpc('read_group_participant_ages',{p_group:groupId}),
        ]);
        if (registrations.error || ages.error || !Array.isArray(ages.data)) throw Error();
        const ageById = new Map<string,number>(ages.data.map(item=>[item.registration_id,item.declared_age]));
        if (current) setRegistrations(registrations.data.map(row=>({...row,declaredAge:ageById.get(row.id)})));
      } catch {
        if (current) setLoadError('Não foi possível consultar as inscrições do grupo.');
      }
    }
    void loadRegistrations();
    return () => { current = false; };
  }, [api, groupId, revision]);

  async function registerParticipant(form:HTMLFormElement, fields:FormData) {
    const args = {p_group_id:groupId,...participantFields(fields)};
    const fingerprint = JSON.stringify(args);
    if (registrationAttempt.current?.fields !== fingerprint) {
      registrationAttempt.current = {id:crypto.randomUUID(),fields:fingerprint};
    }
    setBusy(true);
    setStatus('');
    setLink('');
    try {
      const {error} = await api.rpc('register_managed_participant',{p_id:registrationAttempt.current.id,...args});
      if (error) throw error;
      registrationAttempt.current = null;
      form.reset();
      setRevision(value=>value+1);
      onPriceChanged();
      setStatus('Participante cadastrado. Confira os dados na lista do grupo.');
    } catch (error) {
      setStatus(error && typeof error==='object' && 'code' in error && error.code==='PT503'
        ? 'A pausa financeira ainda bloqueia a gravação de participantes.'
        : 'Não foi possível cadastrar. Confira os dados, o grupo e o valor da inscrição. Para repetir, mantenha os mesmos dados.');
    } finally {
      setBusy(false);
    }
  }

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    if (kind==='participant') {
      if (mayRegister && mayEdit && operations.status?.current_lot_ready) await registerParticipant(event.currentTarget,fields);
      return;
    }
    setBusy(true);
    setLink('');
    setStatus('');
    try {
      const {data,error}=await api.rpc('create_invitation',{
        p_email:String(fields.get('email')),p_name:String(fields.get('name')),
        p_organization_id:fields.get('organization'),p_group_id:null,p_price_cents:null,
      });
      if (error) throw error;
      const invite = new URL(location.pathname,location.origin);
      invite.hash = new URLSearchParams({convite:data}).toString();
      setLink(invite.href);
      setStatus('Convite criado. O link vale por 7 dias.');
    } catch {
      setStatus('Não foi possível criar o convite. Confira os dados e as permissões.');
    } finally {
      setBusy(false);
    }
  }

  async function adjustPrice(event:FormEvent<HTMLFormElement>, id:string) {
    event.preventDefault();
    if (busy || !canEditParticipants) return;
    const fields=new FormData(event.currentTarget);
    const cents=parsePrice(String(fields.get('adjustedPrice') ?? ''));
    const reason=String(fields.get('reason') ?? '').trim();
    if (cents===null || !reason) {
      setStatus('Informe um valor válido e a justificativa do ajuste.');
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      const {error}=await api.rpc('change_registration_price',{
        p_registration_id:id,p_price_cents:cents,p_reason:reason,
      });
      if (error) throw error;
      setRegistrations(rows=>rows?.map(row=>row.id===id ? {...row,price_cents:cents} : row) ?? null);
      setEditingPrice(null);
      setRevision(value=>value+1);
      onPriceChanged();
      setStatus('Valor individual atualizado.');
    } catch {
      setStatus('Não foi possível ajustar o valor. Confira a inscrição e seu acesso ao grupo.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="catalog">
    <h2>{organizations.length ? 'Convites e inscrições' : 'Participantes do grupo'}</h2>
    {loadError && <p role="alert">{loadError}</p>}
    {organizations.length > 0 && <label>Tipo de convite<select value={kind} disabled={busy} onChange={event=>{
      setKind(event.target.value === 'leader' ? 'leader' : 'participant'); setLink(''); setStatus(''); setEditingPrice(null);
    }}><option value="participant">Participante</option><option value="leader">Líder</option></select></label>}
    <form key={kind} onSubmit={issue}>
      {kind==='leader' ? <>
        <label>Organização<select name="organization" required>
          {organizations.map(org=><option key={org.id} value={org.id}>{org.name}</option>)}
        </select></label>
        <label>Nome completo<input name="name" minLength={2} maxLength={120} required /></label>
        <label>E-mail<input name="email" type="email" maxLength={254} required /></label>
        <button disabled={busy}>Gerar convite</button>
      </> : <>
        <label>Grupo e evento<select name="group" required value={groupId} onChange={event=>{
          setGroupId(event.target.value);
          setRegistrations(null);
          setEditingPrice(null);
        }}><option value="" disabled>Selecione um grupo</option>
          {groups.map(group=><option key={group.id} value={group.id}>{group.name} · {group.event?.name}</option>)}
        </select></label>
        {selectedEvent?.status==='closed' ? <p>Evento encerrado. As inscrições anteriores ficam disponíveis para consulta.</p>
          : operations.loading ? <p role="status">Verificando a disponibilidade do cadastro…</p>
          : operations.failed ? <p role="alert">Não foi possível consultar a disponibilidade do cadastro.</p>
          : selectedEvent && !mayEdit ? <p role="status">O cadastro interno está suspenso. Os dados existentes ficam disponíveis para consulta.</p>
          : selectedEvent && !operations.status?.current_lot_ready ? <p role="status">O cadastro aguarda um lote vigente no calendário aprovado.</p>
          : selectedEvent && !mayRegister ? <p>Um líder vinculado ao grupo pode cadastrar participantes.</p>
          : selectedEvent && <><ManagedParticipantFields /><button disabled={busy}>Cadastrar participante</button></>}
      </>}
    </form>
    {kind === 'participant' && groups.length === 0 && <p>Associe uma igreja a um evento para ter um grupo disponível.</p>}
    <p role="status">{status}</p>
    {link && <div className="invite-link">
      <label>Link do convite<input readOnly value={link} onFocus={event=>event.currentTarget.select()} /></label>
      <button className="secondary" onClick={async ()=>{
        try {await navigator.clipboard.writeText(link); setStatus('Link copiado. Envie-o à pessoa convidada.');}
        catch {setStatus('Selecione o link para copiar e enviar.');}
      }}>Copiar link</button>
    </div>}
    {kind === 'participant' && groupId && <div>
      <h3>Inscrições do grupo</h3>
      <button className="secondary" onClick={() => setRevision(value => value + 1)}>Atualizar inscrições</button>
      {registrations?.length ? <ul>{registrations.map(row => <li key={row.id}>
        <strong>{row.profile?.display_name ?? 'Participante'} · {currency.format(row.price_cents/100)}</strong>
        {row.declaredAge!==undefined && <span> · {row.declaredAge} {row.declaredAge===1 ? 'ano' : 'anos'}</span>}
        <RegistrationContacts api={api} registrationId={row.id} editor={
          mayEdit && row.profile?.managed_participant && row.declaredAge!==undefined
            ? {name:row.profile.display_name,age:row.declaredAge,onSaved:()=>{setRevision(value=>value+1);onPriceChanged();}}
            : undefined
        } />
        {canEditParticipants && row.participant_id!==userId && editingPrice!==row.id && <div className="payment-actions">
          <button className="secondary" disabled={busy} onClick={()=>{setEditingPrice(row.id);setStatus('');}}>
            Alterar valor individual
          </button>
        </div>}
        {canEditParticipants && editingPrice===row.id && <form className="price-adjustment" onSubmit={event=>void adjustPrice(event,row.id)}>
          <label>Novo valor da inscrição (R$)<input name="adjustedPrice" inputMode="decimal"
            defaultValue={(row.price_cents/100).toFixed(2).replace('.',',')} required /></label>
          <label>Justificativa do ajuste<textarea name="reason" maxLength={500} required /></label>
          <div className="payment-actions">
            <button disabled={busy}>Salvar valor individual</button>
            <button type="button" className="secondary" disabled={busy} onClick={()=>setEditingPrice(null)}>Cancelar</button>
          </div>
        </form>}
      </li>)}</ul> : <p>{registrations ? 'Nenhuma inscrição neste grupo.' : 'Carregando inscrições…'}</p>}
    </div>}
  </div>;
}
