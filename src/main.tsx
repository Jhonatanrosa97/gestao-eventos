import { AppMasthead } from './AppMasthead';
import { AdminWorkspace } from './AdminWorkspace';
import type { ManagedEvent } from './eventStatus';
import { FinancialOperations } from './FinancialOperations';
import { FinancialLotSchedule } from './FinancialLotSchedule';
import type { Session } from '@supabase/supabase-js';
import { lazy, Suspense, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { clearCurrentInvitation, currentInvitation, Invitations } from './Invitations';
import { InvitationOnboarding, PasswordInput } from './InvitationOnboarding';
import { ManagedPayments, ParticipantPayments, PaymentReview } from './Payments';
import { LeaderFirstAccess } from './LeaderFirstAccess';
import { LeaderAccessRequest, LeaderAccessStatus, LeaderEntryNavigation, leaderRequestMeta, type OwnAccessRequest } from './LeaderAccess';
import { watchLeaderAccess } from './leaderAccessWatch';
import { LeaderAccessAdmin } from './LeaderAccessAdmin';
import { LeaderDashboard } from './LeaderDashboard';
import { LeaderContact } from './LeaderContact';
import { InstallApp } from './InstallApp';
import { EventBrand } from './EventBrand';
import { type EventPortal } from './ParticipantProfile';
import { supabase } from './supabase';
import { altaFrequencia2027, appPath, eventLoginPath, findEventBranding, registrationPath } from './eventBranding';
import './style.css';
import './event-app.css';

const Catalog = lazy(async()=>({default:(await import('./Catalog')).Catalog}));
const FinancialReport = lazy(async()=>({default:(await import('./FinancialReport')).FinancialReport}));
const client = supabase;

const pageParams = new URLSearchParams(location.search);
const isRecoveryPage = pageParams.has('recuperar');
const eventParam = pageParams.get('evento') ?? '';
const portalKey = /^[a-z0-9]+(-[a-z0-9]+)*$/.test(eventParam) && eventParam.length<=80 ? eventParam : '';
const leaderPilot = portalKey === altaFrequencia2027.key;
const loginBranding = findEventBranding(portalKey);
const loginPath = portalKey ? appPath + '?' + new URLSearchParams({evento:portalKey}) : appPath;
const isLeaderFirstAccess = pageParams.has('primeiro-acesso');
const leaderSignupPath = registrationPath(altaFrequencia2027.key);
const leaderRequestPath = appPath + '?' + new URLSearchParams({evento:altaFrequencia2027.key,'solicitar-acesso':'1'});
const wantsLeaderRequest = leaderPilot && pageParams.has('solicitar-acesso');
const callbackParams = new URLSearchParams(location.hash.slice(1));
const callbackError = [pageParams, callbackParams].some(params => params.has('error_code') || params.has('error'));
const recoveryUrl = new URL(loginPath,location.origin);
recoveryUrl.searchParams.set('recuperar','1');

type Mode = 'login' | 'signup' | 'confirm' | 'request' | 'reset';
type Organization = { id: string; name: string; denomination: {name:string} | null };
type LeaderGroup = {
  group_id: string;
  group: {event_id: string; name: string; church: {name: string} | null; event: {name: string; branding_key: string | null} | null} | null;
};
type OwnedRegistration = {
  id: string;event_id:string;
  group: {name: string; event: {id: string; name: string; branding_key: string | null} | null} | null;
};
type AdminGroup = {id:string;event_id:string;name:string;church:{name:string}|null};
const eventFields='id,name,status,participant_portal_key,starts_on,ends_on,venue,city,state_code';
type Access = {
  userId: string; name: string; roles: string[]; events: ManagedEvent[]; adminGroups:AdminGroup[]; financialPaused:boolean;
  organizations: Organization[]; hasLeaderMembership: boolean; groupLeaders: {group_id:string;leader_name:string}[]; leaderGroups: LeaderGroup[]; registrations: OwnedRegistration[]; portal:EventPortal|null;
};

function App() {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [recovered, setRecovered] = useState(false);
  const [mode, setMode] = useState<Mode>(() => isRecoveryPage ? 'reset' : leaderPilot && pageParams.has('cadastro') && !currentInvitation() ? 'signup' : 'login');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [noticeRole,setNoticeRole]=useState<'status'|'alert'>('status');
  const [overview,setOverview]=useState<{pending:number|null;churches:number|null}>({pending:null,churches:null});
  const [loadedAccess, setAccess] = useState<Access | null>(null);
  const [invitation, setInvitation] = useState(currentInvitation);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [reportRevision, setReportRevision] = useState(0);
  const [profileRevision, setProfileRevision] = useState(0);
  const [chosenEvent, setChosenEvent] = useState('');
  const access = loadedAccess?.userId === session?.user.id ? loadedAccess : null;
  const [accessError, setAccessError] = useState('');
  const [requestState,setRequestState] = useState<{userId:string;request:OwnAccessRequest}|null>(null);
  const [requestRefresh, setRequestRefresh] = useState<{userId:string; phase:'checking'|'pending'|'done'}|null>(null);
  const refreshPhase = requestRefresh?.userId === session?.user.id ? requestRefresh?.phase : undefined;
  const requestMeta = session?.user.user_metadata[leaderRequestMeta];
  const ownRequest = requestState?.userId===session?.user.id ? requestState?.request : undefined;

  useEffect(() => {
    if (!client) return;
    const { data: { subscription } } = client.auth.onAuthStateChange((event, nextSession) => {
      if (event === 'PASSWORD_RECOVERY') {
        setMode('reset');
        setRecovered(true);
      }
      if (event === 'SIGNED_OUT') setRecovered(false);
      if (nextSession) {
        setMode(current => current === 'signup' || current === 'confirm' ? 'login' : current);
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
    if (!client || !userId || mode !== 'login' || invitation) return;
    const signedInUserId = userId;

    const api = client;
    let current = true;
    async function load() {
      let stillPending = false;
      try {
        const lookup = ()=>api.rpc('read_my_leader_access_request').maybeSingle<OwnAccessRequest>();
        let state = await lookup();
        if (state.error) throw state.error;
        // Cadastros anteriores podem ter confirmado um pedido já preenchido
        // no fluxo antigo. Os novos cadastros gravam somente o nome.
        if (!state.data && requestMeta && typeof requestMeta==='object') {
          const {error}=await api.rpc('submit_leader_access_request',{
            p_church_id:requestMeta.church_id,p_full_name:requestMeta.full_name,
            p_display_name:requestMeta.display_name,p_phone:requestMeta.phone,p_notes:requestMeta.notes,
          });
          if (error) throw error;
          state=await lookup();
          if (state.error || !state.data) throw Error();
        }
        if (!current) return;
        setRequestState(state.data ? {userId:signedInUserId,request:state.data} : null);
        stillPending = state.data?.status === 'pending';
        const {error:profileSetupError} = await api.rpc('complete_account_profile');
        if (profileSetupError) throw profileSetupError;
        const portalResult = portalKey
          ? await api.rpc('read_event_portal',{p_key:portalKey}).maybeSingle<EventPortal>() : null;
        if (portalResult?.error) throw portalResult.error;
        const portal = portalResult?.data ?? null;
        const filterEvent = portalKey ? portal?.event_id ?? '00000000-0000-0000-0000-000000000000' : null;
        const leadersQuery = api.from('group_leaders').select('group_id,group:event_groups!inner(event_id,name,church:churches(name),event:events(name,branding_key))').eq('user_id',userId);
        const registrationsQuery = api.from('registrations').select('id,event_id,group:event_groups(name,event:events(id,name,branding_key))').eq('participant_id',userId);
        const eventsQuery = api.from('events').select(eventFields).order('name');
        const [profile, admin, leader, registrations, events, eligible, roster, pause] = await Promise.all([
          api.from('profiles').select('display_name').eq('id', userId).maybeSingle(),
          api.from('organization_admins').select('organization:organizations(id,name,denomination:denominations(name))').returns<{organization: Organization | null}[]>(),
          (filterEvent ? leadersQuery.eq('group.event_id',filterEvent) : leadersQuery).returns<LeaderGroup[]>(),
          (filterEvent ? registrationsQuery.eq('event_id',filterEvent) : registrationsQuery).returns<OwnedRegistration[]>(),
          (filterEvent ? eventsQuery.eq('id',filterEvent) : eventsQuery).returns<ManagedEvent[]>(),
          api.from('organization_leaders').select('organization_id').eq('user_id',userId).limit(1),
          filterEvent ? api.rpc('read_my_event_leaders',{p_event_id:filterEvent}).overrideTypes<{group_id:string;leader_name:string}[], { merge: false }>() : null,
          api.rpc('read_financial_write_pause'),
        ]);
        if (!current) return;
        if ([profile, admin, leader, registrations, events, eligible, roster, pause].some(result => result?.error)) {
          setAccessError('Não foi possível consultar seu acesso.');
          return;
        }
        if (!profile.data) {
          setAccess(null);
          if (!state.data || state.data.status==='approved') setAccessError('Este acesso está desativado ou ainda não foi liberado.');
          return;
        }
        const roles = [];
        if (!portalKey && admin.data?.length) roles.push('Administrador');
        if (leader.data?.length || (!portalKey && eligible.data?.length)) roles.push('Líder');
        if (registrations.data?.length) roles.push('Participante');
        const organizations = (admin.data ?? []).flatMap(row => row.organization ? [row.organization] : []);
        organizations.sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
        const retreatIds=(events.data??[]).filter(event=>event.participant_portal_key===altaFrequencia2027.key).map(event=>event.id);
        const administered=organizations.length && retreatIds.length ? await api.from('event_groups')
          .select('id,event_id,name,church:churches(name),event:events!inner(organization_id)')
          .in('event_id',retreatIds).in('event.organization_id',organizations.map(org=>org.id))
          .order('name').returns<AdminGroup[]>() : null;
        if (!current) return;
        if (administered?.error) {
          setAccessError('Não foi possível consultar as congregações do financeiro.');
          return;
        }
        setAccess({adminGroups:administered?.data??[],financialPaused:Boolean(pause.error)||pause.data!==false, userId: signedInUserId, name: profile.data.display_name, roles, events: events.data ?? [], organizations,
          hasLeaderMembership:Boolean(eligible.data?.length),
          groupLeaders:Array.isArray(roster?.data) ? roster.data : [],leaderGroups: leader.data ?? [], registrations: registrations.data ?? [], portal });
      } catch {
        if (current) setAccessError('Não foi possível consultar seu acesso. Tente novamente.');
      } finally {
        if (current) setRequestRefresh(previous => previous?.userId === signedInUserId && previous.phase === 'checking'
          ? {userId:signedInUserId, phase:stillPending ? 'pending' : 'done'} : previous);
      }
    }
    void load();
    return () => { current = false; };
  }, [userId, mode, invitation, profileRevision, requestMeta]);

  const hasApprovedRequest = ownRequest?.status === 'approved';
  const hasLoadedAccess = access !== null;
  useEffect(() => {
    if (!client || !userId || !hasApprovedRequest || !hasLoadedAccess || mode !== 'login' || invitation) return;
    const api = client;
    const watch = watchLeaderAccess(
      () => api.rpc('read_my_leader_access_request').maybeSingle<OwnAccessRequest>(),
      request => {
        setAccess(null);
        setRequestState(request ? {userId,request} : null);
        if (!request) setAccessError('Seu acesso não está mais disponível.');
      },
    );
    function checkWhenVisible() {
      if (document.visibilityState === 'visible') void watch.check();
    }
    const timer = window.setInterval(checkWhenVisible, 15_000);
    document.addEventListener('visibilitychange',checkWhenVisible);
    window.addEventListener('focus',checkWhenVisible);
    return () => {
      watch.stop();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange',checkWhenVisible);
      window.removeEventListener('focus',checkWhenVisible);
    };
  }, [hasApprovedRequest, hasLoadedAccess, invitation, mode, userId]);

  function showProblem(message: string) {
    setNoticeRole('alert');
    setMessage(message);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!client || busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const email = String(fields.get('email') ?? '').trim();
    const password = String(fields.get('password') ?? '');
    setBusy(true);
    setNoticeRole('status');
    setMessage('');
    try {
      if (mode === 'request') {
        const {error}=await client.auth.resetPasswordForEmail(email, { redirectTo: recoveryUrl.href });
        if (error) {
          showProblem(error.status===429 ? 'Aguarde antes de solicitar outro e-mail.' : 'Não foi possível solicitar a recuperação agora. Tente novamente.');
          return;
        }
        setMessage('Se houver uma conta com esse e-mail, você receberá instruções para redefinir a senha.');
      } else if (mode === 'reset' && recovered) {
        const { error } = await client.auth.updateUser({ password });
        if (error) {
          showProblem('Não foi possível salvar a senha. Confira os requisitos ou solicite outro link.');
          return;
        }
        history.replaceState(null, '', loginPath);
        setRecovered(false);
        setMode('login');
        setMessage('Senha atualizada.');
      } else if (mode === 'login') {
        const { error } = await client.auth.signInWithPassword({ email, password });
        if (error) setMessage(error.code==='email_not_confirmed' ? 'Confirme o e-mail de cadastro antes de entrar.' : 'Não foi possível entrar. Confira o e-mail e a senha.');
      } else if (mode === 'signup') {
        const name = String(fields.get('name') ?? '').trim();
        if (!name || (leaderPilot && name.length < 2)) {
          setMessage('Informe seu nome completo.');
          return;
        }
        if (leaderPilot && password.length < 12) {
          setMessage('Use pelo menos 12 caracteres na senha.');
          return;
        }
        if (password !== fields.get('confirmPassword')) {
          setMessage('As senhas precisam ser iguais.');
          return;
        }
        const {data,error} = await client.auth.signUp({email, password, options:{
          data:{account_display_name:name},
          emailRedirectTo:new URL(loginPath,location.origin).href,
        }});
        if (error) {
          setMessage(error.code === 'over_email_send_rate_limit'
            ? 'Aguarde um minuto antes de pedir outro e-mail de confirmação.'
            : 'Não foi possível criar a conta. Confira os dados e tente novamente.');
          return;
        }
        if (leaderPilot && data.session) {
          await client.auth.signOut({scope:'local'});
          setMode('signup');
          setMessage('A confirmação de e-mail precisa estar habilitada. Contate a organização.');
          return;
        }
        form.reset();
        if (leaderPilot) setMode('confirm');
        else setMessage('Confira sua caixa de entrada para confirmar uma conta nova. Se você já tem cadastro, use a tela de login.');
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
      if (error) showProblem('Não foi possível sair. Tente novamente.');
      else setMessage('');
    } catch {
      showProblem('Não foi possível sair. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  async function refreshEvents() {
    setCatalogRevision(value => value + 1);
    if (!client || !access) return;
    const {data, error} = await client.from('events').select(eventFields).order('name').returns<ManagedEvent[]>();
    if (!error) setAccess(previous => previous === access ? {...previous, events: data} : previous);
  }

  const denominationName = access?.organizations.find(org=>org.denomination)?.denomination?.name;
  const hasAdministrativeAccess = Boolean(access?.organizations.length);
  const globalAdmin = !portalKey && hasAdministrativeAccess;
  const eventId = portalKey ? access?.portal?.event_id : globalAdmin ? undefined :
    access?.events.find(event=>event.id===chosenEvent)?.id ?? (access?.events.length===1 ? access.events[0].id : undefined);
  const leaderGroups = (access?.leaderGroups ?? []).filter(item=>globalAdmin || item.group?.event_id===eventId);
  const registrations = (access?.registrations ?? []).filter(item=>globalAdmin || item.event_id===eventId);
  const canManage = globalAdmin || leaderGroups.length > 0;
  const leaderEntry = leaderPilot && !invitation;
  const leaderEntryScreen = !session && leaderEntry && (mode==='login' || mode==='signup' || mode==='confirm');
  const canShowLeaderRequest = Boolean(leaderEntry && session?.user.email_confirmed_at && access
    && !ownRequest && !hasAdministrativeAccess && !access.hasLeaderMembership
    && !leaderGroups.length && (!registrations.length || wantsLeaderRequest));
  const managedEvent=access?.events.find(event=>event.id===eventId);
  if (client && session && access && mode==='login' && !invitation && !globalAdmin && eventId && managedEvent && leaderGroups.length>0) {
    const groups = leaderGroups.flatMap(({group_id,group})=>group ? [{
      id:group_id,eventId:group.event_id,label:group.church?.name ?? group.name,
    }] : []);
    return <LeaderDashboard key={access.userId+':'+eventId} api={client} groups={groups} eventId={eventId} name={access.name}
        eventName={access.events.find(event=>event.id===eventId)?.name ?? 'Alta Frequência 2027'}
        userId={access.userId} email={session.user.email} event={managedEvent} selectableEvents={portalKey?[]:access.events} onSelectEvent={setChosenEvent} financialPaused={access.financialPaused} showAdmin={hasAdministrativeAccess}
        revision={catalogRevision+reportRevision} catalogRevision={catalogRevision}
        onChanged={()=>setReportRevision(value=>value+1)} onSignOut={()=>void signOut()} signingOut={busy} notice={message} noticeRole={noticeRole} />;
  }

  if (client && session && access && mode==='login' && !invitation && globalAdmin) {
    const groupOptions=access.adminGroups.map(group=>({id:group.id,eventId:group.event_id,label:group.church?.name??group.name}));
    const changed=()=>setReportRevision(value=>value+1);
    return <AdminWorkspace key={access.userId} name={access.name} eventCount={access.events.length}
      event={access.events.find(event=>event.participant_portal_key===altaFrequencia2027.key)}
      overview={overview} notice={message} noticeRole={noticeRole} signingOut={busy} onSignOut={()=>void signOut()}>
      <section className="admin-area" id="dashboard-leader-requests" tabIndex={-1} aria-label="Solicitações de acesso">
        <LeaderAccessAdmin api={client} onOverview={setOverview} />
      </section>
      <section className="admin-area" id="dashboard-catalog" tabIndex={-1} aria-label="Cadastros e convites">
        <h2>Cadastros e convites</h2>
        <Suspense fallback={<p role="status">Carregando cadastros…</p>}>
          <Catalog api={client} financialPaused={access.financialPaused} organizations={access.organizations} onEventsChange={refreshEvents} />
        </Suspense>
        <Invitations api={client} paused={access.financialPaused} userId={access.userId} organizations={access.organizations}
          onPriceChanged={changed} leaderGroupIds={leaderGroups.map(group=>group.group_id)} catalogRevision={catalogRevision} />
      </section>
      <section className="admin-area" id="dashboard-finance" tabIndex={-1} aria-label="Financeiro">
        <h2>Financeiro</h2>
        <nav className="dashboard-shortcuts" aria-label="Atalhos financeiros">
          <a href="#dashboard-financial-report">Resumo financeiro</a>
          <a href="#dashboard-financial-operations">Recebimentos externos</a>
          <a href="#dashboard-lots">Lotes e garantias</a>
        </nav>
        <Suspense fallback={<p role="status">Carregando resumo financeiro…</p>}>
          <FinancialReport api={client} refreshKey={catalogRevision+reportRevision} />
        </Suspense>
        <FinancialOperations api={client} userId={access.userId} revision={catalogRevision+reportRevision} admin groups={groupOptions} onChanged={changed} />
        <PaymentReview api={client} readOnly={access.financialPaused} admin groupIds={leaderGroups.map(group=>group.group_id)} onReviewed={changed} />
        <FinancialLotSchedule api={client} readOnly={access.financialPaused} events={access.events} revision={reportRevision} onChanged={changed} />
        {groupOptions.length>0 && <details className="catalog" id="financial-registration-history">
          <summary>Histórico por inscrição</summary>
          <ManagedPayments api={client} readOnly={access.financialPaused} userId={access.userId} groups={groupOptions} refreshKey={reportRevision} onChanged={changed} />
        </details>}
      </section>
    </AdminWorkspace>;
  }

  const invitationEntry = Boolean(invitation && mode === 'login' && !isLeaderFirstAccess);
  return <>
    <AppMasthead showPublicLink={!invitationEntry} offerInstall={!invitationEntry} />
    <main className={'app-entry '+(invitationEntry?'invitation-entry':session && mode==='login' && canManage?'with-catalog':leaderEntryScreen || canShowLeaderRequest?'leader-entry':'')}>
    {loginBranding && <EventBrand theme={loginBranding} variant={session ? 'card' : 'login'} />}
    <section aria-labelledby="title">
      {(!invitationEntry || !ready || !client) && <h1 id="title">{mode === 'reset' ? 'Definir nova senha' : invitation && mode === 'login' ? 'Convite para o Evento em Dia' : canShowLeaderRequest ? 'Solicitar acesso de líder' : session ? (loginBranding ? 'Meu acesso ao retiro' : globalAdmin ? 'Painel administrativo' : 'Meu evento') : mode === 'request' ? 'Recuperar senha' : mode === 'confirm' ? 'Confirme seu e-mail' : mode === 'signup' ? (leaderEntry ? 'Primeiro acesso' : 'Crie sua conta') : wantsLeaderRequest ? 'Solicitar acesso de líder' : leaderPilot ? 'Painel do líder' : loginBranding ? 'Área do participante' : 'Entrar'}</h1>}
      {ready && client && leaderEntryScreen && mode!=='confirm' && <LeaderEntryNavigation loginPath={loginPath} signupPath={leaderSignupPath}
        requestPath={leaderRequestPath} selected={mode==='signup' ? 'signup' : wantsLeaderRequest ? 'request' : 'login'} />}
      {!client ? <p>Configure a URL e a chave pública do Supabase para habilitar o acesso.</p> :
        !ready ? <p role="status">Verificando sessão…</p> :
        mode === 'reset' && !recovered ? <>
          <p>Este link de recuperação está indisponível. Solicite um novo link para definir sua senha.</p>
          <button onClick={() => { history.replaceState(null, '', loginPath); setMode('request'); }}>Solicitar novo link</button>
        </> :
        invitation && mode === 'login' && isLeaderFirstAccess ? <LeaderFirstAccess
          api={client} token={invitation} session={session} onExit={accepted=>{
            clearCurrentInvitation();
            history.replaceState(null,'',loginPath);
            setInvitation(null);
            setMessage(accepted ? 'Primeiro acesso concluído.' : '');
          }} /> :
        invitation && mode === 'login' ? <InvitationOnboarding key={invitation} api={client} token={invitation}
          session={session} onExit={accepted => {
            clearCurrentInvitation();
            setInvitation(null);
            setMessage(accepted ? 'Convite aceito.' : '');
          }} /> :
        !session && mode === 'confirm' ? <div className="leader-entry-confirmation">
          <p>Se o endereço for novo, abra o link enviado ao seu e-mail. Confira também o spam.</p>
          <p>Depois de confirmar, entre e solicite o vínculo com sua congregação.</p>
          <a className="leader-entry-action" href={loginPath}>Já confirmei, quero entrar</a>
        </div> :
        session && mode === 'login' ? <>
          {accessError && <p role="alert">{accessError}</p>}
          {ownRequest &&
            <LeaderAccessStatus request={ownRequest} checking={refreshPhase === 'checking'} groupAvailable={leaderGroups.length > 0}
              stillPending={refreshPhase === 'pending'} canRetry={Boolean(accessError)} onRefresh={()=>{
                if (refreshPhase === 'checking') return;
                setRequestRefresh({userId:session.user.id, phase:'checking'});
                setProfileRevision(value=>value+1);
              }} />}
          {!access && !accessError && !ownRequest && <p role="status">Carregando eventos…</p>}
          {access && <>
            <p>Olá, {access.name}.</p>
            {canShowLeaderRequest && <LeaderAccessRequest key={session.user.id} api={client} name={access.name}
              onSubmitted={request => {
                setRequestState({userId:session.user.id,request});
                setProfileRevision(value=>value+1);
              }} />}
            {portalKey && hasAdministrativeAccess && <p><a href={appPath}>Abrir painel administrativo</a></p>}
            {canManage && <nav className="dashboard-shortcuts" aria-label="Atalhos do painel">
              <a href="#dashboard-financial-report">Resumo financeiro</a>
              <a href="#dashboard-financial-operations">Conferência e repasses</a>
              {globalAdmin && <>
                <a href="#dashboard-lots">Lotes e garantias</a>
                <a href="#dashboard-leader-requests">Solicitações de acesso</a>
              </>}
              {leaderGroups.length>0 && <a href="#novo-lancamento-financeiro"
                onClick={()=>{
                  const form=document.getElementById('novo-lancamento-financeiro');
                  if (form instanceof HTMLDetailsElement) form.open=true;
                }}>Novo lançamento</a>}
            </nav>}
            {leaderPilot && !leaderGroups.length && !access.organizations.length && !ownRequest && !canShowLeaderRequest &&
              <p>{access.hasLeaderMembership ? 'Seu vínculo foi registrado. O painel ficará disponível quando o grupo do retiro estiver atribuído.'
                : !session.user.email_confirmed_at ? 'Confirme seu e-mail antes de solicitar acesso.' : 'O painel está disponível para líderes vinculados.'}</p>}
            {globalAdmin && <p>{access.roles.join(' · ')}</p>}
            {!globalAdmin && !portalKey && access.events.length>1 && <label className="event-scope">Selecione o evento
              <select value={eventId ?? ''} onChange={change=>setChosenEvent(change.target.value)}>
                <option value="">Escolher evento</option>
                {access.events.map(event=><option key={event.id} value={event.id}>{event.name}</option>)}
              </select>
            </label>}
            {portalKey && !leaderPilot && <p>O cadastro de participantes é feito pela congregação.</p>}
            {leaderGroups.length > 0 && <div>
              <h2>Minhas congregações</h2>
              <ul>{leaderGroups.map(({group_id, group}) => {
                if (!group) return null;
                const branding = findEventBranding(group.event?.branding_key);
                return <li key={group_id}><span className="event-label">
                  {branding && <img src={branding.assets.blueMark} alt="" width="356" height="427" />}
                  {group.church?.name ?? group.name} · {group.event?.name ?? 'Evento'}
                </span>
                  {access.groupLeaders.some(item=>item.group_id===group_id) && <small>
                    Responsáveis {access.groupLeaders.filter(item=>item.group_id===group_id).map(item=>item.leader_name).join(', ')}
                  </small>}
                </li>;
              })}</ul>
            </div>}
            {!leaderPilot && registrations.length > 0 && <div>
              <h2>Minhas inscrições</h2>
              {registrations.map(item => {
                const branding = findEventBranding(item.group?.event?.branding_key);
                return <div key={item.id}>
                  {branding && <EventBrand theme={branding} variant="card" />}
                  <p>{item.group?.event?.name} · {item.group?.name}</p>
                  <ParticipantPayments key={access.userId + item.id} api={client} registrationId={item.id} />
                </div>;
              })}
            </div>}
            {!leaderGroups.length && access.roles.includes('Líder') && !eventId && <p>Aguardando vínculo a uma congregação e um evento.</p>}
            {portalKey && !access.portal && <p>O acesso a este evento está indisponível no momento.</p>}
            {portalKey && !leaderPilot && access.portal && !access.portal.participant_form && !leaderGroups.length && !registrations.length &&
              <p>{access.portal.event_status==='draft' ? 'Inscrições fechadas.' : 'Aguardando vínculo a uma congregação neste evento.'}</p>}
            {!portalKey && !globalAdmin && !access.events.length && <p>Sua conta está pronta. <a href={eventLoginPath(altaFrequencia2027)}>Acessar Alta Frequência 2027</a></p>}
          </>}
          <button disabled={busy} onClick={signOut}>Sair</button>
          {access && globalAdmin && <FinancialLotSchedule api={client} readOnly={access.financialPaused} events={access.events} revision={reportRevision} onChanged={()=>setReportRevision(value=>value+1)} />}
          {access && canManage && <Suspense key={'financial:' + access.userId + ':' + eventId} fallback={<p role="status">Carregando painel financeiro…</p>}>
            <FinancialReport api={client} scopeEventId={eventId} refreshKey={catalogRevision + reportRevision} />
          </Suspense>}
          {access && leaderPilot && leaderGroups.length > 0 && <LeaderContact key={access.userId} api={client} email={session.user.email} />}
          {access && (globalAdmin || leaderGroups.length > 0) && <FinancialOperations api={client} userId={access.userId} revision={catalogRevision+reportRevision} admin={globalAdmin}
            groups={leaderGroups.flatMap(({group_id,group})=>group ? [{id:group_id,label:group.church?.name ?? group.name}] : [])}
            onChanged={()=>setReportRevision(value=>value+1)} />}
          {access && (globalAdmin || leaderGroups.length > 0) && <PaymentReview readOnly={access.financialPaused} admin={globalAdmin} key={'review:' + access.userId + ':' + eventId} api={client}
            groupIds={leaderGroups.map(group=>group.group_id)} onReviewed={()=>setReportRevision(value=>value+1)} />}
          {access && leaderGroups.length > 0 && <details className="catalog" id="financial-registration-history"><summary>Histórico por inscrição</summary><ManagedPayments key={'manage-payments:' + access.userId + ':' + eventId} api={client} readOnly={access.financialPaused} userId={access.userId}
            groups={leaderGroups.flatMap(({group_id,group})=>group ? [{
              id:group_id,eventId:group.event_id,label:`${group.church?.name ?? group.name} · ${group.event?.name ?? 'Evento'}`,
            }] : [])} refreshKey={reportRevision} onChanged={()=>setReportRevision(value=>value+1)} /></details>}
          {access && globalAdmin && <LeaderAccessAdmin key={access.userId} api={client} onOverview={setOverview} />}
          {access && globalAdmin && <Suspense key={'catalog:' + access.userId} fallback={<p role="status">Carregando cadastros…</p>}>
            <Catalog api={client} financialPaused={access.financialPaused} organizations={access.organizations} onEventsChange={refreshEvents} />
          </Suspense>}
          {access && canManage &&
            <Invitations paused={access.financialPaused} key={'invitations:' + access.userId + ':' + eventId} api={client} userId={access.userId} organizations={globalAdmin ? access.organizations : []}
              onPriceChanged={()=>setReportRevision(value=>value+1)}
              leaderGroupIds={leaderGroups.map(group=>group.group_id)} catalogRevision={catalogRevision} />}
        </> :
        <form key={mode} onSubmit={submit}>
          {leaderEntry && wantsLeaderRequest && mode==='login' && <p className="auth-hint">Entre com seu e-mail confirmado para pedir acesso à sua congregação.</p>}
          {mode === 'signup' && <>
            <p className="auth-hint">{leaderEntry ? 'Crie sua conta. A congregação será escolhida depois de confirmar o e-mail.'
              : loginBranding ? 'Confirme seu e-mail para acessar o retiro.' : 'Confirme seu e-mail para acessar o cadastro da plataforma.'}</p>
            <label>Nome completo<input name="name" autoComplete="name" autoCapitalize="words" maxLength={120} required /></label>
          </>}
          {mode !== 'reset' && <label>E-mail<input name="email" type="email" autoComplete="username" required /></label>}
          {leaderEntryScreen && (mode==='login' || mode==='signup') ?
            <PasswordInput name="password" label={mode==='signup'?'Criar senha':'Senha'} newPassword={mode==='signup'}
              help={mode==='signup'?'Use pelo menos 12 caracteres.':undefined} /> :
            mode !== 'request' && <label>{mode === 'reset' ? 'Nova senha' : 'Senha'}
            <input name="password" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} minLength={mode === 'login' ? undefined : 8} required />
          </label>}
          {mode === 'signup' && (leaderEntry ? <PasswordInput name="confirmPassword" label="Confirmar senha" newPassword />
            : <label>Confirme a senha<input name="confirmPassword" type="password" autoComplete="new-password" minLength={8} required /></label>)}
          <button disabled={busy}>{busy ? 'Aguarde…' : mode === 'login' ? 'Entrar' : mode === 'signup' ? 'Criar conta' : mode === 'request' ? 'Enviar instruções' : 'Salvar senha'}</button>
          {(mode === 'login' || mode === 'request') && <button type="button" className="secondary" disabled={busy} onClick={() => {
            setMessage('');
            setMode(mode === 'login' ? 'request' : 'login');
          }}>{mode === 'login' ? 'Esqueci minha senha' : 'Voltar ao login'}</button>}
        </form>}
      <p role="status">{message}</p>
      {!session && ready && mode === 'signup' && !leaderEntry && <p className="auth-switch">Já tem cadastro? <a href={loginPath}>Entrar na minha conta</a></p>}
      {ready && leaderEntryScreen && mode==='login' && !wantsLeaderRequest &&
        <p className="leader-entry-invite-note">Recebeu um convite individual? Abra o link que a administração enviou.</p>}
      {!session && callbackError && mode === 'login' && <p role="alert">
        Este link expirou, já foi utilizado ou está incompleto. Se você já confirmou o cadastro, entre com sua senha. Se ainda precisa confirmar o e-mail, peça um novo link à administração.
      </p>}
    </section>
    </main>
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch(() => {
    // Browsing remains available when the browser blocks service workers.
  });
}
