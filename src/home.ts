import { appPath } from './eventBranding';

const authQuery = ['evento','cadastro','recuperar','primeiro-acesso','solicitar-acesso','code','token_hash','error'];
const authFragment = ['convite','access_token','refresh_token','error','error_code'];
const query = new URLSearchParams(location.search);
const fragment = new URLSearchParams(location.hash.slice(1));

if (authQuery.some(key=>query.has(key)) || authFragment.some(key=>fragment.has(key))) {
  location.replace(appPath + location.search + location.hash);
} else {
  void import('./event-page');
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    void navigator.serviceWorker.register('/sw.js').catch(()=>{});
  }
}
