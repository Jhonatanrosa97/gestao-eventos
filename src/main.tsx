import type { Session } from '@supabase/supabase-js';
import { lazy, Suspense, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { currentInvitation, InvitationAcceptance, Invitations } from './Invitations';
import { ManagedPayments, ParticipantPayments, PaymentReview } from './Payments';
import { InstallApp } from './InstallApp';
import { EventBrand } from './EventBrand';
import { ParticipantProfile, type EventPortal } from './ParticipantProfile';
import { supabase } from './supabase';
import { altaFrequencia2027, eventLoginPath, findEventBranding, registrationPath } from './eventBranding';
import './style.css';

const Catalog = lazy(async()=>({default:(await import('./Catalog')).Catalog}));
const FinancialReport = lazy(async()=>({default:(await import('./FinancialReport')).FinancialReport}));
const client = supabase;

const pageParams = new URLSearchParams(location.search);
const isRecoveryPage = pageParams.has('recuperar');
const eventParam = pageParams.get('evento') ?? '';
const portalKey = /^[a-z0-9]+(-[a-z0-9]+)*$/.test(eventParam) && eventParam.length<=80 ? eventParam : '';
const loginBranding = findEventBranding(portalKey);
const loginPath = portalKey ? '/?' + new URLSearchParams({evento:portalKey}) : '/';
const recoveryUrl = new URL(loginPath,location.origin);
recoveryUrl.searchParams.set('recuperar','1');

type Mode = 'login' | 'signup' | 'request' | 'reset';
type Organization = { id: string; name: string; denomination: {name:string} | null };
type LeaderGroup = {
  group_id: string;
  group: {event_id: string; name: string; church: {name: string} | null; event: {name: string; branding_key: string | null} | null} | null;
};
type OwnedRegistration = {
  id: string;event_id:string;
  group: {name: string; event: {id: string; name: string; branding_key: string | null} | null} | null;
};
type Access = {
  userId: string; name: string; roles: string[]; events: { id: string; name: string }[];
  organizations: Organization[]; leaderGroups: LeaderGroup[]; registrations: OwnedRegistration[]; portal:EventPortal|null;
};

function App() {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [recovered, setRecovered] = useState(false);
  const [mode, setMode] = useState<Mode>(isRecoveryPage ? 'reset' : pageParams.has('cadastro') ? 'signup' : 'login');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [loadedAccess, setAccess] = useState<Access | null>(null);
  const [invitation, setInvitation] = useState(currentInvitation);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [reportRevision, setReportRevision] = useState(0);
  const [profileRevision, setProfileRevision] = useState(0);
  const [chosenEvent, setChosenEvent] = useState('');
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
      if (nextSession) {
        setMode(current => current === 'signup' ? 'login' : current);
      }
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
    setAccessError('');
    if (!client || !userId || mode === 'reset' || invitation) return;
    const signedInUserId = userId;

    const api = client;
    let current = true;
    async function load() {
      try {
        const {error:profileSetupError} = await api.rpc('complete_account_profile');
        if (profileSetupError) throw profileSetupError;
        const portalResult = portalKey
          ? await api.rpc('read_event_portal',{p_key:portalKey}).maybeSingle<EventPortal>() : null;
        if (portalResult?.error) throw portalResult.error;
        const portal = portalResult?.data ?? null;
        const filterEvent = portalKey ? portal?.event_id ?? '00000000-0000-0000-0000-000000000000' : null;
        const leadersQuery = api.from('group_leaders').select('group_id,group:event_groups!inner(event_id,name,church:churches(name),event:events(name,branding_key))').eq('user_id',userId);
        const registrationsQuery = api.from('registrations').select('id,event_id,group:event_groups(name,event:events(id,name,branding_key))').eq('participant_id',userId);
        const eventsQuery = api.from('events').select('id,name').order('name');
        const [profile, admin, leader, registrations, events, eligible] = await Promise.all([
          api.from('profiles').select('display_name').eq('id', userId).maybeSingle(),
          api.from('organization_admins').select('organization:organizations(id,name,denomination:denominations(name))').returns<{organization: Organization | null}[]>(),
          (filterEvent ? leadersQuery.eq('group.event_id',filterEvent) : leadersQuery).returns<LeaderGroup[]>(),
          (filterEvent ? registrationsQuery.eq('event_id',filterEvent) : registrationsQuery).returns<OwnedRegistration[]>(),
          filterEvent ? eventsQuery.eq('id',filterEvent) : eventsQuery,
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
        if (!portalKey && admin.data?.length) roles.push('Administrador');
        if (leader.data?.length || (!portalKey && eligible.data?.length)) roles.push('Líder');
        if (registrations.data?.length) roles.push('Participante');
        const organizations = (admin.data ?? []).flatMap(row => row.organization ? [row.organization] : []);
        organizations.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
        setAccess({ userId: signedInUserId, name: profile.data.display_name, roles, events: events.data ?? [], organizations,
          leaderGroups: leader.data ?? [], registrations: registrations.data ?? [], portal });
      } catch {
        if (current) setAccessError('Não foi possível consultar seu acesso.');
      }
    }
    void load();
    return () => { current = false; };
  }, [userId, mode, invitation, profileRevision]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!client || busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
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
        history.replaceState(null, '', loginPath);
        setRecovered(false);
        setMode('login');
        setMessage('Senha atualizada.');
      } else if (mode === 'login') {
        const { error } = await client.auth.signInWithPassword({ email, password });
        if (error) setMessage('Não foi possível entrar. Confira o e-mail e a senha.');
      } else if (mode === 'signup') {
        const name = String(fields.get('name') ?? '').trim();
        if (!name || password !== fields.get('confirmPassword')) {
          setMessage(name ? 'As senhas precisam ser iguais.' : 'Informe seu nome.');
          return;
        }
        const {error} = await client.auth.signUp({email, password, options:{
          data:{account_display_name:name},
          emailRedirectTo:new URL(loginPath,location.origin).href,
        }});
        if (error) {
          setMessage(error.code === 'over_email_send_rate_limit'
            ? 'Aguarde um minuto antes de pedir outro e-mail de confirmação.'
            : 'Não foi possível criar a conta. Confira os dados e tente novamente.');
          return;
        }
        form.reset();
        setMessage('Confira sua caixa de entrada para confirmar uma conta nova. Se você já tem cadastro, use a tela de login.');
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
  const globalAdmin = Boolean(!portalKey && access?.organizations.length);
  const eventId = portalKey ? access?.portal?.event_id : globalAdmin ? undefined :
    access?.events.find(event=>event.id===chosenEvent)?.id ?? (access?.events.length===1 ? access.events[0].id : undefined);
  const leaderGroups = (access?.leaderGroups ?? []).filter(item=>globalAdmin || item.group?.event_id===eventId);
  const registrations = (access?.registrations ?? []).filter(item=>globalAdmin || item.event_id===eventId);
  const canManage = globalAdmin || leaderGroups.length > 0;
  return <main className={session && mode === 'login' && canManage ? 'with-catalog' : !session && loginBranding ? 'branded-auth' : undefined}>
    <header className="app-header"><span>{globalAdmin && denominationName ? denominationName + ' — Gestão de Eventos' : 'Evento em Dia'}</span>{import.meta.env.PROD && <InstallApp />}</header>
    {loginBranding && <EventBrand theme={loginBranding} variant={session ? 'card' : 'login'} />}
    <section aria-labelledby="title">
      <h1 id="title">{mode === 'reset' ? 'Definir nova senha' : invitation && mode === 'login' ? 'Convite para o Evento em Dia' : session ? (loginBranding ? 'Meu acesso ao retiro' : globalAdmin ? 'Painel administrativo' : 'Meu evento') : mode === 'request' ? 'Recuperar senha' : mode === 'signup' ? 'Crie sua conta' : loginBranding ? 'Área do participante' : 'Entrar'}</h1>
      {!client ? <p>Configure a URL e a chave pública do Supabase para habilitar o acesso.</p> :
        !ready ? <p role="status">Verificando sessão…</p> :
        mode === 'reset' && !recovered ? <>
          <p>Este link de recuperação está indisponível. Solicite um novo link para definir sua senha.</p>
          <button onClick={() => { history.replaceState(null, '', loginPath); setMode('request'); }}>Solicitar novo link</button>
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
            {globalAdmin && <p>{access.roles.join(' · ')}</p>}
            {!globalAdmin && !portalKey && access.events.length>1 && <label className="event-scope">Selecione o evento
              <select value={eventId ?? ''} onChange={change=>setChosenEvent(change.target.value)}>
                <option value="">Escolher evento</option>
                {access.events.map(event=><option key={event.id} value={event.id}>{event.name}</option>)}
              </select>
            </label>}
            {portalKey && access.organizations.length>0 && <p><a href="/">Abrir painel administrativo</a></p>}
            {portalKey && access.portal?.participant_form && <ParticipantProfile api={client}
              eventKey={portalKey} portal={access.portal} name={access.name} enrolled={registrations.length>0}
              onSaved={()=>setProfileRevision(value=>value+1)} />}
            {leaderGroups.length > 0 && <div>
              <h2>Minhas congregações</h2>
              <ul>{leaderGroups.map(({group_id, group}) => {
                if (!group) return null;
                const branding = findEventBranding(group.event?.branding_key);
                return <li key={group_id}><span className="event-label">
                  {branding && <img src={branding.assets.blueMark} alt="" width="356" height="427" />}
                  {group.church?.name ?? group.name} · {group.event?.name ?? 'Evento'}
                </span></li>;
              })}</ul>
            </div>}
            {registrations.length > 0 && <div>
              <h2>Minhas inscrições</h2>
              {registrations.map(item => {
                const branding = findEventBranding(item.group?.event?.branding_key);
                return <div key={item.id}>
                  {branding && <EventBrand theme={branding} variant="card" />}
                  <p>{item.group?.event?.name} · {item.group?.name}</p>
                  <ParticipantPayments key={access.userId + item.id} api={client} registrationId={item.id} eventId={item.group?.event?.id} />
                </div>;
              })}
            </div>}
            {!leaderGroups.length && access.roles.includes('Líder') && !eventId && <p>Aguardando vínculo a uma congregação e um evento.</p>}
            {portalKey && !access.portal && <p>O acesso a este evento está indisponível no momento.</p>}
            {portalKey && access.portal && !access.portal.participant_form && !leaderGroups.length && !registrations.length &&
              <p>{access.portal.event_status==='draft' ? 'Inscrições fechadas.' : 'Aguardando vínculo a uma congregação neste evento.'}</p>}
            {!portalKey && !globalAdmin && !access.events.length && <p>Sua conta está pronta. <a href={eventLoginPath(altaFrequencia2027)}>Acessar Alta Frequência 2027</a></p>}
          </>}
          <button disabled={busy} onClick={signOut}>Sair</button>
          {access && canManage && <Suspense key={'financial:' + access.userId + ':' + eventId} fallback={<p role="status">Carregando painel financeiro…</p>}>
            <FinancialReport api={client} scopeEventId={eventId} refreshKey={catalogRevision + reportRevision} />
          </Suspense>}
          {access && leaderGroups.length > 0 && <PaymentReview key={'review:' + access.userId + ':' + eventId} api={client}
            groupIds={leaderGroups.map(group=>group.group_id)} onReviewed={()=>setReportRevision(value=>value+1)} />}
          {access && leaderGroups.length > 0 && <ManagedPayments key={'manage-payments:' + access.userId + ':' + eventId} api={client} userId={access.userId}
            groups={leaderGroups.flatMap(({group_id,group})=>group ? [{
              id:group_id,label:`${group.church?.name ?? group.name} · ${group.event?.name ?? 'Evento'}`,
            }] : [])} refreshKey={reportRevision} onChanged={()=>setReportRevision(value=>value+1)} />}
          {access && globalAdmin && <Suspense key={'catalog:' + access.userId} fallback={<p role="status">Carregando cadastros…</p>}>
            <Catalog api={client} organizations={access.organizations} onEventsChange={refreshEvents} />
          </Suspense>}
          {access && canManage &&
            <Invitations key={'invitations:' + access.userId + ':' + eventId} api={client} userId={access.userId} organizations={globalAdmin ? access.organizations : []}
              onPriceChanged={()=>setReportRevision(value=>value+1)}
              leaderGroupIds={leaderGroups.map(group=>group.group_id)} catalogRevision={catalogRevision} />}
        </> :
        <form key={mode} onSubmit={submit}>
          {mode === 'signup' && <>
            <p className="auth-hint">{loginBranding ? 'Confirme seu e-mail para acessar o retiro. Participantes completam os dados pessoais e de emergência depois de entrar.' : 'Confirme seu e-mail para acessar o cadastro da plataforma.'}</p>
            <label>Nome completo<input name="name" autoComplete="name" maxLength={120} required /></label>
          </>}
          {mode !== 'reset' && <label>E-mail<input name="email" type="email" autoComplete="username" required /></label>}
          {mode !== 'request' && <label>{mode === 'reset' ? 'Nova senha' : 'Senha'}
            <input name="password" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} minLength={mode === 'login' ? undefined : 8} required />
          </label>}
          {mode === 'signup' && <label>Confirme a senha<input name="confirmPassword" type="password" autoComplete="new-password" minLength={8} required /></label>}
          <button disabled={busy}>{busy ? 'Aguarde…' : mode === 'login' ? 'Entrar' : mode === 'signup' ? 'Criar conta' : mode === 'request' ? 'Enviar instruções' : 'Salvar senha'}</button>
          {(mode === 'login' || mode === 'request') && <button type="button" className="secondary" disabled={busy} onClick={() => {
            setMessage('');
            setMode(mode === 'login' ? 'request' : 'login');
          }}>{mode === 'login' ? 'Esqueci minha senha' : 'Voltar ao login'}</button>}
        </form>}
      <p role="status">{message}</p>
      {!session && ready && mode === 'signup' && <p className="auth-switch">Já tem cadastro? <a href={loginPath}>Entrar na minha conta</a></p>}
      {!session && ready && mode === 'login' && !invitation && <div className="auth-switch">
        <p>Primeiro acesso?</p><a href={registrationPath(portalKey)}>Criar minha conta</a>
      </div>}
      {!session && mode === 'login' && !invitation && <nav className="event-brand-links" aria-label="Páginas do evento">
        <a href={altaFrequencia2027.publicPath}>{loginBranding ? 'Página do retiro' : 'Alta Frequência 2027'}</a>
      </nav>}
    </section>
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch(() => {
    // Browsing remains available when the browser blocks service workers.
  });
}
