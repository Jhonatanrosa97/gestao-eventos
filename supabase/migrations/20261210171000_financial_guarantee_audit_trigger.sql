begin;

-- Evaluate on the final audit insert, after the operation and all allocations are booked.
-- This also makes the review RPC correct when constraints are immediate.
create function app_private.evaluate_audited_operation_guarantees()
returns trigger language plpgsql security definer set search_path=''
as $$
declare
  item app_private.financial_operations%rowtype;
  allocation app_private.financial_allocations%rowtype;
begin
  if new.action not in ('confirmed','reversed') then return new; end if;
  select * into item from app_private.financial_operations where id=new.operation_id;
  if item.kind<>'payment' then return new; end if;
  for allocation in select * from app_private.financial_allocations where operation_id=item.id order by registration_id loop
    if new.action='confirmed' then
      insert into app_private.financial_payment_evidence(submission_id,effective_at,validated_by,justification,destination)
      values(allocation.submission_id,item.effective_at,new.actor_id,new.reason,item.destination);
    end if;
    perform app_private.evaluate_financial_guarantee(allocation.registration_id);
  end loop;
  return new;
end;
$$;
revoke all on function app_private.evaluate_audited_operation_guarantees() from public,anon,authenticated;

drop trigger evaluate_operation_guarantees on app_private.financial_operations;
create trigger evaluate_audited_operation_guarantees after insert on app_private.financial_operation_history
  for each row execute function app_private.evaluate_audited_operation_guarantees();

notify pgrst,'reload schema';
commit;
