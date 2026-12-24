import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import { appPath } from './eventBranding';
import { InvitationAcceptance } from './Invitations';
import './invitation-onboarding.css';

type Props = {
  api: SupabaseClient;
  token: string;
  session: Session | null;
  onExit: (accepted: boolean) => void;
};
type Invitation =
  | { status: 'available'; email: string; church_name: string }
  | { status: 'unavailable' | 'accepted'; email: null; church_name: null };
type LoadState =
  | { status: 'loading' | 'error' }
  | { status: 'ready'; invitation: Invitation | null; legacyLeader:boolean };

export function InvitationOnboarding(props: Props) {
  const { api, token, onExit } = props;
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function readInvite() {
      try {
        const { data, error } = await api.rpc('read_congregation_leader_invitation', { p_token: token })
          .abortSignal(controller.signal).maybeSingle<Invitation>();
        if (error) throw error;
        const legacy = data ? null : await api.rpc('is_active_leader_invitation',{p_token:token})
          .abortSignal(controller.signal);
        if (legacy?.error) throw legacy.error;
        if (!controller.signal.aborted) setLoad({status:'ready',invitation:data,legacyLeader:legacy?.data===true});
      } catch {
        if (!controller.signal.aborted) setLoad({ status: 'error' });
      }
    }
    void readInvite();
    return () => controller.abort();
  }, [api, token, attempt]);

  if (load.status !== 'ready') {
    return <>
      <h1 id="title">Convite para o Evento em Dia</h1>
      {load.status === 'loading' ? <p role="status">Verificando convite…</p> :
        <>
          <p role="alert">Não foi possível verificar o convite. Confira sua conexão e tente novamente.</p>
          <button type="button" onClick={() => {
            setLoad({ status: 'loading' });
            setAttempt(value => value + 1);
          }}>Tentar novamente</button>
        </>}
    </>;
  }

  if (!load.invitation) {
    return <>
      <h1 id="title">{load.legacyLeader ? 'Convite para líder' : 'Convite indisponível'}</h1>
      {load.legacyLeader ? <InvitationAcceptance {...props} /> : <>
        <p>Peça à administração um convite de líder válido. O cadastro de participantes é feito pela congregação.</p>
        <button type="button" onClick={()=>onExit(false)}>Ir para o aplicativo</button>
      </>}
    </>;
  }

  if (load.invitation.status !== 'available') {
    const accepted = load.invitation.status === 'accepted';
    return <>
      <h1 id="title">{accepted ? 'Vínculo concluído' : 'Convite indisponível'}</h1>
      <p>{accepted ? 'Seu acesso de líder já está vinculado.' : 'O convite expirou, foi substituído ou já foi usado. Peça à administração para conferir seu acesso.'}</p>
      <button type="button" onClick={() => onExit(accepted)}>Ir para o aplicativo</button>
    </>;
  }

  return <LeaderInvitationForm {...props} invitation={load.invitation} />;
}

type FormMode = 'signup' | 'signin' | 'confirm';
type FormErrors = { name?: string; password?: string; repeat?: string };

