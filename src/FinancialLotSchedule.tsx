import { GuaranteePanel } from './GuaranteePanel';
import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { currency, parsePrice } from './money';
import { useEventOperations } from './eventOperations';
import { altaFrequenciaMinimumEntry, lotPaymentMethods } from './eventLots';

type Lot = {
  id: string; name: string; starts_at: string; ends_at: string | null;
  price_cents:number; official_deposit_cents:number|null; minimum_deposit_cents:number|null;
  balance_due_on:string|null; credit_installments:boolean;
  notes: string | null; status: string;
  history: { at: string; actor: string; previous: Lot | null; current: Lot }[];
};

const dateFormat = new Intl.DateTimeFormat('pt-BR', {
  timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short',
});
const localInputFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'medium',
});
const localInput = (value: string) => localInputFormat.format(new Date(value)).replace(' ', 'T');
const amount = (value: number) => currency.format(value / 100);
const prices = (lot: Lot) => [
  `Inscrição ${amount(lot.price_cents)}`,
  lot.official_deposit_cents!==null ? `Entrada oficial ${amount(lot.official_deposit_cents)}` : null,
  lot.minimum_deposit_cents!==null ? `Mínimo ${amount(lot.minimum_deposit_cents)}` : null,
].filter(Boolean).join(' · ');

