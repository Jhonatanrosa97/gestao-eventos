import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { retreatDashboard } from '../scripts/local-release-checks.mjs';

test('os seletores da retomada identificam o painel modernizado do retiro', async t=>{
  const stylesheet='\0release-test-styles';
  const vite=await createServer({
    root:fileURLToPath(new URL('../',import.meta.url)),configFile:false,envFile:false,logLevel:'silent',
    server:{hmr:false,watch:null},
    plugins:[{
      name:'release-test-html',enforce:'pre',
      resolveId(id){ if (id.endsWith('.css')) return stylesheet; },
      load(id){ if (id===stylesheet) return 'export {};'; },
    }],
  });
  t.after(()=>vite.close());
  const {LeaderDashboard}=await vite.ssrLoadModule('/src/LeaderDashboard.tsx');
  const html=renderToStaticMarkup(createElement(LeaderDashboard,{
    api:{},groups:[{id:'grupo-fictício',label:'Congregação fictícia A',eventId:'retiro-fictício'}],
    eventId:'retiro-fictício',name:'Líder fictício',eventName:'Retiro fictício',userId:'líder-fictício',
    financialPaused:true,event:{id:"retiro-fictício",name:"Retiro fictício",status:"draft"},noticeRole:"status",showAdmin:false,revision:0,catalogRevision:0,onChanged(){},onSignOut(){},signingOut:false,
  }));
  assert.equal(html.match(/<h1[^>]*>([^<]*)<\/h1>/)?.[1],retreatDashboard.heading);
  assert.equal(html.match(/<nav[^>]*aria-label="([^"]+)"/)?.[1],retreatDashboard.navigation);
  assert.match(html,/>Congregação fictícia A</);
  assert.match(html,/>Meu grupo</);
  assert.doesNotMatch(html,/<h[1-6][^>]*>Minhas congregações<\/h[1-6]>|aria-label="Atalhos do painel"/);
});
