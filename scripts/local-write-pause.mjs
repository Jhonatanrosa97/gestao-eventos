// Temporary trigger-based maintenance rehearsal. The caller must validate the local lab.
export const pauseSql=`
begin;
set local lock_timeout='5s';
set local statement_timeout='25s';
create schema eed_release_pause;
revoke all on schema eed_release_pause from public;
create function eed_release_pause.reject_app_write() returns trigger
language plpgsql set search_path='' as $$
begin
  raise exception using errcode='PT503', message='EED_WRITES_PAUSED';
end;
$$;
create function eed_release_pause.reject_receipt_write() returns trigger
language plpgsql set search_path='' as $$
begin
  if (tg_op<>'INSERT' and old.bucket_id in ('payment-receipts','financial-receipts'))
    or (tg_op<>'DELETE' and new.bucket_id in ('payment-receipts','financial-receipts')) then
    raise exception using errcode='PT503', message='EED_WRITES_PAUSED';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
do $$
declare item record;
begin
  for item in
    select n.nspname,c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname in ('public','app_private') and c.relkind in ('r','p') and not c.relispartition
    order by n.nspname,c.relname
  loop
    execute format('create trigger eed_release_write_pause before insert or update or delete or truncate on %I.%I
      for each statement execute function eed_release_pause.reject_app_write()',item.nspname,item.relname);
  end loop;
end;
$$;
create trigger eed_release_write_pause before insert or update or delete on storage.objects
  for each row execute function eed_release_pause.reject_receipt_write();
commit;
`;

export const resumeSql=`
begin;
set local lock_timeout='5s';
set local statement_timeout='25s';
do $$
declare item record;
begin
  for item in
    select n.nspname,c.relname,t.tgname from pg_trigger t
    join pg_class c on c.oid=t.tgrelid
    join pg_namespace n on n.oid=c.relnamespace
    join pg_proc p on p.oid=t.tgfoid join pg_namespace f on f.oid=p.pronamespace
    where not t.tgisinternal and t.tgparentid=0 and t.tgname='eed_release_write_pause'
      and f.nspname='eed_release_pause' and p.proname in ('reject_app_write','reject_receipt_write')
    order by n.nspname,c.relname
  loop
    execute format('drop trigger %I on %I.%I',item.tgname,item.nspname,item.relname);
  end loop;
end;
$$;
drop function eed_release_pause.reject_app_write();
drop function eed_release_pause.reject_receipt_write();
drop schema eed_release_pause;
commit;
`;
