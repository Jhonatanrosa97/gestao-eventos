import { useEffect, useState, type FormEvent } from 'react';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { currency, parsePrice } from './money';

const tokenKey = 'evento-em-dia.invitation';
type Organization = {id: string; name: string};
type Group = {
  id: string; name: string;
  event: {name: string; organization_id: string; default_price_cents: number} | null;
};
type Registration = {id: string; price_cents: number; profile: {display_name: string} | null};

export function currentInvitation() {
  const fragment = new URLSearchParams(location.hash.slice(1)).get('convite');
  if (fragment && /^[a-f0-9]{64}$/.test(fragment)) {
    sessionStorage.setItem(tokenKey, fragment);
    history.replaceState(null, '', location.pathname + location.search);
  }
  return sessionStorage.getItem(tokenKey);
}

export function InvitationAcceptance({api, token, session, onExit}: {
  api: SupabaseClient; token: string; session: Session | null; onExit: (accepted: boolean) => void;
}) {
  const [signup, setSignup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  function exit(accepted: boolean) {
    sessionStorage.removeItem(tokenKey);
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
          emailRedirectTo: new URL(location.pathname, location.origin).href,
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

export function Invitations({api, organizations, leaderGroupIds, catalogRevision}: {
  api: SupabaseClient; organizations: Organization[]; leaderGroupIds: string[]; catalogRevision: number;
}) {
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupId, setGroupId] = useState('');
  const [price, setPrice] = useState('');
  const [kind, setKind] = useState<'participant' | 'leader'>('participant');
  const [registrations, setRegistrations] = useState<Registration[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [loadError, setLoadError] = useState('');
  const [link, setLink] = useState('');
  const [revision, setRevision] = useState(0);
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
          .select('id,name,event:events(name,organization_id,default_price_cents)').order('name').returns<Group[]>();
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
        const {data,error} = await api.from('registrations').select('id,price_cents,profile:profiles(display_name)')
          .eq('group_id',groupId).returns<Registration[]>();
        if (error) throw error;
        if (current) setRegistrations(data);
      } catch {
        if (current) setLoadError('Não foi possível consultar as inscrições do grupo.');
      }
    }
    void loadRegistrations();
    return () => { current = false; };
  }, [api, groupId, revision]);

  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const group = groups.find(item => item.id === groupId);
    const cents = kind === 'participant' ? parsePrice(price) : null;
    if (kind === 'participant' && (!group?.event || cents === null)) {
      setStatus('Selecione o grupo e informe um valor individual válido.');
      return;
    }
    setBusy(true);
    setLink('');
    setStatus('');
    try {
      const {data,error} = await api.rpc('create_invitation',{
        p_email:String(fields.get('email')),
        p_name:String(fields.get('name')),
        p_organization_id:kind === 'leader' ? fields.get('organization') : group?.event?.organization_id,
        p_group_id:kind === 'leader' ? null : groupId,
        p_price_cents:cents,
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

  return <div className="catalog">
    <h2>Convites e inscrições</h2>
    {loadError && <p role="alert">{loadError}</p>}
    {organizations.length > 0 && <label>Tipo de convite<select value={kind} disabled={busy} onChange={event=>{
      setKind(event.target.value === 'leader' ? 'leader' : 'participant'); setLink(''); setStatus('');
    }}><option value="participant">Participante</option><option value="leader">Líder</option></select></label>}
    <form key={kind} onSubmit={issue}>
      {kind === 'leader' ? <label>Organização<select name="organization" required>
        {organizations.map(org=><option key={org.id} value={org.id}>{org.name}</option>)}
      </select></label> : <>
        <label>Grupo e evento<select name="group" required value={groupId} onChange={event=>{
          const selected = groups.find(item=>item.id===event.target.value);
          setGroupId(event.target.value);
          setRegistrations(null);
          setPrice(selected?.event ? (selected.event.default_price_cents/100).toFixed(2).replace('.',',') : '');
        }}><option value="" disabled>Selecione um grupo</option>
          {groups.map(group=><option key={group.id} value={group.id}>{group.name} · {group.event?.name}</option>)}
        </select></label>
        <label>Valor individual da inscrição (R$)<input name="price" inputMode="decimal" value={price}
          onChange={event=>setPrice(event.target.value)} required /></label>
      </>}
      <label>Nome<input name="name" maxLength={120} required /></label>
      <label>E-mail<input name="email" type="email" maxLength={254} required /></label>
      <button disabled={busy || (kind === 'participant' && !groups.length)}>Gerar convite</button>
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
        {row.profile?.display_name ?? 'Participante'} · {currency.format(row.price_cents/100)}
      </li>)}</ul> : <p>{registrations ? 'Nenhuma inscrição neste grupo.' : 'Carregando inscrições…'}</p>}
    </div>}
  </div>;
}
