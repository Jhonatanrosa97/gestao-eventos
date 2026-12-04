import type { CSSProperties } from 'react';
import { type EventBranding } from './eventBranding';
import './eventBrand.css';

export function brandingColors(theme:EventBranding):CSSProperties {
  return Object.fromEntries(Object.entries(theme.palette).map(([name,value])=>['--event-'+name,value]));
}

export function EventBrand({theme,variant,className=''}:{
  theme:EventBranding;variant:'card'|'login';className?:string;
}) {
  const login = variant === 'login';
  return <div className={'event-brand event-brand--'+variant+' '+className} style={brandingColors(theme)}>
    <img src={login ? theme.assets.orangeMark : theme.assets.blueMark} alt="" width={login ? 358 : 356} height={login ? 429 : 427} />
    <div>
      <p>{theme.kind}</p>
      <strong>{theme.title} {theme.year}</strong>
      {login && <p className="event-brand__tagline">{theme.tagline}</p>}
    </div>
  </div>;
}