export function FinancialLotSchedule({api, events, revision: reportRevision, onChanged, readOnly}: {
  api: SupabaseClient;
  events: {id: string; name: string; participant_portal_key?:string|null}[];
  revision: number; onChanged:()=>void; readOnly:boolean;
}) {
  const [selected, setSelected] = useState('');
  const eventId = selected || events[0]?.id;
  const minimumEntryRule = events.find(event=>event.id===eventId)?.participant_portal_key==='alta-frequencia-2027';
  const [lots, setLots] = useState<Lot[] | null>(null);
  const [editing, setEditing] = useState<Lot | null>(null);
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [withoutDeposit,setWithoutDeposit] = useState(false);
  const operations=useEventOperations(api,eventId,revision);
  const canEdit=operations.status?.calendar_writes===true;

  useEffect(() => {
    if (!eventId) return;
    let current = true;
    void api.rpc('read_financial_lot_schedule', {p_event: eventId}).then(({data, error}) => {
      if (!current) return;
      if (error) setMessage('Não foi possível consultar os lotes.');
      else setLots(Array.isArray(data) ? data : []);
    });
    return () => { current = false; };
  }, [api, eventId, revision]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || !eventId || busy) return;
    const fields = new FormData(event.currentTarget);
    const value = (name: string) => String(fields.get(name) ?? '');
    const price = parsePrice(value('price'));
    const official = parsePrice(value('official'));
    const minimum = parsePrice(value('minimum'));
    if (!price || (!withoutDeposit && (!official || !minimum || minimum > official || official > price))) {
      setMessage('Confira os valores. O mínimo deve ser menor ou igual à entrada oficial, e a entrada não pode superar o preço.');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      const {error} = await api.rpc('save_financial_lot', {
        p_event: eventId, p_id: editing?.id ?? null, p_name: value('name'),
        p_start: value('start'), p_end: value('end')||null, p_price: price,
        p_official: official, p_minimum: minimum, p_notes: value('notes'),
        p_balance_due:withoutDeposit ? null : value('balanceDue')||null,p_installments:fields.has('installments'),
      });
      if (error) {
        setMessage(error.code === '23P01' ? 'O período coincide com outro lote deste evento.' : 'Não foi possível salvar. Confira os horários e valores.');
        return;
      }
      setEditing(null);
      setWithoutDeposit(false);
      onChanged();
      setRevision(previous => previous + 1);
      setMessage('Lote salvo.');
    } catch {
      setMessage('Não foi possível salvar. Verifique a conexão.');
    } finally {
      setBusy(false);
    }
  }

  if (!eventId) return null;
  const guaranteeLots=(lots??[]).filter((lot):lot is Lot & {minimum_deposit_cents:number}=>lot.minimum_deposit_cents!==null);
  return <section className="catalog" id="dashboard-lots" tabIndex={-1} aria-labelledby="financial-lots-title">
    <h2 id="financial-lots-title">Lotes e preços</h2>
    <p>Use o horário de Brasília. Para períodos por dia, informe o início às 00h e o fim às 00h do dia seguinte ao último dia válido. O preço atribuído à inscrição permanece registrado.</p>
    <div className="financial-field">
      <label htmlFor="financial-lot-event">Evento</label>
      <select id="financial-lot-event" value={eventId} disabled={busy} onChange={event => {
        if (event.target.value === eventId) return;
        setSelected(event.target.value);
        setEditing(null);
        setWithoutDeposit(false);
        setLots(null);
        setMessage('');
      }}>
        {events.map(event => <option key={event.id} value={event.id}>{event.name}</option>)}
      </select>
    </div>
    {lots && !lots.some(lot => lot.status === 'vigente') && <p>Nenhum lote configurado está vigente neste horário.</p>}
    {lots?.map(lot => <article className="payment-card" key={lot.id} data-lot-id={lot.id}>
      <h3>{lot.name} · {lot.status}</h3>
      <p>De {dateFormat.format(new Date(lot.starts_at))}
        {lot.ends_at ? ' até antes de '+dateFormat.format(new Date(lot.ends_at)) : ' em diante, sem encerramento definido'}</p>
      <p>{minimumEntryRule ? `Inscrição ${amount(lot.price_cents)} · Entrada mínima acumulada ${amount(altaFrequenciaMinimumEntry)}` : prices(lot)} · {lotPaymentMethods(lot)}</p>
      {lot.balance_due_on && <p>Saldo até {lot.balance_due_on.split('-').reverse().join('/')}</p>}
      {lot.notes && <p>{lot.notes}</p>}
      {canEdit && <button type="button" className="secondary" disabled={busy} onClick={()=>{setEditing(lot);setWithoutDeposit(lot.official_deposit_cents===null);}}>Editar lote</button>}
      <details>
        <summary>Histórico de alterações</summary>
        <ul>{lot.history.map((entry, index) => <li key={index}>
          {dateFormat.format(new Date(entry.at))} · {entry.actor}
          {entry.previous && <div>Antes: {prices(entry.previous)}</div>}
          <div>Depois: {prices(entry.current)}</div>
        </li>)}</ul>
      </details>
    </article>)}
    {canEdit && <form key={eventId + (editing?.id ?? '') + revision} onSubmit={save}>
      <h3>{editing ? 'Editar lote' : 'Novo lote'}</h3>
      <label>Nome<input name="name" maxLength={120} defaultValue={editing?.name} required /></label>
      <label>Início<input type="datetime-local" name="start" step={1} defaultValue={editing && localInput(editing.starts_at) || undefined} required /></label>
      <label>Fim exclusivo, se definido<input type="datetime-local" name="end" step={1} defaultValue={editing?.ends_at ? localInput(editing.ends_at) : undefined} /></label>
      <label>Valor integral (R$)<input name="price" inputMode="decimal" defaultValue={editing ? (editing.price_cents / 100).toFixed(2) : ''} required /></label>
      <label className="check-option"><input type="checkbox" checked={withoutDeposit}
        onChange={event=>setWithoutDeposit(event.target.checked)} /> Lote aprovado sem garantia por entrada</label>
      {!withoutDeposit && <>
        <label>Entrada oficial (R$)<input name="official" inputMode="decimal" defaultValue={editing?.official_deposit_cents!=null ? (editing.official_deposit_cents / 100).toFixed(2) : ''} required /></label>
        <label>Entrada mínima efetiva (R$)<input name="minimum" inputMode="decimal" defaultValue={editing?.minimum_deposit_cents!=null ? (editing.minimum_deposit_cents / 100).toFixed(2) : ''} required /></label>
        <label>Saldo até<input type="date" name="balanceDue" defaultValue={editing?.balance_due_on??undefined} /></label>
      </>}
      <label className="check-option"><input type="checkbox" name="installments" defaultChecked={editing?.credit_installments??false} /> Parcelamento externo autorizado</label>
      <label>Observações administrativas<textarea name="notes" maxLength={500} defaultValue={editing?.notes ?? ''} /></label>
      <button disabled={busy}>Salvar lote</button>
      {editing && <button type="button" className="secondary" disabled={busy} onClick={() => setEditing(null)}>Cancelar edição</button>}
    </form>}
    <p role="status">{message}</p>
    <GuaranteePanel readOnly={readOnly} key={eventId} api={api} eventId={eventId} lots={guaranteeLots} revision={reportRevision} onChanged={onChanged} />
  </section>;
}
