import { useEffect, useState, type FormEvent } from 'react';
import type { Session, SupabaseClient } from '@supabase/supabase-js';

export function LeaderFirstAccess({api,token,session,onExit}:{
  api:SupabaseClient; token:string; session:Session|null; onExit:(accepted:boolean)=>void;
}) {
  const [invite,setInvite] = useState<{leader_name:string;church_name:string}|null|undefined>(undefined);
  const [status,setStatus] = useState('');
  const [busy,setBusy] = useState(false);

  useEffect(()=>{
    let current = true;
    async function check() {
      try {
        const {data,error} = await api.rpc('read_leader_first_access',{p_token:token}).maybeSingle<{leader_name:string;church_name:string}>();
        if (error) throw error;
        if (current) setInvite(data);
      } catch {
        if (current) {
          setInvite(null);
          setStatus('Não foi possível verificar o convite.');
        }
      }
    }
    void check();
    return ()=>{current=false;};
  },[api,token,session?.user.id]);

  async function send(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !invite) return;
    const email = String(new FormData(event.currentTarget).get('email')).trim();
    setBusy(true);
    setStatus('');
    try {
      const redirect = new URL(location.pathname,location.origin);
      redirect.search = location.search;
      const {error} = await api.auth.signInWithOtp({email,options:{emailRedirectTo:redirect.href}});
      if (error) throw error;
      setStatus('Abra o link recebido no e-mail neste navegador. Depois, volte a esta aba para definir a senha.');
    } catch {
      setStatus('Não foi possível enviar o e-mail. Confira o endereço e tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  async function finish(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !invite || !session?.user.email_confirmed_at) return;
    const fields = new FormData(event.currentTarget);
    const password = String(fields.get('password'));
    if (password !== fields.get('confirmPassword')) {
      setStatus('As senhas precisam ser iguais.');
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      const {error:passwordError} = await api.auth.updateUser({password});
      if (passwordError) {
        setStatus('Não foi possível definir a senha. Confira os requisitos ou use a recuperação de senha se você já tinha conta.');
        return;
      }
      const {error} = await api.rpc('accept_leader_first_access',{p_token:token});
      if (error) {
        setStatus('A senha foi salva, mas o vínculo não foi concluído. Confira o e-mail e o convite com a organização.');
        return;
      }
      onExit(true);
    } catch {
      setStatus('Não foi possível concluir o primeiro acesso. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  async function switchAccount() {
    if (busy) return;
    setBusy(true);
    setStatus('');
    try {
      const {error} = await api.auth.signOut({scope:'local'});
      if (error) throw error;
    } catch {
      setStatus('Não foi possível trocar de conta.');
    } finally {
      setBusy(false);
    }
  }

  return <div>
    {invite && <div className="catalog">
      <p><strong>{invite.leader_name}</strong></p>
      <p>Congregação <strong>{invite.church_name}</strong></p>
    </div>}
    {invite===undefined ? <p role="status">Verificando convite…</p> :
      !invite ? <p>Este convite está indisponível. Solicite um novo link à organização.</p> :
      session ? <>
        <p>Conta em uso <strong>{session.user.email}</strong></p>
        {session.user.email_confirmed_at ? <form onSubmit={finish}>
          <label>Nova senha<input name="password" type="password" autoComplete="new-password" minLength={8} required /></label>
          <label>Confirme a nova senha<input name="confirmPassword" type="password" autoComplete="new-password" minLength={8} required /></label>
          <button disabled={busy}>Definir senha e acessar</button>
        </form> : <p>Confirme seu e-mail para continuar.</p>}
        <button type="button" className="secondary" disabled={busy} onClick={switchAccount}>Usar outro e-mail</button>
      </> : <form onSubmit={send}>
        <label>E-mail de acesso<input name="email" type="email" autoComplete="email" maxLength={254} required /></label>
        <button disabled={busy}>Enviar link de confirmação</button>
      </form>}
    <p role="status">{status}</p>
    <button type="button" className="secondary" disabled={busy} onClick={()=>onExit(false)}>Voltar ao login</button>
  </div>;
}
