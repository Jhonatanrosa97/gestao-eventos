import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { LeaderAssignments } from './LeaderAssignments';
import { EventPaymentEditor } from './EventPix';
import { currency, parsePrice } from './money';

type Organization = { id: string; name: string };
type Church = { id: string; name: string };
type Event = Church & { default_price_cents: number; starts_on: string | null; ends_on: string | null };
type CatalogData = { churches: Church[]; events: Event[] };

export function Catalog({api, organizations, onEventsChange}: {
  api: SupabaseClient; organizations: Organization[]; onEventsChange: () => void;
}) {
  const [organizationId, setOrganizationId] = useState(organizations[0].id);
  const [data, setData] = useState<CatalogData | null>(null);
  const [church, setChurch] = useState<Church | null>(null);
  const [event, setEvent] = useState<Event | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [status, setStatus] = useState('');

  useEffect(() => {
    let current = true;
    async function load() {
      try {
        const [churches, events] = await Promise.all([
          api.from('churches').select('id,name').eq('organization_id', organizationId).order('name'),
          api.from('events').select('id,name,default_price_cents,starts_on,ends_on').eq('organization_id', organizationId).order('name'),
        ]);
        if (!current) return;
        if (churches.error || events.error) throw Error();
        setData({churches: churches.data, events: events.data});
      } catch {
        if (current) setLoadError(true);
      }
    }
    void load();
    return () => { current = false; };
  }, [api, organizationId, revision]);

  function reload() {
    setLoadError(false);
    setRevision(value => value + 1);
  }

  async function save(formEvent: FormEvent<HTMLFormElement>, table: 'churches' | 'events') {
    formEvent.preventDefault();
    if (busy) return;
    const form = formEvent.currentTarget;
    const fields = new FormData(form);
    const name = String(fields.get('name') ?? '').trim();
    if (!name) { setStatus('Informe um nome.'); return; }
    const record = table === 'churches' ? church : event;
    let values: Record<string, string | number | null> = {name};
    if (table === 'events') {
      const price = parsePrice(String(fields.get('price') ?? ''));
      if (price === null) {
        setStatus('Informe um preço válido em reais, com até duas casas decimais.');
        return;
      }
      const starts_on = String(fields.get('start') ?? '') || null;
      const ends_on = String(fields.get('end') ?? '') || null;
      if (ends_on && (!starts_on || ends_on < starts_on)) {
        setStatus('Informe uma data de início no mesmo dia ou antes do término.');
        return;
      }
      values = {...values, default_price_cents: price, starts_on, ends_on};
    }
    setBusy(true);
    setStatus('');
    try {
      const query = api.from(table);
      const mutation = record
        ? query.update(values).eq('id', record.id).eq('organization_id', organizationId)
        : query.insert({...values, organization_id: organizationId});
      const response = await mutation.select('id').single();
      if (response.error?.code === '23505' && table === 'churches') {
        setStatus('Já existe uma igreja com esse nome nesta organização.');
        return;
      }
      if (response.error) throw Error();
      form.reset();
      if (table === 'churches') setChurch(null);
      else { setEvent(null); onEventsChange(); }
      reload();
      setStatus(table === 'churches' ? 'Igreja salva.' : 'Evento salvo.');
    } catch {
      setStatus('Não foi possível salvar. Confira seu acesso e tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="catalog">
    <h2>Igrejas e eventos</h2>
    <label>Organização<select value={organizationId} disabled={busy} onChange={change => {
      setData(null);
      setOrganizationId(change.target.value);
      setChurch(null);
      setEvent(null);
      setStatus('');
      reload();
    }}>{organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}</select></label>
    <p role="status">{status}</p>
    {loadError && <p role="alert">Não foi possível carregar o cadastro. <button onClick={reload}>Tentar novamente</button></p>}
    {!data && !loadError && <p role="status">Carregando cadastros…</p>}
    {data && <div className="catalog-grid">
      <div>
        <h3>Igrejas</h3>
        <form key={church?.id ?? 'new-church'} onSubmit={submit => save(submit, 'churches')}>
          <label>Nome da igreja<input name="name" defaultValue={church?.name} maxLength={120} required /></label>
          <button disabled={busy}>{church ? 'Salvar igreja' : 'Cadastrar igreja'}</button>
          {church && <button type="button" className="secondary" disabled={busy} onClick={() => setChurch(null)}>Cancelar edição</button>}
        </form>
        {data.churches.length === 0 && <p>Nenhuma igreja cadastrada.</p>}
        <ul>{data.churches.map(item => <li key={item.id}>{item.name}
          <button className="secondary" disabled={busy} onClick={() => setChurch(item)} aria-label={'Editar igreja ' + item.name}>Editar</button>
        </li>)}</ul>
      </div>
      <div>
        <h3>Eventos</h3>
        <form key={event?.id ?? 'new-event'} onSubmit={submit => save(submit, 'events')}>
          <label>Nome do evento<input name="name" defaultValue={event?.name} maxLength={120} required /></label>
          <label>Valor padrão da inscrição (R$)<input name="price" inputMode="decimal" defaultValue={event ? (event.default_price_cents / 100).toFixed(2).replace('.', ',') : ''} required /></label>
          <label>Data de início<input type="date" name="start" defaultValue={event?.starts_on ?? ''} /></label>
          <label>Data de término<input type="date" name="end" defaultValue={event?.ends_on ?? ''} /></label>
          <button disabled={busy}>{event ? 'Salvar evento' : 'Cadastrar evento'}</button>
          {event && <button type="button" className="secondary" disabled={busy} onClick={() => setEvent(null)}>Cancelar edição</button>}
        </form>
        {data.events.length === 0 && <p>Nenhum evento cadastrado.</p>}
        <ul>{data.events.map(item => <li key={item.id}>{item.name} · {currency.format(item.default_price_cents / 100)}
          <button className="secondary" disabled={busy} onClick={() => setEvent(item)} aria-label={'Editar evento ' + item.name}>Editar</button>
        </li>)}</ul>
      </div>
    </div>}
    {data && <EventPaymentEditor key={'payment:' + organizationId} api={api} events={data.events} />}
    {data && <LeaderAssignments key={organizationId} api={api} organizationId={organizationId}
      churches={data.churches} events={data.events} revision={revision} onChange={onEventsChange} />}
  </div>;
}
