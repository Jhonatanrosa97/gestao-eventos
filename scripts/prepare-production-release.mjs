import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const existingVersions = ['20261207190456', '20261207190513'];
const migrations = [
  '20261210140000_leader_access_requests.sql',
  '20261210150000_financial_lot_schedule.sql',
  '20261210160000_financial_operations.sql',
  '20261210170000_financial_price_guarantees.sql',
  '20261210171000_financial_guarantee_audit_trigger.sql',
  '20261210172000_financial_guarantee_panel.sql',
  '20261210173000_deferred_pix_receipts.sql',
];
const financeTables = [
  'public.registrations', 'public.payment_submissions', 'public.confirmed_payments', 'public.event_payment_settings',
  'app_private.event_participant_details', 'app_private.event_payment_settings_audit', 'app_private.event_pricing_lots',
  'app_private.payment_audit', 'app_private.registration_price_audit',
  'app_private.financial_lots', 'app_private.financial_lot_audit', 'app_private.financial_operations',
  'app_private.financial_allocations', 'app_private.financial_operation_history', 'app_private.financial_payment_evidence',
  'app_private.financial_price_guarantees', 'app_private.financial_guarantee_history',
];
const targets = financeTables.map(table => "to_regclass('" + table + "')").join(',\n      ');

export const productionPause = `begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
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
create function eed_release_pause.cover_financial_tables() returns void
language plpgsql set search_path='' as $$
declare
  target regclass;
begin
  foreach target in array array[
      ${targets}]
  loop
    if target is not null and not exists (
      select 1 from pg_trigger where tgrelid=target and tgname='eed_release_write_pause'
        and tgfoid='eed_release_pause.reject_app_write()'::regprocedure and tgenabled in ('O','A')
    ) then
      execute format('create trigger eed_release_write_pause
        before insert or update or delete or truncate on %s for each statement
        execute function eed_release_pause.reject_app_write()',target);
    end if;
  end loop;
end;
$$;
revoke all on all functions in schema eed_release_pause from public,anon,authenticated;
select eed_release_pause.cover_financial_tables();
create trigger eed_release_write_pause before insert or update or delete on storage.objects
  for each row execute function eed_release_pause.reject_receipt_write();
commit;
`;

export const productionResume = `begin;
set local lock_timeout='5s';
set local statement_timeout='25s';

-- The release operator owns this function, but does not own storage.objects.
-- Allow CASCADE only when the one dependent object is our Storage trigger.
do $$
declare
  hook oid := 'eed_release_pause.reject_receipt_write()'::regprocedure;
begin
  if (select count(*) from pg_depend
      where refclassid='pg_proc'::regclass and refobjid=hook) <> 1
    or not exists (
      select 1 from pg_depend d
      join pg_trigger t on d.classid='pg_trigger'::regclass and d.objid=t.oid
      where d.refclassid='pg_proc'::regclass and d.refobjid=hook
        and d.objsubid=0 and d.refobjsubid=0 and d.deptype='n'
        and t.tgrelid='storage.objects'::regclass and t.tgfoid=hook
        and t.tgname='eed_release_write_pause' and not t.tgisinternal and t.tgparentid=0
    ) then
    raise exception 'Unexpected dependencies on the release Storage pause function';
  end if;
end;
$$;

drop function eed_release_pause.reject_receipt_write() cascade;

do $$
declare item record;
begin
  for item in
    select n.nspname,c.relname,t.tgname from pg_trigger t
    join pg_class c on c.oid=t.tgrelid
    join pg_namespace n on n.oid=c.relnamespace
    where not t.tgisinternal and t.tgparentid=0 and t.tgname='eed_release_write_pause'
      and t.tgfoid='eed_release_pause.reject_app_write()'::regprocedure
    order by n.nspname,c.relname
  loop
    execute format('drop trigger %I on %I.%I',item.tgname,item.nspname,item.relname);
  end loop;
end;
$$;

drop function eed_release_pause.cover_financial_tables();
drop function eed_release_pause.reject_app_write();
drop schema eed_release_pause;
commit;
`;

