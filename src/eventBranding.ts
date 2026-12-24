export type EventBranding = {
  key: string;
  title: string;
  year: number;
  kind: string;
  tagline: string;
  organizer: string;
  publicPath: string;
  palette: {
    orange: string;
    red: string;
    darkRed: string;
    cyan: string;
    teal: string;
    darkTeal: string;
    gold: string;
    black: string;
  };
  assets: {
    orangeWordmark: string;
    blueWordmark: string;
    blueMark: string;
    creamMark: string;
    orangeMark: string;
    blackMark: string;
  };
};

const asset = '/brand/alta-frequencia-2027/';
export const altaFrequencia2027: EventBranding = {
  key: 'alta-frequencia-2027',
  title: 'Alta Frequência',
  year: 2027,
  kind: 'Retiro de Verão',
  tagline: 'Ouvindo a voz de Deus',
  organizer: 'Igreja do Evangelho Quadrangular',
  publicPath: '/',
  palette: {
    orange:'#F76508', red:'#F61504', darkRed:'#B22216', cyan:'#91DFE2',
    teal:'#5DA1A2', darkTeal:'#336465', gold:'#EFA03F', black:'#000000',
  },
  assets: {
    orangeWordmark: asset+'logotipo-laranja.png',
    blueWordmark: asset+'logotipo-azul.png',
    blueMark: asset+'simbolo-azul.png',
    creamMark: asset+'simbolo-bege.png',
    orangeMark: asset+'simbolo-laranja.png',
    blackMark: asset+'simbolo-preto.png',
  },
};

export const eventBrandings = [altaFrequencia2027];

export function findEventBranding(key?:string | null) {
  return eventBrandings.find(theme => theme.key === key);
}

export const appPath = '/app/';

export function eventLoginPath(theme:EventBranding) {
  return appPath + '?' + new URLSearchParams({evento:theme.key});
}

export function registrationPath(eventKey?: string) {
  const params = new URLSearchParams({cadastro:'1'});
  if (eventKey) params.set('evento', eventKey);
  return appPath + '?' + params;
}