function LeaderInvitationForm({ api, token, session, onExit, invitation }: Props & {
  invitation: Extract<Invitation, { status: 'available' }>;
}) {
  const [mode, setMode] = useState<FormMode>('signup');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [copyResult, setCopyResult] = useState('');
  const [errors, setErrors] = useState<FormErrors>({});
  const confirmationTitle = useRef<HTMLHeadingElement>(null);
  const matchingSession = session?.user.email?.toLowerCase() === invitation.email.toLowerCase();
  const confirmedSession = Boolean(matchingSession && session?.user.email_confirmed_at);

  useEffect(() => {
    if (mode === 'confirm' && !session) confirmationTitle.current?.focus();
  }, [mode, session]);

  function changeMode(next: FormMode) {
    setErrors({});
    setMessage('');
    setMode(next);
  }

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const name = String(fields.get('name') ?? '').trim();
    const password = String(fields.get('password') ?? '');
    const signingUp = mode === 'signup';
    const issues: FormErrors = {};
    if (signingUp && (!name || name.length > 120)) issues.name = 'Informe seu nome completo, com até 120 caracteres.';
    if (!password) issues.password = 'Informe uma senha.';
    else if (signingUp && password.length < 8) issues.password = 'Use pelo menos 8 caracteres.';
    if (signingUp && String(fields.get('repeat') ?? '') !== password) issues.repeat = 'As senhas devem ser iguais.';
    setErrors(issues);
    setMessage('');
    const firstInvalid = Object.keys(issues)[0];
    if (firstInvalid) {
      const input = form.elements.namedItem(firstInvalid);
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }

    setBusy(true);
    try {
      // O valor usado pela autenticação é a resposta do servidor, não o formulário.
      const { error } = signingUp ? await api.auth.signUp({
        email: invitation.email,
        password,
        options: {
          emailRedirectTo: new URL(appPath, location.origin).href,
          data: { account_display_name: name },
        },
      }) : await api.auth.signInWithPassword({ email: invitation.email, password });
      if (error) {
        if (error.code === 'email_not_confirmed') changeMode('confirm');
        else if (error.status === 429) setMessage('Muitas tentativas. Aguarde um pouco antes de tentar novamente.');
        else if (error.code === 'weak_password') setErrors({ password: 'Escolha uma senha mais forte e tente novamente.' });
        else if (error.code === 'user_already_exists' || error.code === 'email_exists') {
          changeMode('signin');
          setMessage('Já existe uma conta com este e-mail. Entre com a sua senha.');
        } else {
          setMessage(signingUp ? 'Não foi possível criar a conta agora. Tente novamente ou entre se já tiver cadastro.'
            : 'Não foi possível entrar. Confira a senha ou recupere o acesso na tela de login.');
        }
        return;
      }
      if (signingUp) changeMode('confirm');
    } catch {
      setMessage('Não foi possível conectar ao Evento em Dia. Confira sua conexão e tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  async function accept() {
    if (busy || !confirmedSession) return;
    setBusy(true);
    setMessage('');
    try {
      const { error } = await api.rpc('accept_congregation_leader_onboarding', { p_token: token });
      if (error) {
        setMessage(error.code === '22023' || error.code === '42501'
          ? 'O convite está indisponível para esta conta. Peça à administração para conferir o vínculo.'
          : 'Não foi possível concluir o vínculo agora. Tente novamente.');
        return;
      }
      onExit(true);
    } catch {
      setMessage('Não foi possível concluir o vínculo agora. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  async function switchAccount() {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const { error } = await api.auth.signOut({ scope: 'local' });
      if (error) throw error;
      changeMode('signin');
    } catch {
      setMessage('Não foi possível sair da conta atual. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  async function copyInvitation() {
    const link = new URL(appPath, location.origin);
    link.hash = new URLSearchParams({ convite: token }).toString();
    try {
      await navigator.clipboard.writeText(link.href);
      setCopyResult('Convite copiado. Abra no mesmo navegador em que você confirmou o e-mail.');
    } catch {
      setCopyResult('Volte à mensagem do WhatsApp e abra o link original no navegador em que você confirmou o e-mail.');
    }
  }

  if (!session && mode === 'confirm') {
    return <div className="onboarding-confirmation">
      <svg className="onboarding-envelope" viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <rect x="4" y="10" width="40" height="28" rx="4" stroke="currentColor" strokeWidth="2.4" />
        <path d="m6 13 15 12a5 5 0 0 0 6 0l15-12" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
      <h1 id="title" tabIndex={-1} ref={confirmationTitle}>Confirme seu e-mail</h1>
      <p>Se a conta for nova, você receberá um link de confirmação neste endereço.</p>
      <p className="onboarding-recipient">{invitation.email}</p>
      <p>Depois de confirmar, volte a este convite no mesmo navegador. Veja também o spam.</p>
      <button className="onboarding-primary" type="button" onClick={() => changeMode('signin')}>Já confirmei, quero entrar</button>
      <button className="onboarding-text-button" type="button" onClick={copyInvitation}>Copiar link do convite</button>
      <p className="onboarding-small" role="status">{copyResult}</p>
    </div>;
  }

  const signingUp = mode === 'signup' && !session;
  return <div className="onboarding-form">
    <h1 id="title">{session ? 'Aceite seu convite de líder' : signingUp ? 'Crie seu acesso de líder' : 'Entre para aceitar o convite'}</h1>
    <dl className="onboarding-context">
      <div><dt>Congregação</dt><dd>{invitation.church_name}</dd></div>
      <div><dt>Acesso</dt><dd>Líder</dd></div>
    </dl>
    {session ? <div className="onboarding-session">
      {confirmedSession ? <>
        <p>Vincule sua conta <strong>{invitation.email}</strong> a esta congregação.</p>
        <button className="onboarding-primary" type="button" disabled={busy} onClick={accept}>
          {busy ? 'Vinculando…' : 'Aceitar convite'}
        </button>
      </> : <p>{matchingSession ? 'Confirme o e-mail do convite para continuar.'
        : 'Você está com outra conta aberta. Entre com o e-mail indicado neste convite.'}</p>}
      <button className="onboarding-text-button" type="button" disabled={busy} onClick={switchAccount}>Trocar de conta</button>
    </div> : <form key={mode} onSubmit={authenticate} noValidate aria-busy={busy}>
      {signingUp && <label htmlFor="invite-name">Nome completo
        <input id="invite-name" name="name" autoComplete="name" autoCapitalize="words" maxLength={120}
          required aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? 'invite-name-error' : undefined} />
        {errors.name && <span className="onboarding-error" id="invite-name-error">{errors.name}</span>}
      </label>}
      <label htmlFor="invite-email">E-mail do convite
        <input type="email" id="invite-email" value={invitation.email} readOnly autoComplete="username" spellCheck={false} />
      </label>
      <PasswordInput name="password" label={signingUp ? 'Criar senha' : 'Senha'}
        newPassword={signingUp} error={errors.password} help={signingUp ? 'Use pelo menos 8 caracteres.' : undefined} />
      {signingUp && <PasswordInput name="repeat" label="Confirmar senha" newPassword error={errors.repeat} />}
      <button className="onboarding-primary" disabled={busy}>
        {busy ? (signingUp ? 'Criando conta…' : 'Entrando…') : signingUp ? 'Criar conta' : 'Entrar para aceitar'}
      </button>
      <button className="onboarding-text-button" type="button" disabled={busy}
        onClick={() => changeMode(signingUp ? 'signin' : 'signup')}>
        {signingUp ? 'Já tenho conta' : 'Criar conta'}
      </button>
    </form>}
    {message && <p className="onboarding-error onboarding-message" role="alert">{message}</p>}
    {signingUp && <p className="onboarding-small">Guarde o link do WhatsApp para voltar após confirmar o e-mail.</p>}
    <button className="onboarding-text-button onboarding-back" type="button" disabled={busy} onClick={() => onExit(false)}>Voltar ao login</button>
  </div>;
}

export function PasswordInput({ name, label, newPassword, error, help }: {
  name: 'password' | 'repeat' | 'confirmPassword';
  label: string;
  newPassword: boolean;
  error?: string;
  help?: string;
}) {
  const [visible, setVisible] = useState(false);
  const id = 'invite-' + name;
  return <div className="onboarding-password">
    <label htmlFor={id}>{label}</label>
    <div className="onboarding-password-box">
      <input id={id} name={name} type={visible ? 'text' : 'password'} required
        autoComplete={newPassword ? 'new-password' : 'current-password'} autoCapitalize="none" spellCheck={false}
        aria-invalid={Boolean(error)} aria-describedby={error || help ? id + '-message' : undefined} />
      <button type="button" className="onboarding-text-button" aria-controls={id} aria-pressed={visible}
        aria-label={name === 'password' ? 'Mostrar senha' : 'Mostrar confirmação de senha'}
        onClick={() => setVisible(value => !value)}>{visible ? 'Ocultar' : 'Mostrar'}</button>
    </div>
    {(error || help) && <p id={id + '-message'} className={error ? 'onboarding-error' : 'onboarding-small'}>{error ?? help}</p>}
  </div>;
}
