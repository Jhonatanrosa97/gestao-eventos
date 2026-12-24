-- Compare database_rows in the source and isolated restore. Compare source_versions
-- only between reads of the source. Storage versions are assigned anew on upload.
with tracked as (
  select 'registrations' as name, to_jsonb(r) as row_data, r.xmin::text as version from public.registrations r
  union all select 'payment_submissions', to_jsonb(p), p.xmin::text from public.payment_submissions p
  union all select 'confirmed_payments', to_jsonb(p), p.xmin::text from public.confirmed_payments p
  union all select 'payment_audit', to_jsonb(a), a.xmin::text from app_private.payment_audit a
  union all select 'churches', to_jsonb(c), c.xmin::text from public.churches c
  union all select 'congregation_leaders', to_jsonb(l), l.xmin::text from public.congregation_leaders l
  union all select 'group_leaders', to_jsonb(l), l.xmin::text from public.group_leaders l
  union all select 'organization_admins', to_jsonb(a), a.xmin::text from public.organization_admins a
  union all select 'profiles', to_jsonb(p), p.xmin::text from public.profiles p
  union all select 'events', to_jsonb(e), e.xmin::text from public.events e
  union all select 'auth_users', to_jsonb(u), u.xmin::text from auth.users u
  union all select 'auth_identities', to_jsonb(i), i.xmin::text from auth.identities i
),
hashed as (
  select name, encode(sha256(convert_to(row_data::text, 'UTF8')), 'hex') as row_sha, version
  from tracked
),
relation_counts as (
  select name, count(*) as quantity,
    encode(sha256(convert_to(string_agg(row_sha, '' order by row_sha), 'UTF8')), 'hex') as content_sha,
    encode(sha256(convert_to(string_agg(row_sha || ':' || version, ',' order by row_sha,version), 'UTF8')), 'hex') as source_sha
  from hashed group by name
),
receipt_objects as (
  select id, bucket_id, name, version, updated_at, metadata->>'size' as byte_size,
    metadata->>'eTag' as etag, metadata->>'mimetype' as media_type
  from storage.objects where bucket_id in ('payment-receipts','financial-receipts')
)
select jsonb_build_object(
  'database_rows',coalesce((select jsonb_object_agg(name,jsonb_build_object('count',quantity,'sha256',content_sha))
    from relation_counts),'{}'::jsonb),
  'source_versions',coalesce((select jsonb_object_agg(name,source_sha) from relation_counts),'{}'::jsonb),
  'source_receipt_inventory_sha256',(select encode(sha256(convert_to(
    coalesce(jsonb_agg(to_jsonb(o) order by bucket_id,name)::text,'[]'),'UTF8')),'hex') from receipt_objects o),
  'receipt_count',(select count(*) from receipt_objects),
  'private_bucket_count',(select count(*) from storage.buckets
    where id in ('payment-receipts','financial-receipts') and public is false),
  'public_bucket_count',(select count(*) from storage.buckets
    where id in ('payment-receipts','financial-receipts') and public),
  'objects_without_version_or_size',(select count(*) from receipt_objects where version is null or byte_size is null),
  'references_without_object',(select count(*) from public.payment_submissions p
    where p.receipt_path is not null and not exists (
      select 1 from receipt_objects o where o.bucket_id='payment-receipts' and o.name=p.receipt_path
    )),
  'objects_without_payment',(select count(*) from receipt_objects o where o.bucket_id='payment-receipts' and not exists (
    select 1 from public.payment_submissions p where p.receipt_path=o.name
  ))
) as inventory;
