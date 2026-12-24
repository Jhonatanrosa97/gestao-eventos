import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { LeaderAssignments } from './LeaderAssignments';
import { CongregationDirectory } from './CongregationDirectory';
import { EventPaymentEditor } from './EventPix';
import { PreparedRoster } from './PreparedRoster';
import { currency, parsePrice } from './money';
import { eventStatusLabels, type EventStatus } from './eventStatus';
import { eventBrandings, findEventBranding } from './eventBranding';

type Organization = { id: string; name: string; denomination: {name:string} | null };
type Church = { id: string; name: string; active:boolean };
type Event = {
  id:string; name:string; default_price_cents:number; branding_key:string | null;
  participant_portal_key:string|null;
  starts_on:string | null; ends_on:string | null; status:EventStatus; dates_confirmed:boolean;
  venue:string | null; city:string | null; state_code:string | null;
};
type CatalogData = { churches: Church[]; events: Event[] };

export function Catalog({api, organizations, onEventsChange, financialPaused}: {
  api: SupabaseClient; organizations: Organization[]; onEventsChange: () => void; financialPaused:boolean;
}) {
  const [organizationId, setOrganizationId] = useState(organizations[0].id);
  const [data, setData] = useState<CatalogData | null>(null);
  const [church, setChurch] = useState<Church | null>(null);
  const [event, setEvent] = useState<Event | null>(null);
  const [details,setDetails] = useState<string | null>(null);
  const [search,setSearch] = useState('');
  const organization=organizations.find(item=>item.id===organizationId);
  const normalize=(name:string)=>name.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLocaleLowerCase('pt-BR');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [status, setStatus] = useState('');

  useEffect(() => {
    let current = true;
    async function load() {
      try {
        const [churches, events] = await Promise.all([
          api.from('churches').select('id,name,active').eq('organization_id', organizationId).order('name'),
          api.from('events').select('id,name,default_price_cents,starts_on,ends_on,branding_key,participant_portal_key,status,dates_confirmed,venue,city,state_code').eq('organization_id', organizationId).order('name'),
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
    let values: Record<string, string | number | boolean | null> = {name};
    if (table === 'churches' && church) values.active = fields.has('active');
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
      const state = String(fields.get('stateCode') ?? '').trim().toUpperCase();
      if (state && !/^[A-Z]{2}$/.test(state)) {setStatus('Informe a UF com duas letras.');return;}
      if (fields.has('confirmedDates') && (!starts_on || !ends_on)) {
        setStatus('Preencha as duas datas antes de marcá-las como confirmadas.');
        return;
      }
      values = {...values, default_price_cents:price, starts_on, ends_on,
        branding_key:String(fields.get('branding') ?? '') || null,
        status:String(fields.get('eventStatus') ?? 'draft'),dates_confirmed:fields.has('confirmedDates'),
        venue:String(fields.get('venue') ?? '').trim() || null,
        city:String(fields.get('city') ?? '').trim() || null,state_code:state || null,
      };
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
        setStatus('Já existe uma congregação com esse nome nesta organização.');
        return;
      }
      if (response.error?.code==='22023' && table==='events') {
        setStatus('Eventos que já têm grupos vinculados precisam permanecer abertos.');
        return;
      }
      if (response.error) throw Error();
      form.reset();
      if (table === 'churches') setChurch(null);
      else { setEvent(null); onEventsChange(); }
      reload();
      setStatus(table === 'churches' ? 'Congregação salva.' : 'Evento salvo.');
    } catch {
      setStatus('Não foi possível salvar. Confira seu acesso e tente novamente.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="catalog">
    <h2>Congregações e Líderes</h2>
    <label>Organização<select value={organizationId} disabled={busy} onChange={change => {
      setData(null);
      setOrganizationId(change.target.value);
      setChurch(null);
      setEvent(null);
      setDetails(null);
      setSearch('');
      setStatus('');
      reload();
    }}>{organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}</select></label>
    <p role="status">{status}</p>
    {loadError && <p role="alert">Não foi possível carregar o cadastro. <button onClick={reload}>Tentar novamente</button></p>}
    {!data && !loadError && <p role="status">Carregando cadastros…</p>}
    {data && <div className="catalog-grid">
      <div>
        <h3>Congregações</h3>
        {organization?.denomination && <p>{organization.denomination.name} · {data.churches.length.toLocaleString('pt-BR')} congregações</p>}
        <form key={church?.id ?? 'new-church'} onSubmit={submit => save(submit, 'churches')}>
          <label>Nome da congregação<input name="name" defaultValue={church?.name} maxLength={120} required /></label>
          {church && <label className="check-option"><input type="checkbox" name="active" defaultChecked={church.active} /> Congregação ativa</label>}
          <button disabled={busy}>{church ? 'Salvar congregação' : 'Cadastrar congregação'}</button>
          {church && <button type="button" className="secondary" disabled={busy} onClick={() => setChurch(null)}>Cancelar edição</button>}
        </form>
        <label>Pesquisar congregação<input type="search" value={search} onChange={event=>setSearch(event.target.value)} /></label>
        {data.churches.length === 0 && <p>Nenhuma congregação cadastrada.</p>}
        {data.churches.length > 0 && !data.churches.some(item=>normalize(item.name).includes(normalize(search.trim()))) &&
          <p>Nenhuma congregação corresponde à pesquisa.</p>}
        <ul>{data.churches.filter(item=>normalize(item.name).includes(normalize(search.trim()))).map(item =>
          <li key={item.id}><span>{item.name}<small>{item.active ? 'Ativa' : 'Inativa'}</small></span>
            <div className="payment-actions">
              <button className="secondary" disabled={busy} onClick={() => setDetails(details===item.id ? null : item.id)}
                aria-expanded={details===item.id} aria-label={'Detalhes da congregação ' + item.name}>Detalhes</button>
              <button className="secondary" disabled={busy} onClick={() => setChurch(item)} aria-label={'Editar congregação ' + item.name}>Editar</button>
            </div>
            {details===item.id && <CongregationDirectory key={item.id} api={api} churchId={item.id}
              organizationId={organizationId} onChanged={reload} />}
          </li>
        )}</ul>
      </div>
      <div>
        <h3>Eventos</h3>
        <form key={event?.id ?? 'new-event'} onSubmit={submit => save(submit, 'events')}>
          <label>Nome do evento<input name="name" defaultValue={event?.name} maxLength={120} required /></label>
          <label>Valor padrão da inscrição (R$)<input name="price" inputMode="decimal" defaultValue={event ? (event.default_price_cents / 100).toFixed(2).replace('.', ',') : ''} required /></label>
          <label>Data de início<input type="date" name="start" defaultValue={event?.starts_on ?? ''} /></label>
          <label>Data de término<input type="date" name="end" defaultValue={event?.ends_on ?? ''} /></label>
          <label className="check-option"><input type="checkbox" name="confirmedDates"
            defaultChecked={event?.dates_confirmed ?? false} /> Datas confirmadas</label>
          <label>Local<input name="venue" maxLength={180} defaultValue={event?.venue ?? ''} /></label>
          <label>Cidade<input name="city" maxLength={120} defaultValue={event?.city ?? ''} /></label>
          <label>UF<input name="stateCode" maxLength={2} defaultValue={event?.state_code ?? ''} /></label>
          <label>Situação do evento<select name="eventStatus" defaultValue={event?.status ?? 'draft'}>
            <option value="draft">Rascunho</option>
            <option value="open">Aberto</option>
            <option value="closed">Encerrado</option>
          </select></label>
          <label>Identidade visual<select name="branding" defaultValue={event?.branding_key ?? ''}>
            <option value="">Tema padrão da plataforma</option>
            {eventBrandings.map(brand=><option key={brand.key} value={brand.key}>{brand.title} {brand.year}</option>)}
          </select></label>
          <button disabled={busy}>{event ? 'Salvar evento' : 'Cadastrar evento'}</button>
          {event && <button type="button" className="secondary" disabled={busy} onClick={() => setEvent(null)}>Cancelar edição</button>}
        </form>
        {event?.participant_portal_key && <PreparedRoster key={event.id} api={api} eventId={event.id} />}
        {data.events.length === 0 && <p>Nenhum evento cadastrado.</p>}
        <ul>{data.events.map(item => {
          const brand = findEventBranding(item.branding_key);
          return <li key={item.id}>
            <span className="event-label">
              {brand && <img src={brand.assets.blueMark} alt="" width="356" height="427" />}
              <span>{item.name} · {currency.format(item.default_price_cents / 100)}
                <small>{eventStatusLabels[item.status]}{brand ? ' · '+brand.title+' '+brand.year : ''}</small>
                {item.starts_on && <small>
                  {item.starts_on.split('-').reverse().join('/')}{item.ends_on ? ' a '+item.ends_on.split('-').reverse().join('/') : ''}
                  {!item.dates_confirmed && ' · Datas a confirmar'}
                </small>}
                {(item.venue || item.city || item.state_code) && <small>{[item.venue,item.city,item.state_code].filter(Boolean).join(' · ')}</small>}
              </span>
            </span>
            <button className="secondary" disabled={busy} onClick={() => setEvent(item)} aria-label={'Editar evento ' + item.name}>Editar</button>
          </li>;
        })}</ul>
      </div>
    </div>}
    {data && <EventPaymentEditor readOnly={financialPaused} key={'payment:' + organizationId} api={api} events={data.events} />}
    {data && <LeaderAssignments key={organizationId} api={api} organizationId={organizationId}
      churches={data.churches} events={data.events.filter(event=>event.status!=='closed')} revision={revision} restricted={Boolean(organization?.denomination)} onChange={onEventsChange} />}
  </div>;
}
