import type { EventStatus } from './eventStatus';
import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { currency } from './money';
import { contactRelationships, type RetreatContactData } from './RetreatContacts';

export type EventPortal = {
  event_id:string;
  event_status:EventStatus;
  declared_age:number|null;
  participant_form:boolean;
  leader_name:string|null;
  signup_price_cents:number|null;
};

type Leader = {church_id:string;church_name:string;group_id:string;leader_id:string;leader_name:string};

export function ParticipantProfile({api,eventKey,portal,name,enrolled,onSaved}: {
  api:SupabaseClient;eventKey:string;portal:EventPortal;name:string;enrolled:boolean;onSaved:()=>void;
}) {
  const [leaders,setLeaders] = useState<Leader[]|null>(null);
  const [church,setChurch] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [message,setMessage] = useState('');
  const [contacts,setContacts] = useState<RetreatContactData|null>(null);
  const [contactState,setContactState] = useState<'loading'|'ready'|'error'>('loading');
  const [contactRevision,setContactRevision] = useState(0);
  const canEnroll = portal.event_status==='open' && portal.signup_price_cents!==null && !enrolled;
  const churches = Array.from(new Map(leaders?.map(item=>[item.church_id,item.church_name])).entries());
  const choosingLeader = canEnroll && churches.length>0;

  useEffect(()=>{
    if (!canEnroll) return;
    let current = true;
    void api.rpc('list_portal_leaders',{p_key:eventKey}).then(({data,error})=>{
      if (!current) return;
      if (error || !Array.isArray(data)) setError('Não foi possível carregar as congregações. Atualize a página para tentar novamente.');
      else setLeaders(data as Leader[]);
    });
    return ()=>{current=false;};
  },[api,eventKey,canEnroll]);

  useEffect(()=>{
    let current = true;
    async function loadContacts() {
      setContactState('loading');
      try {
        const result = await api.rpc('read_my_retreat_contacts',{p_key:eventKey}).maybeSingle<RetreatContactData>();
        if (result.error) throw result.error;
        if (current) {
          setContacts(result.data);
          setContactState('ready');
        }
      } catch {
        if (current) setContactState('error');
      }
    }
    void loadContacts();
    return ()=>{current=false;};
  },[api,eventKey,contactRevision]);

  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const rawAge = String(form.get('age') ?? '').trim();
    const age = Number(rawAge);
    const leader = leaders?.find(item=>item.church_id===church && item.leader_id===form.get('leader'));
    if (!rawAge || !Number.isInteger(age) || age<0 || age>120 || (choosingLeader && !leader)) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const {error} = await api.rpc('save_retreat_participant_profile',{
        p_key:eventKey,p_age:age,p_group:choosingLeader ? leader?.group_id : null,
        p_leader:choosingLeader ? leader?.leader_id : null,
        p_expected_price:choosingLeader ? portal.signup_price_cents : null,
        p_phone:form.get('phone'),p_emergency_name:form.get('emergencyName'),
        p_emergency_phone:form.get('emergencyPhone'),p_emergency_relationship:form.get('emergencyRelationship'),
      });
      if (error) {
        setError(error.code==='23505'
          ? 'Já existe uma inscrição para este evento. Fale com a organização se precisar trocar de líder.'
          : error.code==='23514'
            ? 'Confira o nome do contato, o vínculo e os dois telefones com DDD.'
          : error.code==='22023' && choosingLeader
            ? 'As condições da inscrição mudaram. Atualize a página antes de tentar novamente.'
            : 'Não foi possível salvar. Confira os dados e se o líder ainda está disponível.');
        return;
      }
      setMessage(choosingLeader ? 'Inscrição concluída.' : 'Dados salvos.');
      onSaved();
    } catch {
      setError('Não foi possível salvar agora. Tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="participant-profile">
    <h2>Meu cadastro do retiro</h2>
    {!canEnroll && !enrolled && <p className="registration-note"><strong>Inscrições fechadas.</strong> Você já pode completar seus dados. A escolha da congregação e do líder ficará disponível quando as inscrições abrirem.</p>}
    {canEnroll && leaders?.length===0 && <p>Nenhuma congregação com líder disponível. Aguarde a organização do retiro.</p>}
    {canEnroll && !leaders && !error && <p role="status">Carregando congregações…</p>}
    {portal.leader_name && <p>Seu líder neste evento <strong>{portal.leader_name}</strong></p>}
    {contactState==='loading' && <p role="status">Carregando seus contatos…</p>}
    {contactState==='error' && <div>
      <p role="alert">Não foi possível consultar seus contatos.</p>
      <button className="secondary" onClick={()=>setContactRevision(value=>value+1)}>Tentar novamente</button>
    </div>}
    {contactState==='ready' && <form onSubmit={save}>
      <fieldset className="retreat-profile-fields">
        <legend>Seus dados</legend>
        <label>Nome completo<input value={name} autoComplete="name" readOnly /></label>
        <label>Idade<input type="number" name="age" min={0} max={120} step={1} defaultValue={portal.declared_age ?? ''} required /></label>
        <label>Seu telefone com DDD<input type="tel" name="phone" autoComplete="tel" maxLength={25} defaultValue={contacts?.participant_phone ?? ''} required /></label>
      </fieldset>
      <fieldset className="retreat-profile-fields">
        <legend>Contato de emergência</legend>
        <p>Informe quem devemos chamar se você precisar de ajuda. Para menores de 18 anos, prefira informar um responsável.</p>
        <label>Nome do contato<input name="emergencyName" autoComplete="section-emergency name" minLength={2} maxLength={120}
          defaultValue={contacts?.emergency_contact_name ?? ''} required /></label>
        <label>Telefone do contato com DDD<input type="tel" name="emergencyPhone" autoComplete="section-emergency tel" maxLength={25}
          defaultValue={contacts?.emergency_contact_phone ?? ''} required /></label>
        <label>Vínculo com o participante<select name="emergencyRelationship" defaultValue={contacts?.emergency_contact_relationship ?? ''} required>
          <option value="">Selecione o vínculo</option>
          {Object.entries(contactRelationships).map(([id,label])=><option key={id} value={id}>{label}</option>)}
        </select></label>
        <p className="auth-hint">Após sua inscrição, o líder responsável e a administração poderão consultar esses contatos.</p>
      </fieldset>
      {choosingLeader && <>
        {portal.signup_price_cents!==null && <p className="auth-hint">Valor da inscrição <strong>{currency.format(portal.signup_price_cents/100)}</strong></p>}
        <label>Congregação<select value={church} onChange={event=>setChurch(event.target.value)} required>
          <option value="">Selecione sua congregação</option>
          {churches.map(([id,name])=><option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>Líder responsável<select key={church} name="leader" defaultValue="" disabled={!church} required>
          <option value="">Selecione seu líder</option>
          {leaders?.filter(item=>item.church_id===church).map(item=><option key={item.leader_id} value={item.leader_id}>{item.leader_name}</option>)}
        </select></label>
      </>}
      <button disabled={busy || (canEnroll && !leaders)}>{busy ? 'Salvando…' : choosingLeader ? 'Confirmar minha inscrição' : 'Salvar meus dados'}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    <p role="status">{message}</p>
  </div>;
}
