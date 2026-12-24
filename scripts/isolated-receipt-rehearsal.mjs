import { createClient } from '@supabase/supabase-js';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createManifest, verifyManifest } from './backup-manifest.mjs';

function localEndpoint(name) {
  const url = new URL(process.env[name] ?? '');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' ||
      url.username || url.password || url.search || url.hash) {
    throw new Error(name+' deve apontar para um Supabase local separado por porta.');
  }
  return url.origin;
}

function setting(name) {
  const value = process.env[name];
  if (!value) throw new Error('Variável ausente: '+name);
  return value;
}

async function asLeader(endpoint, prefix, role) {
  const email = setting(prefix+role+'_EMAIL');
  if (!email.endsWith('@example.invalid')) throw new Error('Use somente contas fictícias em example.invalid.');
  const client = createClient(endpoint,setting(prefix+'PUBLIC_KEY'),authOptions);
  const {error} = await client.auth.signInWithPassword({email,password:setting(prefix+role+'_PASSWORD')});
  if (error) throw new Error('Falha de autenticação da fixture '+role+'.');
  return client;
}

async function verifyReceipt(endpoint, prefix, expected) {
  const owner = await asLeader(endpoint,prefix,'ALLOWED');
  const outsider = await asLeader(endpoint,prefix,'DENIED');
  const file = await owner.storage.from(bucket).download(key);
  if (file.error || !file.data) throw new Error('A conta autorizada não conseguiu baixar o comprovante.');
  const bytes = Buffer.from(await file.data.arrayBuffer());
  if (!bytes.length) throw new Error('O comprovante está vazio.');
  if (expected) assert.ok(bytes.equals(expected),'Os bytes recuperados divergem do pacote.');
  const blocked = await outsider.storage.from(bucket).download(key);
  if (!blocked.error || blocked.data) throw new Error('O comprovante foi acessível de outra congregação.');
  return {bytes,contentType:file.data.type};
}

const authOptions = {auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}};
const bucket = 'payment-receipts';
const key = process.argv[3];
try {
  if (process.argv.length!==5 || !/^[a-f0-9-]{36}\.(png|jpg|jpeg|pdf)$/.test(key ?? '')) {
    throw new Error('Uso: node scripts/isolated-receipt-rehearsal.mjs <database.dump> <chave fictícia> <diretório de saída>');
  }
  const source = localEndpoint('EED_SOURCE_API');
  const target = localEndpoint('EED_TARGET_API');
  if (source===target) throw new Error('Origem e destino precisam ser ambientes distintos.');
  for (const prefix of ['EED_SOURCE_','EED_TARGET_']) {
    if (setting(prefix+'ALLOWED_EMAIL')===setting(prefix+'DENIED_EMAIL')) {
      throw new Error('Use duas contas fictícias de congregações diferentes em cada ambiente.');
    }
  }
  const root = await mkdtemp(join(resolve(process.argv[4]),'eed-restore-'));
  const objectPath = join(root,'objects',bucket,key);
  await mkdir(join(root,'objects',bucket),{recursive:true,mode:0o700});
  const original = await verifyReceipt(source,'EED_SOURCE_');
  await copyFile(process.argv[2],join(root,'database.dump'));
  await writeFile(objectPath,original.bytes,{flag:'wx',mode:0o600});
  await createManifest(root);
  await verifyManifest(root);

  const corrupted = await mkdtemp(join(root,'tamper-'));
  await mkdir(join(corrupted,'objects',bucket),{recursive:true,mode:0o700});
  await copyFile(join(root,'database.dump'),join(corrupted,'database.dump'));
  await copyFile(join(root,'manifest.json'),join(corrupted,'manifest.json'));
  const damaged = Buffer.from(original.bytes);
  damaged[0] ^= 1;
  await writeFile(join(corrupted,'objects',bucket,key),damaged,{flag:'wx',mode:0o600});
  await assert.rejects(verifyManifest(corrupted),/diverge do manifesto/);

  const operator = createClient(target,setting('EED_TARGET_STORAGE_OPERATOR_KEY'),authOptions);
  const buckets = await operator.storage.listBuckets();
  if (buckets.error || !buckets.data.some(item=>item.id===bucket && !item.public)) {
    throw new Error('O bucket de destino precisa existir e ser privado.');
  }
  const restored = await operator.storage.from(bucket).upload(key,await readFile(objectPath),{
    contentType:original.contentType,upsert:false,
  });
  if (restored.error) throw new Error('Não foi possível restaurar a chave no destino vazio. O ensaio não sobrescreve objetos.');
  await verifyReceipt(target,'EED_TARGET_',original.bytes);
  console.log('Comprovante restaurado, bytes verificados, acesso restrito e adulteração detectada. Pacote: '+root);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Falha no ensaio isolado.');
  process.exitCode = 1;
}
