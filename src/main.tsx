import { createClient, type Session } from '@supabase/supabase-js';
import { lazy, Suspense, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { currentInvitation, InvitationAcceptance, Invitations } from './Invitations';
import { ManagedPayments, ParticipantPayments, PaymentReview } from './Payments';
import { InstallApp } from './InstallApp';
import './style.css';

const Catalog = lazy(async()=>({default:(await import('./Catalog')).Catalog}));
const FinancialReport = lazy(async()=>({default:(await import('./FinancialReport')).FinancialReport}));

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const client = url && key?.startsWith('sb_publishable_') ? createClient(url, key) : null;
const recoveryUrl = new URL('?recuperar=1', window.location.href);
const isRecoveryPage = new URLSearchParams(location.search).has('recuperar');

type Mode = 'login' | 'request' | 'reset';
type Organization = { id: string; name: string; denomination: {name:string} | null };
type LeaderGroup = {
  group_id: string;
  group: {name: string; church: {name: string} | null; event: {name: string} | null} | null;
};
type OwnedRegistration = {
  id: string;
  group: {name: string; event: {id: string; name: string} | null} | null;
};
type Access = {
  userId: string; name: string; roles: string[]; events: { id: string; name: string }[];
  organizations: Organization[]; leaderGroups: LeaderGroup[]; registrations: OwnedRegistration[];
};

function App() {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [recovered, setRecovered] = useState(false);
  const [mode, setMode] = useState<Mode>(isRecoveryPage ? 'reset' : 'login');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [loadedAccess, setAccess] = useState<Access | null>(null);
  const [invitation, setInvitation] = useState(currentInvitation);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [reportRevision, setReportRevision] = useState(0);
  const access = loadedAccess?.userId === session?.user.id ? loadedAccess : null;
  const [accessError, setAccessError] = useState('');

  useEffect(() => {
    if (!client) return;
    const { data: { subscription } } = client.auth.onAuthStateChange((event, nextSession) => {
      if (event === 'PASSWORD_RECOVERY') {
        setMode('reset');
        setRecovered(true);
      }
      if (event === 'SIGNED_OUT') setRecovered(false);
      setSession(nextSession);
      setReady(true);
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    function openInvitation() {
      const token = new URLSearchParams(location.hash.slice(1)).get('convite');
      if (!token || !/^[a-f0-9]{64}$/.test(token)) return;
      setInvitation(currentInvitation());
      setMode('login');
      setMessage('');
    }
    window.addEventListener('hashchange', openInvitation);
    return () => window.removeEventListener('hashchange', openInvitation);
  }, []);

  const userId = session?.user.id;
  useEffect(() => {
    setAccess(null);
    setAccessError('');
    if (!client || !userId || mode === 'reset' || invitation) return;
    const signedInUserId = userId;

    const api = client;
    let current = true;
    async function load() {
      try {
        const [profile, admin, leader, registrations, events, eligible] = await Promise.all([
          api.from('profiles').select('display_name').eq('id', userId).maybeSingle(),
          api.from('organization_admins').select('organization:organizations(id,name,denomination:denominations(name))').returns<{organization: Organization | null}[]>(),
          api.from('group_leaders').select('group_id,group:event_groups(name,church:churches(name),event:events(name))')
            .eq('user_id', userId).returns<LeaderGroup[]>(),
          api.from('registrations').select('id,group:event_groups(name,event:events(id,name))')
            .eq('participant_id', userId).returns<OwnedRegistration[]>(),
          api.from('events').select('id,name').order('name'),
          api.from('organization_leaders').select('organization_id').eq('user_id',userId).limit(1),
        ]);
        if (!current) return;
        if ([profile, admin, leader, registrations, events, eligible].some(result => result.error)) {
          setAccessError('Não foi possível consultar seu acesso.');
          return;
        }
        if (!profile.data) {
          setAccessError('Este acesso está desativado ou ainda não foi liberado.');
          return;
        }
        const roles = [];
        if (admin.data?.length) roles.push('Administrador');
        if (leader.data?.length || eligible.data?.length) roles.push('Líder');
        if (registrations.data?.length) roles.push('Participante');
        const organizations = (admin.data ?? []).flatMap(row => row.organization ? [row.organization] : []);
        organizations.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
        setAccess({ userId: signedInUserId, name: profile.data.display_name, roles, events: events.data ?? [], organizations,
          leaderGroups: leader.data ?? [], registrations: registrations.data ?? [] });
      } catch {
        if (current) setAccessError('Não foi possível consultar seu acesso.');
      }
    }
    void load();
    return () => { current = false; };
  }, [userId, mode, invitation]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!client || busy) return;
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get('email') ?? '').trim();
    const password = String(fields.get('password') ?? '');
    setBusy(true);
    setMessage('');
    try {
      if (mode === 'request') {
        await client.auth.resetPasswordForEmail(email, { redirectTo: recoveryUrl.href });
        setMessage('Se houver uma conta com esse e-mail, você receberá instruções para redefinir a senha.');
      } else if (mode === 'reset' && recovered) {
        const { error } = await client.auth.updateUser({ password });
        if (error) {
          setMessage('Não foi possível salvar a senha. Confira os requisitos ou solicite outro link.');
          return;
        }
        history.replaceState(null, '', location.pathname);
        setRecovered(false);
        setMode('login');
        setMessage('Senha atualizada.');
      } else if (mode === 'login') {
        const { error } = await client.auth.signInWithPassword({ email, password });
        if (error) setMessage('Não foi possível entrar. Confira o e-mail e a senha.');
      }
    } catch {
      setMessage(mode === 'request'
        ? 'Se houver uma conta com esse e-mail, você receberá instruções para redefinir a senha.'
        : 'Não foi possível concluir. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    if (!client || busy) return;
    setBusy(true);
    try {
      const { error } = await client.auth.signOut({ scope: 'local' });
      setMessage(error ? 'Não foi possível sair. Tente novamente.' : '');
    } catch {
      setMessage('Não foi possível sair. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  async function refreshEvents() {
    setCatalogRevision(value => value + 1);
    if (!client || !access) return;
    const {data, error} = await client.from('events').select('id,name').order('name');
    if (!error) setAccess(previous => previous === access ? {...previous, events: data} : previous);
  }

  const denominationName = access?.organizations.find(org=>org.denomination)?.denomination?.name;
  const canManage = Boolean(access && (access.organizations.length || access.leaderGroups.length));
  return <main className={session && mode === 'login' && canManage ? 'with-catalog' : undefined}>
    <header className="app-header"><span>{denominationName ? denominationName + ' — Gestão de Eventos' : 'Evento em Dia'}</span>{import.meta.env.PROD && <InstallApp />}</header>
    <section aria-labelledby="title">
      <h1 id="title">{mode === 'reset' ? 'Definir nova senha' : invitation ? 'Convite para o Evento em Dia' : session ? 'Seus eventos' : mode === 'request' ? 'Recuperar senha' : 'Entrar'}</h1>
      {!client ? <p>Configure a URL e a chave pública do Supabase para habilitar o acesso.</p> :
        !ready ? <p role="status">Verificando sessão…</p> :
        mode === 'reset' && !recovered ? <>
          <p>Este link de recuperação está indisponível. Solicite um novo link para definir sua senha.</p>
          <button onClick={() => { history.replaceState(null, '', location.pathname); setMode('request'); }}>Solicitar novo link</button>
        </> :
        invitation && mode === 'login' ? <InvitationAcceptance api={client} token={invitation}
          session={session} onExit={accepted => {
            setInvitation(null);
            setMessage(accepted ? 'Convite aceito.' : '');
          }} /> :
        session && mode === 'login' ? <>
          {accessError && <p role="alert">{accessError}</p>}
          {!access && !accessError && <p role="status">Carregando eventos…</p>}
          {access && <>
            <p>Olá, {access.name}.</p>
            <p>{access.roles.length ? access.roles.join(' · ') : 'Nenhum perfil atribuído'}</p>
            {access.leaderGroups.length > 0 && <div>
              <h2>Minhas igrejas por evento</h2>
              <ul>{access.leaderGroups.map(({group_id, group}) => group && <li key={group_id}>
                {group.church?.name ?? group.name} · {group.event?.name ?? 'Evento'}
              </li>)}</ul>
            </div>}
            {access.registrations.length > 0 && <div>
              <h2>Minhas inscrições</h2>
              {access.registrations.map(item => <div key={item.id}>
                <p>{item.group?.event?.name} · {item.group?.name}</p>
                <ParticipantPayments key={access.userId + item.id} api={client} registrationId={item.id} eventId={item.group?.event?.id} />
              </div>)}
            </div>}
            {access.roles.includes('Líder') && !access.leaderGroups.length && <p>Aguardando vínculo a uma igreja e um evento.</p>}
            {access.events.length ? <ul>{access.events.map(event => <li key={event.id}>{event.name}</li>)}</ul> : <p>Nenhum evento disponível para este acesso.</p>}
          </>}
          <button disabled={busy} onClick={signOut}>Sair</button>
          {access && canManage && <Suspense key={'financial:' + access.userId} fallback={<p role="status">Carregando painel financeiro…</p>}>
            <FinancialReport api={client} refreshKey={catalogRevision + reportRevision} />
          </Suspense>}
          {access && access.leaderGroups.length > 0 && <PaymentReview key={'review:' + access.userId} api={client}
            groupIds={access.leaderGroups.map(group=>group.group_id)} onReviewed={()=>setReportRevision(value=>value+1)} />}
          {access && access.leaderGroups.length > 0 && <ManagedPayments key={'manage-payments:' + access.userId} api={client} userId={access.userId}
            groups={access.leaderGroups.flatMap(({group_id,group})=>group ? [{
              id:group_id,label:`${group.church?.name ?? group.name} · ${group.event?.name ?? 'Evento'}`,
            }] : [])} refreshKey={reportRevision} onChanged={()=>setReportRevision(value=>value+1)} />}
          {access && access.organizations.length > 0 && <Suspense key={'catalog:' + access.userId} fallback={<p role="status">Carregando cadastros…</p>}>
            <Catalog api={client} organizations={access.organizations} onEventsChange={refreshEvents} />
          </Suspense>}
          {access && (access.organizations.length > 0 || access.leaderGroups.length > 0) &&
            <Invitations key={'invitations:' + access.userId} api={client} organizations={access.organizations}
              leaderGroupIds={access.leaderGroups.map(group=>group.group_id)} catalogRevision={catalogRevision} />}
        </> :
        <form key={mode} onSubmit={submit}>
          {mode !== 'reset' && <label>E-mail<input name="email" type="email" autoComplete="username" required /></label>}
          {mode !== 'request' && <label>{mode === 'reset' ? 'Nova senha' : 'Senha'}
            <input name="password" type="password" autoComplete={mode === 'reset' ? 'new-password' : 'current-password'} minLength={mode === 'reset' ? 8 : undefined} required />
          </label>}
          <button disabled={busy}>{busy ? 'Aguarde…' : mode === 'login' ? 'Entrar' : mode === 'request' ? 'Enviar instruções' : 'Salvar senha'}</button>
          {mode !== 'reset' && <button type="button" className="secondary" disabled={busy} onClick={() => {
            setMessage('');
            setMode(mode === 'login' ? 'request' : 'login');
          }}>{mode === 'login' ? 'Esqueci minha senha' : 'Voltar ao login'}</button>}
        </form>}
      <p role="status">{message}</p>
    </section>
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch(() => {
    // Browsing remains available when the browser blocks service workers.
  });
}
