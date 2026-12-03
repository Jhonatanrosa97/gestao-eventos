import { useEffect, useState } from 'react';

interface InstallPromptEvent extends Event {
  prompt(): Promise<{outcome:'accepted' | 'dismissed'}>;
}

function isStandalone() {
  return matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & {standalone?:boolean}).standalone === true;
}

export function InstallApp() {
  const [installed,setInstalled] = useState(isStandalone);
  const [prompt,setPrompt] = useState<InstallPromptEvent | null>(null);
  const [showHelp,setShowHelp] = useState(false);
  const [busy,setBusy] = useState(false);

  useEffect(() => {
    const display = matchMedia('(display-mode: standalone)');
    function capture(event:Event) {
      event.preventDefault();
      setPrompt(event as InstallPromptEvent);
    }
    function complete() {
      setInstalled(true);
      setPrompt(null);
      setShowHelp(false);
    }
    const displayChanged = () => setInstalled(isStandalone());
    window.addEventListener('beforeinstallprompt',capture);
    window.addEventListener('appinstalled',complete);
    display.addEventListener('change',displayChanged);
    return () => {
      window.removeEventListener('beforeinstallprompt',capture);
      window.removeEventListener('appinstalled',complete);
      display.removeEventListener('change',displayChanged);
    };
  }, []);

  if (installed) return null;

  async function install() {
    if (!prompt) {setShowHelp(value=>!value);return;}
    setBusy(true);
    try {
      const {outcome} = await prompt.prompt();
      if (outcome==='accepted') {setInstalled(true);setShowHelp(false);}
    } catch {
      setShowHelp(true);
    } finally {
      setPrompt(null);
      setBusy(false);
    }
  }

  return <>
    <button type="button" className="secondary" disabled={busy} onClick={install}
      aria-expanded={prompt ? undefined : showHelp} aria-controls={prompt ? undefined : 'install-help'}>
      {prompt ? 'Instalar aplicativo' : 'Como instalar'}
    </button>
    <div id="install-help" className="install-help" hidden={!showHelp}>
      <p><strong>Android:</strong> no menu do Chrome, escolha <strong>Instalar aplicativo</strong> ou <strong>Adicionar à tela inicial</strong>.</p>
      <p><strong>iPhone:</strong> no Safari, toque em <strong>Compartilhar</strong> e em <strong>Adicionar à Tela de Início</strong>. Ative <strong>Abrir como App da Web</strong> se a opção aparecer.</p>
    </div>
  </>;
}
