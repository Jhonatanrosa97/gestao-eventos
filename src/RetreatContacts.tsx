import { useState } from 'react';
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

export function RegistrationContacts({api,registrationId}: {api:SupabaseClient;registrationId:string}) {
  const [contact,setContact] = useState<RetreatContactData|null>(null);
  const [open,setOpen] = useState(false);
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState(false);

  async function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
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
    <button type="button" className="secondary" disabled={loading} aria-expanded={open}
      onClick={()=>void toggle()}>{open ? 'Ocultar contatos' : 'Ver contatos do retiro'}</button>
    {open && (loading ? <p role="status">Carregando contatos…</p>
      : error ? <p role="alert">Não foi possível consultar os contatos.</p>
      : contact ? <dl>
        <div><dt>Telefone do participante</dt><dd><a href={'tel:'+contact.participant_phone}>{contact.participant_phone}</a></dd></div>
        <div><dt>Contato de emergência</dt><dd>{contact.emergency_contact_name}
          {contact.emergency_contact_relationship && ' · '+contactRelationships[contact.emergency_contact_relationship]}</dd></div>
        <div><dt>Telefone de emergência</dt><dd><a href={'tel:'+contact.emergency_contact_phone}>{contact.emergency_contact_phone}</a></dd></div>
      </dl> : <p>Contatos ainda não informados.</p>)}
  </div>;
}
