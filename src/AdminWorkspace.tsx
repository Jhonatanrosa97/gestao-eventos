import {eventStatusLabels, type EventStatus} from './eventStatus';
import { useEffect, useState, type ReactNode } from 'react';
import { AppMasthead } from './AppMasthead';
import type { AccessOverview } from './LeaderAccessAdmin';

const navigation = [
  {id:'dashboard-overview', label:'Visão geral', path:'M3 10l9-7 9 7v10h-6v-6H9v6H3z'},
  {id:'dashboard-leader-requests', label:'Solicitações de acesso', path:'M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M19 8v6m-3-3h6'},
  {id:'dashboard-catalog', label:'Cadastros e convites', path:'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-4M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0m4-4a4 4 0 0 1 0 8'},
  {id:'dashboard-finance', label:'Financeiro', path:'M3 5h18v14H3z M3 9h18 M7 15h4'},
];

function currentDestination() {
  const target = location.hash.slice(1);
  if (navigation.some(section => section.id === target)) return target;
  if (['dashboard-lots', 'dashboard-financial-report', 'dashboard-financial-operations',
    'financial-custody', 'novo-lancamento-financeiro', 'financial-registration-history'].includes(target)) {
    return 'dashboard-finance';
  }
  return 'dashboard-overview';
}

export function AdminWorkspace({ name, event, eventCount, overview, notice, noticeRole, signingOut, onSignOut, children }: {
  name: string;
  event?: { name: string; status: EventStatus };
  eventCount: number;
  overview: AccessOverview;
  notice:string;
  noticeRole:'status'|'alert';
  signingOut: boolean;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const [destination, setDestination] = useState(currentDestination);
  useEffect(() => {
    const target = document.getElementById(location.hash.slice(1));
    if (target && currentDestination() !== 'dashboard-overview') target.scrollIntoView();
    const update = () => setDestination(currentDestination());
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);

  const metrics = [
    {label:'Solicitações pendentes', value:overview.pending, path:'#dashboard-leader-requests'},
    {label:'Congregações do retiro', value:event ? overview.churches : null, path:'#dashboard-catalog'},
    {label:'Eventos', value:eventCount, path:'#dashboard-catalog'},
  ];

  return <div className="admin-app">
    <AppMasthead offerInstall>
      <button type="button" disabled={signingOut} onClick={onSignOut}>{signingOut ? 'Saindo…' : 'Sair'}</button>
    </AppMasthead>
    <div className="admin-workspace">
      <nav className="admin-nav workspace-nav" aria-label="Navegação administrativa">
        {navigation.map(({id,label,path}) => <a key={id} href={'#'+id}
          aria-current={destination===id?'location':undefined}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg>{label}
        </a>)}
      </nav>
      <main className="admin-body" id="dashboard-overview" tabIndex={-1}>
        <h1>Painel administrativo</h1>
        <div className="app-scope-banner admin-scope-banner">
          <div>
            <h2>{event?.name ?? 'Gestão de eventos'}</h2>
            <p>{name}</p>
          </div>
          {event && <p className="app-scope-status">{eventStatusLabels[event.status]}</p>}
        </div>
        <dl className="workspace-metrics admin-metrics">
          {metrics.map(({label,value,path}) => <div key={label}>
            <dt><a href={path}>{label}</a></dt>
            <dd>{value?.toLocaleString('pt-BR') ?? <span aria-label="Dados ainda indisponíveis">—</span>}</dd>
          </div>)}
        </dl>
        {notice && <p className="app-feedback" role={noticeRole}>{notice}</p>}
        {children}
      </main>
    </div>
  </div>;
}
