begin;
set local lock_timeout='5s';

alter table app_private.financial_operations
  drop constraint financial_operations_status_check,
  add constraint financial_operations_status_check
    check (status in ('draft','pending','confirmed','rejected','reversed','cancelled'));
alter table app_private.financial_operation_history
  drop constraint financial_operation_history_action_check,
  add constraint financial_operation_history_action_check
    check (action in ('submitted','confirmed','rejected','reversed','cancelled'));

-- Extend only the existing eligible methods. Keep scope, role and Storage checks.
do $$
declare target regprocedure;
declare definition text;
declare amended text;
begin
  foreach target in array array[
    'app_private.create_financial_operation(uuid,uuid,text,text,integer,text,timestamp,text,text,text,jsonb)'::regprocedure,
    'app_private.manual_payment_group(uuid)'::regprocedure,
    'app_private.accesses_financial_receipt(text,boolean)'::regprocedure,
    'eed_release_pause.reject_receipt_write()'::regprocedure
  ] loop
    definition := pg_get_functiondef(target);
    amended := replace(definition, 'o.method in (''pix'',''card'')', 'o.method in (''pix'',''card'',''cash'')');
    amended := replace(amended,'p_method not in (''pix'',''card'')','p_method not in (''pix'',''card'',''cash'')');
    amended := replace(amended,'External participant receipts must use Pix or card',
      'External participant receipts must use Pix, card or cash');
    if amended=definition then raise exception 'Contrato de recebimento divergente: %', target; end if;
    execute amended;
  end loop;
end $$;

create function public.create_cash_receipt(
  p_id uuid,p_group uuid,p_destination text,p_amount integer,p_reported timestamp,
  p_receiver text,p_note text,p_extension text,p_allocations jsonb,p_declared boolean
) returns text language plpgsql security definer set search_path='' as $$
declare receipt text;
begin
  if p_declared is distinct from true or length(coalesce(btrim(p_receiver),'')) not between 2 and 120
    or p_reported is null or p_amount is null or p_amount<=0 then
    raise exception using errcode='22023', message='Cash declaration required';
  end if;
  perform app_private.open_manual_receipt_context(p_group,false);
  receipt:=app_private.create_financial_operation(p_id,p_group,'payment',p_destination,p_amount,'cash',
    p_reported,p_receiver,p_note,p_extension,p_allocations);
  perform app_private.close_manual_receipt_context();
  return receipt;
end;
$$;

create function public.cancel_pending_financial_operation(p_id uuid,p_reason text,p_confirmed boolean)
returns void language plpgsql security definer set search_path='' as $$
declare
  item app_private.financial_operations%rowtype;
  reason text:=nullif(btrim(p_reason),'');
begin
  if p_confirmed is distinct from true or reason is null or length(reason)>500 then
    raise exception using errcode='22023',message='Cancellation confirmation and reason required';
  end if;
  select * into item from app_private.financial_operations where id=p_id;
  if not found or item.submitted_by is distinct from auth.uid() or item.kind<>'payment'
    or app_private.manual_payment_group(p_id) is null then
    raise exception using errcode='42501',message='Pending cancellation unavailable';
  end if;
  perform app_private.open_manual_receipt_context(item.group_id,false);
  select * into strict item from app_private.financial_operations where id=p_id for update;
  if item.status='cancelled' and exists (
    select from app_private.financial_operation_history
    where operation_id=p_id and action='cancelled' and actor_id=auth.uid() and financial_operation_history.reason=btrim(p_reason)
  ) then
    perform app_private.close_manual_receipt_context();
    return;
  end if;
  if item.status<>'pending' then
    raise exception using errcode='22023',message='Only pending receipts may be cancelled';
  end if;
  update app_private.financial_operations set status='cancelled' where id=p_id;
  insert into app_private.financial_operation_history(operation_id,actor_id,action,reason)
    values(p_id,auth.uid(),'cancelled',reason);
  perform app_private.close_manual_receipt_context();
end;
$$;

revoke all on function public.create_cash_receipt(uuid,uuid,text,integer,timestamp,text,text,text,jsonb,boolean),
  public.cancel_pending_financial_operation(uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.create_cash_receipt(uuid,uuid,text,integer,timestamp,text,text,text,jsonb,boolean),
  public.cancel_pending_financial_operation(uuid,text,boolean) to authenticated;
notify pgrst,'reload schema';
commit;
