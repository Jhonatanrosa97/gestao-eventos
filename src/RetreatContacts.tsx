import { useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

export const contactRelationships = {
  responsavel:'Responsável',
  familiar:'Familiar',
  amizade:'Amigo ou amiga',
  outro:'Outro',
};

export type RetreatContactData = {
  participant_phone:string|null;
  emergency_contact_name:string|null;
  emergency_contact_phone:string|null;
  emergency_contact_relationship:keyof typeof contactRelationships|null;
};

export function ManagedParticipantFields({name,age,contact}:{
  name?:string; age?:number; contact?:RetreatContactData|null;
}) {
  return <>
    <label>Nome completo<input name="name" minLength={2} maxLength={120} defaultValue={name} required /></label>
    <div className="catalog-grid">
      <label>Idade<input name="age" type="number" min="0" max="120" defaultValue={age} required /></label>
      <label>Telefone com DDD<input name="phone" type="tel" maxLength={25} defaultValue={contact?.participant_phone ?? ''} required /></label>
      <label>Nome do contato de emergência<input name="emergencyName" minLength={2} maxLength={120}
        defaultValue={contact?.emergency_contact_name ?? ''} required /></label>
      <label>Telefone de emergência com DDD<input name="emergencyPhone" type="tel" maxLength={25}
        defaultValue={contact?.emergency_contact_phone ?? ''} required /></label>
      <label>Vínculo com o participante<select name="relationship" defaultValue={contact?.emergency_contact_relationship ?? ''} required>
        <option value="" disabled>Selecione</option>
        {Object.entries(contactRelationships).map(([value,label])=><option key={value} value={value}>{label}</option>)}
      </select></label>
    </div>
  </>;
}

export function participantFields(fields:FormData) {
  const value=(name:string)=>String(fields.get(name) ?? '').trim();
  return {
    p_name:value('name'),p_age:Number(value('age')),p_phone:value('phone'),
    p_emergency_name:value('emergencyName'),p_emergency_phone:value('emergencyPhone'),
    p_emergency_relationship:value('relationship'),
  };
}

export function RegistrationContacts({api,registrationId,editor}: {
  api:SupabaseClient;registrationId:string;editor?:{name:string;age:number;onSaved:()=>void};
}) {
  const [contact,setContact] = useState<RetreatContactData|null>(null);
  const [open,setOpen] = useState(false);
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState(false);
  const [editing,setEditing] = useState(false);
  const [saving,setSaving] = useState(false);
  const [message,setMessage] = useState('');

  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || saving) return;
    setSaving(true);
    const fields=participantFields(new FormData(event.currentTarget));
    try {
      const {error}=await api.rpc('update_managed_participant',{p_registration:registrationId,...fields});
      if (error) throw error;
      setEditing(false);
      setOpen(false);
      setMessage('Cadastro do participante atualizado.');
      editor.onSaved();
    } catch (error) {
      setMessage(error && typeof error==='object' && 'code' in error && error.code==='PT503'
        ? 'A pausa financeira ainda bloqueia a gravação dos dados do participante.'
        : 'Não foi possível atualizar o cadastro. Confira os dados e seu vínculo com a congregação.');
    } finally {
      setSaving(false);
    }
  }

  async function toggle() {
    if (open) {
      setOpen(false);
      setEditing(false);
      return;
    }
    setMessage('');
    setOpen(true);
    setLoading(true);
    setError(false);
    setContact(null);
    try {
      const result = await api.rpc('read_registration_retreat_contacts',{p_registration:registrationId}).maybeSingle<RetreatContactData>();
      if (result.error) throw result.error;
      setContact(result.data);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  return <div className="registration-contacts">
    <button type="button" className="secondary" disabled={loading || saving} aria-expanded={open}
      onClick={()=>void toggle()}>{open ? 'Ocultar contatos' : 'Ver contatos do retiro'}</button>
    {open && (loading ? <p role="status">Carregando contatos…</p>
      : error ? <p role="alert">Não foi possível consultar os contatos.</p>
      : contact ? <dl>
        <div><dt>Telefone do participante</dt><dd><a href={'tel:'+contact.participant_phone}>{contact.participant_phone}</a></dd></div>
        <div><dt>Contato de emergência</dt><dd>{contact.emergency_contact_name}
          {contact.emergency_contact_relationship && ' · '+contactRelationships[contact.emergency_contact_relationship]}</dd></div>
        <div><dt>Telefone de emergência</dt><dd><a href={'tel:'+contact.emergency_contact_phone}>{contact.emergency_contact_phone}</a></dd></div>
      </dl> : <p>Contatos ainda não informados.</p>)}
    {open && contact && editor && (editing ? <form onSubmit={save}>
      <ManagedParticipantFields name={editor.name} age={editor.age} contact={contact} />
      <button disabled={saving}>Salvar cadastro</button>
      <button type="button" className="secondary" disabled={saving} onClick={()=>setEditing(false)}>Cancelar</button>
    </form> : <button type="button" className="secondary" onClick={()=>setEditing(true)}>Editar cadastro</button>)}
    <p className="app-feedback" role="status">{message}</p>
  </div>;
}
