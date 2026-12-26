import { useEffect, useState, type FormEvent } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { currency, parsePrice } from './money';
import { validateReceipt } from './receiptFile';

type Group = {id: string; label: string};
type Entry = {id: string; participant: {display_name: string} | null};
type Operation = {
  id: string; group_name: string; submitted_by:string; kind: string; destination: string; amount_cents: number;
  distributed_cents: number; method: string; status: string; receipt_path: string | null;
  reported_at: string; effective_at: string | null; submitted_by_name: string; receiver:string | null; note:string | null;
  allocations: {registration_id:string;amount_cents:number}[];
  history: {at: string; actor: string; action: string; reason: string | null}[];
};
const bucket = 'financial-receipts';
const labels: Record<string,string> = {
  draft:'Rascunho', pending:'Em conferência', confirmed:'Confirmado', rejected:'Rejeitado', reversed:'Estornado',
  submitted:'Enviado', pix:'Pix', card:'Cartão', cash:'Dinheiro', cancelled:'Cancelado', transfer:'Transferência', other:'Outro',
};
const amount = (cents: number) => currency.format(cents/100);
const br = new Intl.DateTimeFormat('pt-BR',{timeZone:'America/Sao_Paulo', dateStyle:'short',timeStyle:'short'});

export function FinancialOperations({api, groups, admin, onChanged, userId, revision}: {
  api: SupabaseClient; groups: Group[]; admin: boolean; onChanged: () => void; userId:string; revision:number;
}) {
  const [selected,setSelected] = useState('');
  const group = groups.some(item=>item.id===selected) ? selected : groups[0]?.id;
  const [entries,setEntries] = useState<Entry[]>([]);
  const [custody,setCustody] = useState<{group_id:string;group_name:string;custody_cents:number;remitted_cents:number}[]>([]);
  const [items,setItems] = useState<Operation[]>([]);
  const [allocations,setAllocations] = useState<Record<string,string>>({});
  const [release,setRelease] = useState<{group:string;enabled:boolean}|null>(null);
  const readOnly = !group || release?.group!==group || !release.enabled;
  const [kind,setKind] = useState<'payment'|'remittance'>('payment');
  const remittance = kind==='remittance';
  const [method,setMethod] = useState('pix');
  const [filter,setFilter] = useState(admin ? 'pending' : '');
  const [search,setSearch] = useState('');
  const [total,setTotal] = useState('');
  const [operationId,setOperationId] = useState(() => crypto.randomUUID());
  const [version,setVersion] = useState(0);
  const [busy,setBusy] = useState(false);
  const [message,setMessage] = useState('');
  const distributed = Object.values(allocations).reduce((sum,value) => sum+(parsePrice(value) ?? 0),0);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const [operations, registrations, balances, permission] = await Promise.all([
          api.rpc('read_financial_operations',{p_group:group ?? null}),
          group ? api.from('registrations').select('id,participant:profiles!registrations_participant_id_fkey(display_name)')
            .eq('group_id',group).returns<Entry[]>() : null,
          api.rpc('read_financial_custody'),
          group ? api.rpc('read_manual_receipt_release',{p_group:group}) : null,
        ]);
        if (!active) return;
        if (operations.error || registrations?.error || balances.error) throw Error();
        if (group) setRelease({group,enabled:permission?.data===true && !permission.error});
        setItems(Array.isArray(operations.data) ? operations.data : []);
        setEntries(registrations?.data ?? []);
        setCustody(Array.isArray(balances.data) ? balances.data : []);
      } catch {
        if (active) setMessage('Não foi possível carregar a conferência financeira.');
      }
    }
    void load();
    return () => {active=false;};
  },[api,group,version,revision]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || !group || busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const value = (name: string) => String(fields.get(name) ?? '');
    const cents = parsePrice(total);
    const file = fields.get('receipt');
    const receipt = file instanceof File && file.size > 0 ? file : null;
    const rows = Object.entries(allocations).filter(([,raw])=>raw.trim()).map(([registration_id,raw]) =>
      ({registration_id,amount_cents:parsePrice(raw)}));
    if (!cents || (!remittance && rows.some(row=>!row.amount_cents))) {
      setMessage('Confira o valor total e as parcelas informadas.');
      return;
    }
    if ((remittance || method==='pix') && !receipt) {
      setMessage(remittance?'Anexe o comprovante bancário do repasse.':'Anexe o comprovante para registrar este Pix.');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      let format: Awaited<ReturnType<typeof validateReceipt>> | null = null;
      if (receipt) {
        try { format = await validateReceipt(receipt); }
        catch {setMessage('Anexe um PDF, JPG ou PNG válido de até 5 MB.');return;}
      }
      const common = {
        p_id:operationId,p_group:group,p_destination:value('destination'),
        p_amount:cents,p_reported:value('reported'),p_note:value('note'),
        p_extension:format?.extension ?? null,p_allocations:rows,
      };
      const created = remittance
        ? await api.rpc('create_congregation_remittance',{
          p_id:operationId,p_group:group,p_amount:cents,p_reported:value('reported'),
          p_reference:value('bank_reference'),p_extension:format?.extension,
        })
        : method==='cash'
        ? await api.rpc('create_cash_receipt',{...common,p_receiver:value('receiver'),p_declared:fields.has('cash_declared')})
        : await api.rpc('create_financial_operation',{...common,p_kind:'payment',p_method:method,p_receiver:null});
      if (created.error) {
        if (remittance && created.error.code==='23505') {setMessage('Já existe um repasse com esse identificador bancário.');return;}
        if (remittance && created.error.message==='Insufficient available custody') {setMessage('O valor supera o saldo disponível para repasse.');return;}
        throw created.error;
      }
      if (receipt && format && typeof created.data==='string') {
        const upload = await api.storage.from(bucket).upload(created.data,receipt,{contentType:format.contentType,upsert:false});
        if (upload.error) {
          const existing = await api.storage.from(bucket).download(created.data);
          if (existing.error || !existing.data) throw Error();
          await validateReceipt(existing.data,created.data);
        }
      }
      if (remittance || cents===distributed) {
        const sent = await api.rpc('submit_financial_operation',{p_id:operationId});
        if (sent.error) throw Error();
        setMessage(!remittance && value('destination')==='congregation'
          ? 'Enviado para conferência da congregação.' : 'Enviado para conferência do administrador.');
      } else setMessage('Rascunho salvo. A distribuição precisa fechar antes do envio.');
      setOperationId(crypto.randomUUID());
      setTotal('');
      setAllocations({});
      form.reset();
      setMethod('pix');
      setVersion(value=>value+1);
    } catch {
      setMessage('Não foi possível concluir. Confira os campos e repita com os mesmos dados.');
    } finally {
      setBusy(false);
    }
  }

  async function completeDraft(event: FormEvent<HTMLFormElement>, item: Operation) {
    event.preventDefault();
    if (readOnly || busy) return;
    const fields = new FormData(event.currentTarget);
    const rows = entries.flatMap(entry=>{
      const raw=String(fields.get(entry.id) ?? '').trim();
      return raw ? [{registration_id:entry.id,amount_cents:parsePrice(raw)}] : [];
    });
    if (rows.some(row=>!row.amount_cents)) {setMessage('Confira os valores distribuídos.');return;}
    setBusy(true);
    try {
      const changed=await api.rpc('update_financial_distribution',{p_id:item.id,p_allocations:rows});
      if (changed.error) throw Error();
      if (rows.reduce((sum,row)=>sum+(row.amount_cents ?? 0),0)===item.amount_cents) {
        const sent=await api.rpc('submit_financial_operation',{p_id:item.id});
        if (sent.error) throw Error();
        setMessage('Enviado para conferência.');
      } else setMessage('Distribuição atualizada. O total ainda não fecha.');
      setVersion(value=>value+1);
    } catch {
      setMessage('Não foi possível concluir o rascunho.');
    } finally {
      setBusy(false);
    }
  }

  async function review(event: FormEvent<HTMLFormElement>, item: Operation) {
    event.preventDefault();
    if (readOnly || busy) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const {error} = await api.rpc('review_financial_operation',{
        p_id:item.id,p_decision:fields.get('decision'),p_effective:fields.get('effective') || null,
        p_reason:fields.get('reason'),
      });
      if (error) throw Error();
      setVersion(value=>value+1);
      onChanged();
      setMessage('Conferência registrada.');
    } catch {
      setMessage('A operação não foi alterada. Confira a permissão, o saldo, a data e a justificativa.');
    } finally {
      setBusy(false);
    }
  }

  async function openReceipt(path: string) {
    const tab = window.open('about:blank','_blank');
    if (!tab) {setMessage('Permita abrir a aba do comprovante.');return;}
    tab.opener = null;
    try {
      const {data,error} = await api.storage.from(bucket).download(path);
      if (error || !data) throw Error();
      await validateReceipt(data,path);
      if (tab.closed) return;
      const url = URL.createObjectURL(data);
      window.setTimeout(()=>URL.revokeObjectURL(url),60_000);
      tab.location.href = url;
    } catch {
      tab.close();
      setMessage('Não foi possível abrir um PDF, JPG ou PNG válido para este comprovante.');
    }
  }

  async function cancel(event: FormEvent<HTMLFormElement>, item: Operation) {
    event.preventDefault();
    if (readOnly || busy || item.submitted_by!==userId || item.status!=='pending') return;
    const fields = new FormData(event.currentTarget);
    const reason = String(fields.get('reason') ?? '').trim();
    if (!reason || !fields.has('cancel_confirmed')) {
      setMessage('Informe o motivo e confirme o cancelamento.');
      return;
    }
    setBusy(true);
    try {
      const {error} = await api.rpc('cancel_pending_financial_operation',{
        p_id:item.id,p_reason:reason,p_confirmed:true,
      });
      if (error) throw error;
      setMessage('Recebimento cancelado. A justificativa foi registrada no histórico.');
      setVersion(value=>value+1);
      onChanged();
    } catch {
      setMessage('Não foi possível cancelar este recebimento. Atualize o painel e confira a situação.');
      setVersion(value=>value+1);
    } finally {
      setBusy(false);
    }
  }

  return <section className="catalog" id="dashboard-financial-operations" tabIndex={-1} aria-labelledby="financial-operations-title">
    <h2 id="financial-operations-title">Conferência financeira</h2>
    <p>Registre recebimentos feitos fora do aplicativo. A conferência atualiza os saldos e o histórico.</p>
    {groups.length>0 && <label>Congregação<select value={group} disabled={busy}
      onChange={event=>{setSelected(event.target.value);setAllocations({});setEntries([]);setItems([]);setTotal('');setOperationId(crypto.randomUUID());}}>
      {groups.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
    </select></label>}
    {readOnly && group && <p role="status">Recebimentos indisponíveis neste grupo. O histórico permanece disponível.</p>}
    {!readOnly && <details id="novo-lancamento-financeiro">
      <summary>Registrar recebimento externo</summary>
      <form onSubmit={save}>
        <label>Operação<select value={kind} onChange={event=>{setKind(event.target.value==='remittance'?'remittance':'payment');setAllocations({});setOperationId(crypto.randomUUID());}}>
          <option value="payment">Recebimento de participante</option>
          <option value="remittance">Repasse à organização</option>
        </select></label>
        {!remittance && <><label>Destino<select name="destination" defaultValue="" required>
          <option value="">Selecione</option><option value="congregation">Recebido pela congregação</option>
          <option value="organization">Recebido diretamente pela organização</option>
        </select></label>
        <label>Método<select name="method" value={method} onChange={event=>setMethod(event.target.value)}>{['pix','card','cash'].map(method=><option key={method} value={method}>{labels[method]}</option>)}</select></label>
        </>}
        {remittance && <label>Identificador bancário da transação<input name="bank_reference" minLength={8} maxLength={120} required /></label>}
        <label>Data e hora informadas em Brasília<input type="datetime-local" name="reported" required /></label>
        <label>Valor total (R$)<input value={total} inputMode="decimal" onChange={event=>setTotal(event.target.value)} required /></label>
        {!remittance && method==='cash' && <fieldset>
          <legend>Declaração de recebimento em dinheiro</legend>
          <label>Nome de quem recebeu<input name="receiver" required minLength={2} maxLength={120} /></label>
          <label className="check-option"><input type="checkbox" name="cash_declared" required />
            Confirmo o recebimento em dinheiro na data, no destino e no valor informados.
          </label>
        </fieldset>}
        {!remittance && <fieldset>
          <legend>Distribuição por inscrito</legend>
          <label>Buscar participante<input type="search" value={search} onChange={event=>setSearch(event.target.value)} /></label>
          <ul className="financial-allocation-list">
            {entries.filter(entry=>entry.id in allocations ||
              (entry.participant?.display_name ?? '').toLocaleLowerCase('pt-BR').includes(search.trim().toLocaleLowerCase('pt-BR'))
            ).map(entry=>{
              const name=entry.participant?.display_name ?? 'Inscrito';
              const checkboxId=`allocation-${entry.id}`;
              const amountId=`allocation-amount-${entry.id}`;
              return <li key={entry.id}>
                <div className="check-option">
                  <input id={checkboxId} type="checkbox" checked={entry.id in allocations} onChange={event=>{
                    if (event.target.checked) setAllocations(current=>({...current,[entry.id]:''}));
                    else setAllocations(current=>Object.fromEntries(Object.entries(current).filter(([id])=>id!==entry.id)));
                  }} />
                  <label htmlFor={checkboxId}>{name}</label>
                </div>
                {entry.id in allocations && <div className="financial-field">
                  <label htmlFor={amountId}>Valor da parcela de {name} (R$)</label>
                  <input id={amountId} inputMode="decimal" value={allocations[entry.id]} required
                    onChange={event=>setAllocations(current=>({...current,[entry.id]:event.target.value}))} />
                </div>}
              </li>;
            })}
          </ul>
          <p aria-live="polite">Distribuído {amount(distributed)} · {(parsePrice(total) ?? 0)>=distributed?'Falta distribuir':'Distribuição excedente'} {amount(Math.abs((parsePrice(total) ?? 0)-distributed))}</p>
        </fieldset>}
        <label>{remittance?'Comprovante bancário do repasse':method==='cash'?'Recibo interno (opcional)':'Comprovante (obrigatório para Pix)'}<input type="file" name="receipt" accept="image/png,image/jpeg,application/pdf" /></label>
        {!remittance && <label>Observações<textarea name="note" maxLength={500} /></label>}
        <button disabled={busy}>{!remittance && parsePrice(total)!==distributed?'Salvar rascunho':'Enviar para conferência'}</button>
      </form>
    </details>}
    {custody.length>0 && <details id="financial-custody"><summary>Repasses das congregações</summary>
      <ul>{custody.map(row=><li key={row.group_id}>{row.group_name} · Recebido e conferido pela congregação {amount(row.custody_cents+row.remitted_cents)} · Repassado {amount(row.remitted_cents)} · A repassar {amount(row.custody_cents)}</li>)}</ul>
    </details>}
    <p role="status">{message}</p>
    <label>Situação da conferência<select value={filter} onChange={event=>setFilter(event.target.value)}>
      <option value="">Todas</option>
      {['pending','confirmed','rejected','draft','reversed','cancelled'].map(status=><option value={status} key={status}>{labels[status]}</option>)}
    </select></label>
    {!items.some(item=>!filter || item.status===filter) && <p>Nenhum lançamento nessa situação.</p>}
    {items.filter(item=>!filter || item.status===filter).map(item=>{
      const localReceipt=item.kind==='payment' && item.destination==='congregation';
      const congregationConfirmation=localReceipt && item.status==='pending';
      const independentReview=admin && item.submitted_by!==userId && ['pending','confirmed'].includes(item.status);
      return <article className="payment-card" key={item.id} data-operation-id={item.id}>
      <h3>{item.kind==='remittance'?'Repasse':item.allocations.length>1?'Pagamento coletivo':'Pagamento individual'} · {amount(item.amount_cents)}</h3>
      <p>{item.group_name} · {labels[item.status]} · {labels[item.method]}</p>
      <dl className="balance-summary">
        <div><dt>Registrado por</dt><dd>{item.submitted_by_name}</dd></div>
        <div><dt>Destino</dt><dd>{item.destination==='congregation'?'Congregação':'Organização'}</dd></div>
        {item.kind==='remittance' && item.note && <div><dt>Conciliação</dt><dd>{item.note}</dd></div>}
        {item.method==='cash' && <div><dt>Recebido por</dt><dd>{item.receiver}</dd></div>}
        <div><dt>Data informada</dt><dd>{br.format(new Date(item.reported_at))}</dd></div>
        <div><dt>Data comprovada</dt><dd>{item.effective_at?br.format(new Date(item.effective_at)):'Aguardando conferência'}</dd></div>
        {item.history.find(entry=>entry.action==='confirmed') && <div><dt>Conferido por</dt>
          <dd>{item.history.find(entry=>entry.action==='confirmed')?.actor}</dd></div>}
      </dl>
      {item.receipt_path && item.status!=='draft' && <button type="button" className="secondary" onClick={()=>void openReceipt(item.receipt_path!)}>Abrir comprovante</button>}
      {!readOnly && item.submitted_by===userId && item.kind==='payment' && item.status==='draft' && <details>
        <summary>Editar distribuição do rascunho</summary>
        <form key={version} onSubmit={event=>void completeDraft(event,item)}>
          {entries.map(entry=><label key={entry.id}>{entry.participant?.display_name ?? 'Inscrito'}
            <input name={entry.id} inputMode="decimal" defaultValue={item.allocations
              .filter(allocation=>allocation.registration_id===entry.id).map(allocation=>(allocation.amount_cents/100).toFixed(2))[0]} />
          </label>)}
          <button disabled={busy}>Salvar distribuição</button>
        </form>
      </details>}
      {!readOnly && item.kind==='payment' && item.status==='pending' && item.submitted_by===userId && <details>
        <summary>Cancelar recebimento</summary>
        <form onSubmit={event=>void cancel(event,item)}>
          <label>Motivo do cancelamento<textarea name="reason" required maxLength={500} /></label>
          <label className="check-option"><input type="checkbox" name="cancel_confirmed" required />
            Confirmo o cancelamento deste recebimento.
          </label>
          <button disabled={busy}>Confirmar cancelamento</button>
        </form>
      </details>}
      {!readOnly && admin && item.submitted_by===userId && !localReceipt && item.status==='pending' &&
        <p>A conferência precisa ser feita por outro administrador.</p>}
      {!readOnly && (congregationConfirmation || independentReview) && <form onSubmit={event=>void review(event,item)}>
        <label>Decisão<select name="decision">
          {item.status==='pending' ? <><option value="confirmed">Confirmar</option>{independentReview && <option value="rejected">Rejeitar</option>}</> : <option value="reversed">Estornar</option>}
        </select></label>
        {item.status==='pending' && <label>Data e hora efetivas comprovadas em Brasília<input type="datetime-local" name="effective" /></label>}
        <label>Justificativa<textarea name="reason" required maxLength={500} /></label>
        <label className="check-option"><input type="checkbox" name="decision_confirmed" required />
          Conferi os dados e confirmo esta decisão.
        </label>
        <button disabled={busy}>{congregationConfirmation && !independentReview?'Confirmar recebimento':'Registrar decisão'}</button>
      </form>}
      <details><summary>Histórico</summary><ul>{item.history.map((entry,index)=><li key={index}>
        {labels[entry.action]} · {entry.actor} · {br.format(new Date(entry.at))}{entry.reason && <p>{entry.reason}</p>}
      </li>)}</ul></details>
    </article>;})}
  </section>;
}
