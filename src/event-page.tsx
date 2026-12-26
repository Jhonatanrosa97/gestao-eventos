import { OfficialRetreatPix } from './OfficialRetreatPix';
import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { brandingColors } from './EventBrand';
import { altaFrequencia2027 as theme, eventLoginPath } from './eventBranding';
import { currency } from './money';
import { altaFrequenciaMinimumEntry, lotPaymentMethods, type EventLot } from './eventLots';
import './event-page.css';

const brandPath = '/brand/alta-frequencia-2027/';
const retreatDates = '6 a 9 de fevereiro de 2027';
const frequencies = [
  ['pt-BR','Alta Frequência'],
  ['en','High Frequency'],
  ['es','Alta Frecuencia'],
  ['fr','Haute Fréquence'],
  ['it','Alta Frequenza'],
  ['ja','高周波'],
] as const;

function dateLabel(date:string) {
  return date.split('-').reverse().join('/');
}

function EventPage() {
  const page = useRef<HTMLDivElement>(null);
  const login = eventLoginPath(theme);
  const [lots,setLots] = useState<EventLot[]|null>(null);
  const [scheduleError,setScheduleError] = useState(false);
  const film = useRef<HTMLVideoElement>(null);

  useEffect(()=>{
    const video = film.current;
    if (!video) return;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const sync = ()=>{ if (motion.matches) video.pause(); else void video.play().catch(()=>{}); };
    sync();
    motion.addEventListener('change',sync);
    return ()=>motion.removeEventListener('change',sync);
  },[]);

  useEffect(()=>{
    let current = true;
    async function load() {
      try {
        const {supabase} = await import('./supabase');
        if (!supabase) throw Error();
        const {data,error} = await supabase.rpc('read_event_lots',{p_key:theme.key});
        if (!current) return;
        if (!error && Array.isArray(data)) setLots(data as EventLot[]);
        else setScheduleError(true);
      } catch {
        if (current) setScheduleError(true);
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

  const firstLot = lots?.find(lot=>lot.lot_number===1);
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
          <a className="retreat__nav-access" href={login}>Painel do líder</a>
        </nav>
      </div>
    </header>

    <main id="conteudo" tabIndex={-1}>
      <section className="retreat__hero" aria-labelledby="retreat-title">
        <h1 id="retreat-title" className="retreat__sr">{theme.title} {theme.year}</h1>
        <div className="retreat__stage">
          <video className="retreat__film" ref={film} muted loop playsInline preload="metadata" aria-hidden="true"
            src={brandPath+'abertura-retreat.mp4'} />
        </div>
        <div className="retreat__ticker" aria-hidden="true">
          <div className="retreat__ticker-track">
            {[0,1].map(copy=><div className="retreat__ticker-group" key={copy}>
              {frequencies.map(([language,label])=><span lang={language} key={language}>{label}</span>)}
            </div>)}
          </div>
        </div>
        <a className="retreat__hero-details" href="#informacoes">
          <span>{retreatDates}</span>
          <span>Centro de Eventos Turvo · Turvo, SC</span>
        </a>
      </section>

      <section id="inscricoes" className="retreat__access" aria-labelledby="acesso-titulo">
        <div className="retreat__wrap retreat__access-inner">
          <div>
            <h2 id="acesso-titulo">Painel do líder</h2>
            <p>Entre com sua conta ou faça o primeiro acesso para solicitar o vínculo com sua congregação.</p>
          </div>
          <a className="retreat__button" href={login}>Entrar no aplicativo</a>
        </div>
      </section>

      <section id="conceito" className="retreat__introduction" aria-labelledby="retreat-introduction">
        <div className="retreat__wrap retreat__introduction-inner" data-reveal>
          <h2 id="retreat-introduction"><span>Menos ruído.</span> <span>Mais presença.</span></h2>
          <div>
            <p>Em meio a tantas vozes, o Alta Frequência é um convite a parar e ouvir a voz de Deus. São quatro dias de adoração, comunhão e busca por Deus.</p>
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
            <p>A congregação realiza o cadastro. Combine com a liderança os pagamentos feitos fora do aplicativo.</p>
          </div>
          <div className="retreat__schedule" data-reveal>
            {scheduleError && <p role="alert">Não foi possível carregar os lotes. Atualize a página para tentar novamente.</p>}
            {!lots && !scheduleError && <p role="status">Carregando lotes…</p>}
            {lots?.length===0 && <p>Os valores serão divulgados pela organização.</p>}
            {Boolean(lots?.length) && <ol className="retreat__lots">
              {lots?.map(lot=><li key={lot.starts_on}>
                <div className="retreat__lot-heading">
                  <h3>{lot.lot_number}º lote</h3>
                  {lot.active_today && <span>Lote vigente</span>}
                </div>
                <p className="retreat__lot-date">{lot.ends_on ? dateLabel(lot.starts_on)+' a '+dateLabel(lot.ends_on) : 'A partir de '+dateLabel(lot.starts_on)}</p>
                <p className="retreat__lot-amount">{currency.format(lot.price_cents/100)}</p>
                <p className="retreat__lot-method">{lotPaymentMethods(lot)}.</p>
              </li>)}
            </ol>}
            {Boolean(lots?.length) && <aside className="retreat__deposit">
              <h3>Entrada mínima em qualquer lote</h3>
              <p>Garanta o preço ao somar <strong>{currency.format(altaFrequenciaMinimumEntry/100)} em pagamentos confirmados no mesmo lote</strong>. Valem os recebimentos realizados fora do aplicativo, pela data efetiva de cada recebimento.</p>
              <p>Parcelas menores abatem o saldo. Para o primeiro lote, quite o saldo até {firstLot?.balance_due_on ? <strong>{dateLabel(firstLot.balance_due_on)}</strong> : 'a data informada pela organização'}.</p>
            </aside>}
          </div>
        </div>
      </section>

      <div className="retreat__wrap"><OfficialRetreatPix /></div>

      <section id="duvidas" className="retreat__faq" aria-labelledby="duvidas-titulo">
        <div className="retreat__wrap retreat__faq-grid" data-reveal>
          <h2 id="duvidas-titulo">Dúvidas frequentes</h2>
          <div>
            <details>
              <summary>Como faço minha inscrição?</summary>
              <p>Fale com o líder da sua congregação. Ele orientará sua participação e confirmará o valor individual.</p>
            </details>
            <details>
              <summary>Quando minha vaga está garantida?</summary>
              <p>A vaga depende da inscrição e do pagamento conforme as condições do lote. Confirme a sua situação com o líder.</p>
            </details>
            <details>
              <summary>Meu valor muda na virada do lote?</summary>
              <p>Ao confirmar a entrada mínima, vale o preço do lote em que os pagamentos atingiram o mínimo. As viradas seguintes preservam esse preço. Consulte seu líder para conferir o valor individual.</p>
            </details>
            <details>
              <summary>Onde acompanho o pagamento?</summary>
              <p>Seu líder pode informar o saldo, orientar o envio do comprovante e combinar o pagamento no cartão fora do aplicativo.</p>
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
          <nav aria-label="Links do rodapé"><a href={login}>Painel do líder</a></nav>
        </div>
      </div>
    </footer>
  </div>;
}

createRoot(document.getElementById('root')!).render(<EventPage />);