export const pauseStatus = `with targets as (
  select unnest(array[
      ${targets}, to_regclass('storage.objects')]) as relation
)
select count(*) as tables_present,
  count(*) filter(where t.oid is not null) as protected_tables,
  coalesce(array_agg(relation::text) filter(where t.oid is null),array[]::text[]) as missing
from targets
left join pg_trigger t on t.tgrelid=relation and t.tgname='eed_release_write_pause'
  and t.tgenabled in ('O','A')
  and t.tgfoid=case when relation=to_regclass('storage.objects')
    then to_regprocedure('eed_release_pause.reject_receipt_write()')
    else to_regprocedure('eed_release_pause.reject_app_write()') end
where relation is not null;
`;

export function guardMigration(sql) {
  if (!/^begin;\s/i.test(sql) || !/\ncommit;\s*$/i.test(sql)) {
    throw new Error('A migration precisa ter uma transação explícita.');
  }
  return sql.replace(/^begin;\s*\n/i, "begin;\nset local lock_timeout='5s';\n\n")
    .replace(/\ncommit;\s*$/i, '\nselect eed_release_pause.cover_financial_tables();\ncommit;\n');
}

const sha256 = text => createHash('sha256').update(text).digest('hex');
const financialInventory = `with content(name, payload) as (
  select 'registrations',to_jsonb(r)-'financial_lot_eligible' from public.registrations r
  union all select 'payment_submissions',to_jsonb(s) from public.payment_submissions s
  union all select 'confirmed_payments',to_jsonb(p) from public.confirmed_payments p
  union all select 'payment_audit',to_jsonb(a) from app_private.payment_audit a
  union all select 'balances',to_jsonb(b) from public.registration_balances b
  union all select 'receipts',to_jsonb(o) from storage.objects o
    where o.bucket_id in ('payment-receipts','financial-receipts')
), hashed as (
  select name,encode(sha256(convert_to(payload::text,'UTF8')),'hex') as row_hash from content
)
select name,count(*) as row_count,
  encode(sha256(convert_to(string_agg(row_hash,'' order by row_hash),'UTF8')),'hex') as sha256
from hashed group by name order by name;
`;
async function prepare() {
  if (process.argv.length !== 2) throw new Error('Uso: node scripts/prepare-production-release.mjs');
  process.umask(0o077);
  const root = await mkdtemp(join(tmpdir(), 'eed-release-'));
  const write = (path, data) => writeFile(join(root, path), data, { flag:'wx', mode:0o600 });
  await write('pause.sql', productionPause);
  await write('resume.sql', productionResume);
  await write('pause-status.sql', pauseStatus);
  await write('inventory.sql', financialInventory);
  const ledger = [];
  const files = [];
  for (const [index, file] of migrations.entries()) {
    const input = await readFile(new URL('../supabase/migrations/' + file, import.meta.url), 'utf8');
    const staged = guardMigration(input);
    const step = String(index + 1).padStart(2, '0');
    const directory = join(step, 'supabase', 'migrations');
    await mkdir(join(root, directory), { recursive:true, mode:0o700 });
    await write(join(step, 'supabase', 'config.toml'), 'project_id = "eed-release-prepared"\n[db.seed]\nenabled = false\n');
    for (const version of existingVersions) {
      // Historical markers only. The dry-run must never propose these files.
      await write(join(directory, version + '_historical_marker.sql'),
        "do $$ begin raise exception 'Historical marker must never run'; end $$;\n");
    }
    files.push({ file, staged });
    for (const entry of files) await write(join(directory, entry.file), entry.staged);
    ledger.push({ step, file, original:sha256(input), staged:sha256(staged) });
  }
  await write('manifest.json', JSON.stringify({ existingVersions, ledger }, null, 2) + '\n');
  console.log(root);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  prepare().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
