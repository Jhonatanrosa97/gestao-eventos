import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { brandingColors } from './EventBrand';
import { altaFrequencia2027 as theme, eventLoginPath, registrationPath } from './eventBranding';
import { currency } from './money';
import { RetreatWave } from './RetreatWave';
import './event-page.css';

type Lot = {
  lot_number:number;starts_on:string;ends_on:string|null;price_cents:number;pix_deposit_cents:number|null;
  balance_due_on:string|null;credit_installments:boolean;active_today:boolean|null;
};

type PortalStatus = 'checking' | 'open' | 'closed' | 'unavailable';

const brandPath = '/brand/alta-frequencia-2027/';
const retreatDates = '6 a 9 de fevereiro de 2027';

function dateLabel(date:string) {
  return date.split('-').reverse().join('/');
}

function EventPage() {
  const page = useRef<HTMLDivElement>(null);
  const login = eventLoginPath(theme);
  const signup = registrationPath(theme.key);
  const [status,setStatus] = useState<PortalStatus>('checking');
  const [lots,setLots] = useState<Lot[]|null>(null);
  const [scheduleError,setScheduleError] = useState(false);
  const [motionPaused,setMotionPaused] = useState(false);

  useEffect(()=>{
    let current = true;
    async function load() {
      try {
        const {supabase} = await import('./supabase');
        if (!supabase) throw Error();
        const [portal,schedule] = await Promise.allSettled([
          supabase.rpc('event_portal_is_open',{p_key:theme.key}),
          supabase.rpc('read_event_lots',{p_key:theme.key}),
        ]);
        if (!current) return;
        if (portal.status==='fulfilled' && !portal.value.error && typeof portal.value.data==='boolean') {
          setStatus(portal.value.data ? 'open' : 'closed');
        } else setStatus('unavailable');
        if (schedule.status==='fulfilled' && !schedule.value.error && Array.isArray(schedule.value.data)) {
          setLots(schedule.value.data as Lot[]);
        } else setScheduleError(true);
      } catch {
        if (current) {
          setStatus('unavailable');
          setScheduleError(true);
        }
      }
    }
    void load();
    return ()=>{current=false;};
  },[]);

  useEffect(()=>{
    const root = page.current;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    if (!root || motion.matches || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(entries=>{
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('is-visible');
        observer.unobserve(entry.target);
      }
    },{threshold:.1});
    const sections = root.querySelectorAll('[data-reveal]');
    sections.forEach(section=>{
      if (section.getBoundingClientRect().top<window.innerHeight) section.classList.add('is-visible');
      else observer.observe(section);
    });
    root.classList.add('retreat--reveal');
    return ()=>{observer.disconnect();root.classList.remove('retreat--reveal');};
  },[]);

  const deposit = lots?.find(lot=>lot.pix_deposit_cents!==null);
  const open = status==='open';
  const mainAction = open ? 'Fazer minha inscrição' : 'Criar minha conta';
  const mainLink = open ? login : signup;
  const availability = {
    checking:'Consultando o estado das inscrições…',
    open:'Inscrições abertas. Entre para escolher sua congregação e seu líder.',
    closed:'Inscrições fechadas',
    unavailable:'O estado das inscrições está indisponível no momento. Você pode acessar sua conta.',
  }[status];

  return <div className="retreat" ref={page} style={brandingColors(theme)}>
    <a className="retreat__skip" href="#conteudo">Ir para o conteúdo</a>
    <header className="retreat__masthead">
      <div className="retreat__wrap retreat__nav">
        <a className="retreat__home" href={theme.publicPath} aria-label="Alta Frequência 2027, início">
          <img src={brandPath+'logotipo-laranja-web.png'} alt="" width="1500" height="229" />
        </a>
        <nav aria-label="Página do retiro">
          <a className="retreat__nav-section" href="#conceito">O retiro</a>
          <a className="retreat__nav-section" href="#lotes">Lotes e valores</a>
          <a className="retreat__nav-access" href={login}>Área do participante</a>
        </nav>
      </div>
    </header>

    <main id="conteudo" tabIndex={-1}>
      <section className="retreat__hero" aria-labelledby="retreat-title">
        <h1 id="retreat-title" className="retreat__sr">{theme.title} {theme.year}</h1>
        <div className="retreat__stage">
          <div className="retreat__stage-media" aria-hidden="true" />
          <div className="retreat__wrap retreat__stage-content">
            <p className="retreat__eyebrow">{theme.kind}</p>
            <h2>{theme.tagline}</h2>
            <div className="retreat__stage-actions">
              <a className="retreat__button" href={mainLink}>{mainAction}</a>
              <a className="retreat__stage-link" href="#conceito">Conheça o retiro</a>
            </div>
            <p className="retreat__availability">{availability}</p>
          </div>
          <RetreatWave paused={motionPaused} onToggle={()=>setMotionPaused(value=>!value)} />
        </div>
        <a className="retreat__hero-details" href="#informacoes">
          <span>{retreatDates}</span>
          <span>Centro de Eventos Turvo · Turvo, SC</span>
        </a>
      </section>

      <section id="conceito" className="retreat__introduction" aria-labelledby="retreat-introduction">
        <div className="retreat__wrap retreat__introduction-inner" data-reveal>
          <h2 id="retreat-introduction"><span>Menos ruído.</span> <span>Mais presença.</span></h2>
          <div>
            <p>Em meio a tantas vozes, o Alta Frequência é um convite a parar e ouvir a voz de Deus. São quatro dias de adoração, comunhão e busca por Deus.</p>
            <p className="retreat__scripture">João 10:27</p>
          </div>
        </div>
      </section>

      <section id="informacoes" className="retreat__dossier" aria-labelledby="informacoes-titulo">
        <div className="retreat__wrap" data-reveal>
          <h2 id="informacoes-titulo">Quando e onde</h2>
          <dl className="retreat__dossier-grid">
            <div>
              <dt>Datas do retiro</dt>
              <dd><strong>{retreatDates}</strong></dd>
            </div>
            <div>
              <dt>Local</dt>
              <dd><strong>Centro de Eventos Turvo</strong></dd>
              <dd>Turvo, Santa Catarina</dd>
            </div>
          </dl>
        </div>
      </section>

      <section id="lotes" className="retreat__pricing" aria-labelledby="retreat-lots">
        <div className="retreat__wrap retreat__pricing-grid">
          <div className="retreat__pricing-heading" data-reveal>
            <h2 id="retreat-lots">Lotes e valores</h2>
            <p>O valor padrão segue o lote vigente no dia em que você conclui a inscrição.</p>
          </div>
          <div className="retreat__schedule" data-reveal>
            {scheduleError && <p role="alert">Não foi possível carregar os lotes. Atualize a página para tentar novamente.</p>}
            {!lots && !scheduleError && <p role="status">Carregando lotes…</p>}
            {lots?.length===0 && <p>Os valores serão divulgados pela organização.</p>}
            {Boolean(lots?.length) && <ol className="retreat__lots">
              {lots?.map(lot=><li key={lot.starts_on}>
                <div className="retreat__lot-heading">
                  <h3>{lot.lot_number}º lote</h3>
                  {open && lot.active_today && <span>Lote vigente</span>}
                </div>
                <p className="retreat__lot-date">{lot.ends_on ? dateLabel(lot.starts_on)+' a '+dateLabel(lot.ends_on) : 'A partir de '+dateLabel(lot.starts_on)}</p>
                <p className="retreat__lot-amount">{currency.format(lot.price_cents/100)}</p>
                <p className="retreat__lot-method">Pix à vista ou cartão de crédito{lot.credit_installments ? ' parcelado' : ''}</p>
              </li>)}
            </ol>}
            {deposit?.pix_deposit_cents!=null && deposit.balance_due_on && <aside className="retreat__deposit">
              <h3>Entrada no {deposit.lot_number}º lote</h3>
              <p><strong>{currency.format(deposit.pix_deposit_cents/100)}</strong> de entrada no Pix, com saldo até <strong>{dateLabel(deposit.balance_due_on)}</strong>.</p>
            </aside>}
          </div>
        </div>
      </section>

      <section id="inscricoes" className="retreat__access" aria-labelledby="acesso-titulo">
        <div className="retreat__wrap retreat__access-inner" data-reveal>
          <div>
            <h2 id="acesso-titulo">Seu acesso ao retiro</h2>
            <p>{open ? 'Entre para escolher sua congregação e seu líder.' : 'Crie sua conta e confirme o e-mail. Você poderá usá-la quando as inscrições abrirem.'}</p>
          </div>
          <div className="retreat__actions">
            <a className="retreat__button" href={mainLink}>{mainAction}</a>
            {!open && <a className="retreat__text-link" href={login}>Já tenho conta</a>}
          </div>
        </div>
      </section>

      <section id="duvidas" className="retreat__faq" aria-labelledby="duvidas-titulo">
        <div className="retreat__wrap retreat__faq-grid" data-reveal>
          <h2 id="duvidas-titulo">Dúvidas frequentes</h2>
          <div>
            <details>
              <summary>Como faço minha inscrição?</summary>
              <p>Com as inscrições abertas, entre com seu e-mail confirmado, escolha sua congregação e seu líder e confira o valor antes de concluir.</p>
            </details>
            <details>
              <summary>Criar a conta já garante minha vaga?</summary>
              <p>A conta dá acesso à plataforma. A vaga depende da inscrição e do pagamento conforme as condições do lote.</p>
            </details>
            <details>
              <summary>Meu valor muda na virada do lote?</summary>
              <p>A virada de lote altera o valor padrão das novas inscrições. Inscrições já concluídas mantêm seu valor, salvo um ajuste individual da liderança.</p>
            </details>
            <details>
              <summary>Onde acompanho o pagamento?</summary>
              <p>Na <a href={login}>área do participante</a>, você consulta o saldo e envia comprovantes. Para pagar no cartão, fale com seu líder.</p>
            </details>
          </div>
        </div>
      </section>
    </main>

    <footer className="retreat__footer">
      <div className="retreat__wrap">
        <div className="retreat__footer-head">
          <img src={theme.assets.creamMark} alt="" width="358" height="429" loading="lazy" />
          <p>Alta Frequência <strong>2027</strong></p>
        </div>
        <div className="retreat__footer-end">
          <p>{theme.organizer}</p>
          <nav aria-label="Links do rodapé"><a href={login}>Área do participante</a><a href="/">Evento em Dia</a></nav>
        </div>
      </div>
    </footer>
  </div>;
}

createRoot(document.getElementById('root')!).render(<EventPage />);
