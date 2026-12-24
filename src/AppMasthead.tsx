import type { ReactNode } from 'react';
import { InstallApp } from './InstallApp';
import { altaFrequencia2027 } from './eventBranding';

export function AppMasthead({ children, showPublicLink = true, offerInstall = false }: {
  children?: ReactNode; showPublicLink?: boolean; offerInstall?: boolean;
}) {
  return <header className="app-masthead">
    <div className="app-masthead-inner">
      <a className="app-wordmark" href={altaFrequencia2027.publicPath}
        aria-label="Evento em Dia, página do retiro">
        <img src={altaFrequencia2027.assets.orangeMark} alt="" width="358" height="429" />
        <span>Evento em Dia</span>
      </a>
      <div className="app-masthead-actions">
        {showPublicLink && <a href={altaFrequencia2027.publicPath}>Página do retiro</a>}
        {children}
        {offerInstall && import.meta.env.PROD && <InstallApp />}
      </div>
    </div>
  </header>;
}
