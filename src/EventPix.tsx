import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';

const keyTypes = {cpf:'CPF',cnpj:'CNPJ',email:'E-mail',phone:'Telefone',random:'Chave aleatória'};
export type EventPaymentSettings = {
  event_id: string;
  pix_key_type: keyof typeof keyTypes | null;
  pix_key: string | null;
  recipient_name: string | null;
  bank_name: string | null;
  instructions: string | null;
  accepts_receipts: boolean;
  is_test: boolean;
};

export const paymentSettingsFields = 'event_id,pix_key_type,pix_key,recipient_name,bank_name,instructions,accepts_receipts,is_test';

export function EventPaymentEditor({api,events,readOnly}:{api:SupabaseClient;events:{id:string;name:string}[];readOnly:boolean}) {
  const [selected,setSelected] = useState('');
  const [settings,setSettings] = useState<EventPaymentSettings | null>(null);
  const [busy,setBusy] = useState(false);
  const [loading,setLoading] = useState(false);
  const [failed,setFailed] = useState(false);
  const [revision,setRevision] = useState(0);
  const [message,setMessage] = useState('');

  useEffect(()=>{
    if (!selected) return;
    let current = true;
    async function load() {
      setLoading(true);
      setFailed(false);
      try {
        const {data,error}=await api.from('event_payment_settings').select(paymentSettingsFields)
          .eq('event_id',selected).maybeSingle<EventPaymentSettings>();
        if (error) throw error;
        if (current) setSettings(data);
      } catch {
        if (current) setFailed(true);
      } finally {
        if (current) setLoading(false);
      }
    }
    void load();
    return ()=>{current=false;};
  },[api,selected,revision]);

  async function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly) return;
    if (!selected || busy || loading) return;
    const fields = new FormData(event.currentTarget);
    const value = (name:string)=>String(fields.get(name) ?? '').trim() || null;
    const payload = {
      pix_key_type:value('type'),pix_key:value('key'),recipient_name:value('recipient'),
      bank_name:value('bank'),instructions:value('instructions'),
      accepts_receipts:fields.has('receipts'),is_test:fields.has('test'),
    };
    if (payload.pix_key ? (!payload.pix_key_type || !payload.recipient_name || /\s/.test(payload.pix_key)) :
      Boolean(payload.pix_key_type || payload.recipient_name || payload.bank_name)) {
      setMessage('Para cadastrar Pix, preencha o tipo, a chave sem espaços e o favorecido. Deixe os dados da chave em branco se o evento não usa Pix.');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      const table=api.from('event_payment_settings');
      const request=settings ? table.update(payload).eq('event_id',selected) : table.insert({...payload,event_id:selected});
      const {data,error}=await request.select(paymentSettingsFields).single<EventPaymentSettings>();
      if (error) throw error;
      setSettings(data);
      setMessage('Configurações de pagamento salvas.');
    } catch {
      setMessage('Não foi possível salvar. Atualize os dados e confira a organização do evento.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="catalog">
    <h3>Configurações de pagamento do evento</h3>
    <label>Evento para configurar<select value={selected} disabled={busy} onChange={event=>{
      setSelected(event.target.value);setSettings(null);setLoading(Boolean(event.target.value));setFailed(false);setMessage('');
    }}>
      <option value="">Selecione um evento</option>
      {events.map(event=><option value={event.id} key={event.id}>{event.name}</option>)}
    </select></label>
    {loading && <p role="status">Carregando configurações de pagamento…</p>}
    {failed && <p role="alert">Não foi possível carregar. <button type="button" onClick={()=>setRevision(v=>v+1)}>Tentar novamente</button></p>}
    {selected && readOnly && !loading && !failed && <EventPix settings={settings} />}
    {selected && !readOnly && !loading && !failed && <form key={selected} onSubmit={save}>
      <label>Tipo da chave Pix<select name="type" defaultValue={settings?.pix_key_type ?? ''}>
        <option value="">Sem chave Pix</option>
        {Object.entries(keyTypes).map(([type,label])=><option value={type} key={type}>{label}</option>)}
      </select></label>
      <label>Chave Pix<input name="key" maxLength={120} defaultValue={settings?.pix_key ?? ''} /></label>
      <label>Favorecido<input name="recipient" maxLength={120} defaultValue={settings?.recipient_name ?? ''} /></label>
      <label>Instituição (opcional)<input name="bank" maxLength={120} defaultValue={settings?.bank_name ?? ''} /></label>
      <label>Instruções para participantes<textarea name="instructions" maxLength={500} defaultValue={settings?.instructions ?? ''} /></label>
      <label className="check-option"><input type="checkbox" name="receipts" defaultChecked={settings?.accepts_receipts ?? true} /> Aceitar novos comprovantes</label>
      <label className="check-option"><input type="checkbox" name="test" defaultChecked={settings?.is_test ?? true} /> Identificar instruções como teste</label>
      <button disabled={busy}>Salvar configurações de pagamento</button>
    </form>}
    <p role="status">{message}</p>
  </div>;
}

export function EventPix({settings}:{settings:EventPaymentSettings | null}) {
  const [status,setStatus]=useState('');
  return <div className="payment-card">
    <h3>Como pagar</h3>
    {!settings?.pix_key && !settings?.instructions && <p>O evento ainda não publicou instruções de pagamento.</p>}
    {settings?.is_test && <p><strong>Ambiente de teste. Não faça uma transferência.</strong></p>}
    {settings?.pix_key && <>
      <dl className="pix-details">
        <div><dt>Tipo de chave</dt><dd>{settings.pix_key_type && keyTypes[settings.pix_key_type]}</dd></div>
        <div><dt>Chave Pix</dt><dd>{settings.pix_key}</dd></div>
        <div><dt>Favorecido</dt><dd>{settings.recipient_name}</dd></div>
        {settings.bank_name && <div><dt>Instituição</dt><dd>{settings.bank_name}</dd></div>}
      </dl>
      <button type="button" className="secondary" onClick={async ()=>{
        try {await navigator.clipboard.writeText(settings.pix_key!);setStatus('Chave Pix copiada.');}
        catch {setStatus('Selecione a chave exibida para copiá-la.');}
      }}>Copiar chave Pix</button>
    </>}
    {settings?.instructions && <p className="preserve-lines">{settings.instructions}</p>}
    <p>O saldo é atualizado após a conferência do recebimento pelo líder.</p>
    <p role="status">{status}</p>
  </div>;
}
