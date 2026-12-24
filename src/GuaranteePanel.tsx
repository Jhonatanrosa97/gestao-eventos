import {useEffect,useState,type FormEvent} from 'react';
import type {SupabaseClient} from '@supabase/supabase-js';
import {currency,parsePrice} from './money';

type Lot = {id:string;name:string;minimum_deposit_cents:number|null};
type Guarantee = {
  registration_id:string;participant:string;congregation:string;status:string;price_cents:number|null;
  confirmed_cents:number;lot_name:string|null;balance_due_on:string|null;
  balance_deadline_status:keyof typeof deadlines|null;history:{action:string;reason:string;actor:string;at:string}[];
};
const labels:Record<string,string> = {
  review:'Em revisão',provisional:'Aguardando entrada',guaranteed:'Lote garantido',exception:'Exceção autorizada',
  legacy:'Valor histórico',assigned:'Lote atribuído',awaiting_deposit:'Entrada Pix a comprovar',
  kept:'Preço mantido',cancelled:'Garantia revogada',
};
const deadlines={due:'Saldo a quitar',overdue:'Prazo vencido',settled_on_time:'Quitado no prazo',settled_late:'Quitado após o prazo'};
const money = (cents:number)=>currency.format(cents/100);

export function GuaranteePanel({api,eventId,lots,revision,onChanged,readOnly}: {
  api:SupabaseClient;eventId:string;lots:Lot[];revision:number;onChanged:()=>void;readOnly:boolean;
}) {
  const [rows,setRows] = useState<Guarantee[]>([]);
  const [selected,setSelected] = useState('');
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  const [version,setVersion] = useState(0);
  const row = rows.find(item=>item.registration_id===selected);
  useEffect(()=>{
    let current=true;
    void api.rpc('read_guarantee_panel',{p_event:eventId}).then(({data,error})=>{
      if (!current) return;
      if (error) setMessage('Não foi possível carregar as garantias.');
      else setRows(Array.isArray(data)?data:[]);
    });
    return ()=>{current=false;};
  },[api,eventId,revision,version]);

  async function decide(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || !row || busy) return;
    const data=new FormData(event.currentTarget);
    const reason=String(data.get('reason') ?? '').trim();
    if (!reason) {setMessage('Informe a justificativa.');return;}
    const minimum=parsePrice(String(data.get('minimum') ?? ''));
    if (row.status==='provisional' && !minimum) {setMessage('Informe o valor mínimo autorizado.');return;}
    setBusy(true);
    try {
      const {error}=row.status==='review'
        ? await api.rpc('decide_price_guarantee',{p_registration:row.registration_id,p_keep:data.get('decision')==='keep',p_reason:reason})
        : await api.rpc('grant_price_exception',{p_registration:row.registration_id,p_lot:data.get('lot'),p_minimum:minimum,p_reason:reason});
      if (error) {
        setMessage('A decisão não foi aplicada. Confira o estado da garantia, o lote e os pagamentos comprovados.');
        return;
      }
      setVersion(value=>value+1);
      onChanged();
      setMessage('Decisão registrada no histórico.');
    } catch {
      setMessage('Não foi possível registrar a decisão. Confira a conexão.');
    } finally {
      setBusy(false);
    }
  }

  return <details className="payment-card">
    <summary>Garantias e exceções individuais</summary>
    {!rows.length && <p>Sem inscrições elegíveis para revisão neste evento.</p>}
    {rows.length>0 && <label>Participante<select value={selected} onChange={event=>setSelected(event.target.value)} disabled={busy}>
      <option value="">Selecione uma inscrição</option>
      {rows.map(item=><option key={item.registration_id} value={item.registration_id}>
        {item.participant} · {item.congregation} · {labels[item.status]}
      </option>)}
    </select></label>}
    {row && <>
      <p><strong>{labels[row.status]}</strong>{row.lot_name && <> · {row.lot_name}</>}</p>
      {row.price_cents!==null && <p>{row.status==='provisional'?'Preço provisório':'Preço registrado'} {money(row.price_cents)}</p>}
      <p>Pagamentos confirmados {money(row.confirmed_cents)}</p>
      {row.balance_due_on && <p>Saldo até {row.balance_due_on.split('-').reverse().join('/')}
        {row.balance_deadline_status && ' · '+deadlines[row.balance_deadline_status]}</p>}
      {!readOnly && (row.status==='review' || (row.status==='provisional' && lots.length>0)) &&
        <form key={row.registration_id+row.status} onSubmit={decide}>
          {row.status==='review' ? <label>Decisão<select name="decision" defaultValue="" required>
            <option value="">Selecione</option><option value="keep">Manter preço garantido</option>
            <option value="revoke">Revogar garantia</option>
          </select></label> : <>
            <label>Lote<select name="lot" defaultValue="" required>
              <option value="">Selecione</option>
              {lots.map(lot=><option key={lot.id} value={lot.id}>{lot.name}{lot.minimum_deposit_cents===null?"": " · mínimo "+money(lot.minimum_deposit_cents)}</option>)}
            </select></label>
            <label>Mínimo autorizado (R$)<input name="minimum" inputMode="decimal" required /></label>
          </>}
          <label>Justificativa<textarea name="reason" maxLength={500} required /></label>
          <button disabled={busy}>{row.status==='review'?'Registrar decisão':'Autorizar exceção'}</button>
        </form>}
      {row.history.length>0 && <ul className="payment-list">{row.history.map((entry,index)=><li key={index}>
        <strong>{labels[entry.action] ?? entry.action}</strong> · {entry.actor} · {new Date(entry.at).toLocaleString('pt-BR',{timeZone:'America/Sao_Paulo'})}
        <p>{entry.reason}</p>
      </li>)}</ul>}
    </>}
    <p role="status">{message}</p>
  </details>;
}
