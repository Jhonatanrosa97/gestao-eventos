import { useState } from 'react';
import './official-retreat-pix.css';

const pixKey = '65323157000101';

export function OfficialRetreatPix() {
  const [message, setMessage] = useState('');

  async function copy() {
    try {
      await navigator.clipboard.writeText(pixKey);
      setMessage('Chave Pix copiada.');
    } catch {
      setMessage('Selecione e copie o CNPJ manualmente.');
    }
  }

  return <section className="official-retreat-pix" aria-labelledby="official-retreat-pix-title">
    <h2 id="official-retreat-pix-title">Pix oficial do retiro</h2>
    <dl>
      <div><dt>Chave Pix · CNPJ</dt><dd>65.323.157/0001-01</dd></div>
      <div><dt>Beneficiário</dt><dd>JESSICA RAMOS ADAO</dd></div>
    </dl>
    <p>Confira o beneficiário no seu banco e envie o comprovante ao líder responsável pela sua inscrição.</p>
    <button type="button" onClick={()=>void copy()}>Copiar chave Pix</button>
    <p role="status">{message}</p>
  </section>;
}
