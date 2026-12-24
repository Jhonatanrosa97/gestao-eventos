import { execFileSync } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, stat, statfs, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { verifyManifest } from './backup-manifest.mjs';

const sqlFiles = ['roles.sql', 'schema.sql', 'migration-schema.sql', 'data.sql',
  'migration-history.sql', 'managed-policies.sql'];
const buckets = ['payment-receipts', 'financial-receipts'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const identifier = String.raw`"[a-z_][a-z_0-9]*"`;
const copyStart = new RegExp(`^COPY (${identifier}\\.${identifier}) \\((${identifier}(?:, ${identifier})*)\\) FROM stdin;$`);

class RecoveryError extends Error {}
function check(condition, message) {
  if (!condition) throw new RecoveryError(message);
}

function failure(label, error) {
  const stderr = String(error.stderr ?? '') + '\n' + String(error.stdout ?? '');
  const state = stderr.match(/(?:ERROR|FATAL):\s+([A-Z0-9]{5}):/)?.[1];
  const line = stderr.match(/psql:<stdin>:(\d+):/)?.[1];
  const http = stderr.match(/^STORAGE_HTTP (\d{3})$/m)?.[1];
  const marker = String(error.stdout ?? '').match(/^RESTORE ([-a-z_.]+)$/gm)?.at(-1);
  const refused = stderr.match(/(?:ECONNREFUSED|connection refused)\s+127\.0\.0\.1:(\d{1,5})/i)?.[1];
  const reason = /address already in use|port is already allocated|bind:.*in use/i.test(stderr) ? 'porta local em uso'
    : /out of memory|OOMKilled|exit(?:ed)? (?:with code )?137/i.test(stderr) ? 'serviço encerrado por falta de memória ou com código 137'
    : /no space left on device|disk quota exceeded/i.test(stderr) ? 'armazenamento local sem espaço'
    : refused && /failed to connect to postgres/i.test(stderr) ? 'PostgreSQL inacessível no loopback (porta ' + refused + ')'
    : /failed to pull|pull access denied|failed to resolve (?:reference|source metadata)/i.test(stderr) ? 'falha ao obter a imagem Docker'
    : /permission denied|operation not permitted/i.test(stderr) || ['EPERM','EACCES'].includes(error.code) ? 'acesso local negado'
    : /cannot connect to the Docker daemon|failed to connect to the docker API/i.test(stderr) ? 'Docker local inacessível'
    : /container is not ready|never became ready/i.test(stderr) ? 'contêiner iniciou sem ficar pronto'
    : /unhealthy|health check/i.test(stderr) ? 'serviço local indisponível'
    : /^STORAGE_JWT_UNAVAILABLE$/m.test(stderr) ? 'assinatura JWT local indisponível'
    : error.code === 'ENOENT' ? 'executável ausente'
    : error.code === 'ETIMEDOUT' ? 'tempo limite atingido' : null;
  const details = [
    Number.isInteger(error.status) ? 'saída ' + error.status : null,
    state && 'SQLSTATE ' + state, line && 'linha ' + line, http && 'HTTP ' + http,
    marker?.slice(8), reason,
  ].filter(Boolean);
  const diagnostic = new RecoveryError(label + (details.length ? ' — ' + details.join(', ') : ' — execução interrompida'));
  if (Number.isInteger(error.status)) diagnostic.exitCode = error.status;
  return diagnostic;
}

async function localPorts() {
  for (let attempt = 0; attempt < 12; attempt++) {
    const first = randomInt(40000, 53000);
    const reserved = [];
    try {
      for (const port of [first, first+1, first+2]) {
        await new Promise((resolve, reject) => {
          const server = createServer();
          server.once('error', reject);
          server.listen(port, '127.0.0.1', () => {
            reserved.push(server);
            resolve();
          });
        });
      }
      return first;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw failure('Reserva de portas loopback', error);
    } finally {
      await Promise.all(reserved.map(server => new Promise(resolve => server.close(resolve))));
    }
  }
  throw new RecoveryError('Não foi possível reservar portas livres para a instância vazia');
}

function run(label, program, args, options = {}) {
  try {
    return execFileSync(program, args, {
      stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 120_000, ...options,
    });
  } catch (error) {
    throw failure(label, error);
  }
}

export function readCopyBlocks(sql, description) {
  const lines = sql.split('\n');
  const blocks = [];
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].startsWith('COPY ')) continue;
    const header = lines[index].match(copyStart);
    check(header, 'Formato COPY incompatível em ' + description);
    const end = lines.indexOf('\\.', index + 1);
    check(end !== -1 && !blocks.some(block => block.table === header[1]), 'Bloco COPY inválido em ' + description);
    blocks.push({ table: header[1], columns: header[2], rows: lines.slice(index + 1, end), start: index, end });
    index = end;
  }
  return blocks;
}

const rowHash = rows => digest([...rows].sort().join('\n'));
const storageTable = '"storage"."objects"';

export function prepareDump(sql, blocks, tables, omit = []) {
  const lines = sql.split('\n');
  for (const block of [...blocks].reverse()) {
    const exists = tables[block.table.replaceAll('"', '')];
    if (omit.includes(block.table) || (!exists && block.rows.length === 0)) {
      lines.splice(block.start, block.end - block.start + 1);
      continue;
    }
    check(exists, 'Tabela com dados ausente no destino — ' + block.table.replaceAll('"', ''));
    const columns = block.columns.replaceAll('"', '').split(', ');
    if (!columns.every(column => exists.includes(column))) {
      check(block.rows.length === 0, 'Colunas com dados ausentes no destino — ' + block.table.replaceAll('"', ''));
      lines.splice(block.start, block.end - block.start + 1);
    }
  }
  return lines.join('\n');
}

export async function inspectCapture(root) {
  const fileCount = await verifyManifest(root).catch(() => { throw new RecoveryError('Falha na verificação do manifesto SHA-256'); });
  const archive = join(root, 'database.dump');
  const entries = run('Índice do dump', '/usr/bin/tar', ['-tf', archive]).toString().trim().split('\n');
  const names = [...sqlFiles, 'inventory.json'];
  const exact = Object.fromEntries(names.map(name => {
    const matches = entries.filter(entry => entry === name || entry === './' + name);
    check(matches.length === 1, 'Entrada ausente ou duplicada no dump — ' + name);
    return [name, matches[0]];
  }));
  // Read only known members into memory. In particular, never unpack AppleDouble entries.
  const files = Object.fromEntries(names.map(name => [name, run('Leitura de ' + name,
    '/usr/bin/tar', ['-xOf', archive, exact[name]]).toString()]));
  const { database, storage } = JSON.parse(files['inventory.json']);
  check(Array.isArray(storage) && database?.database_rows && database.receipt_count === storage.length &&
    database.references_without_object === 0 && database.objects_without_payment === 0 &&
    database.public_bucket_count === 0 && database.private_bucket_count > 0 && fileCount === storage.length + 1,
  'Inventário da captura divergente');
  const data = readCopyBlocks(files['data.sql'], 'data.sql');
  const history = readCopyBlocks(files['migration-history.sql'], 'migration-history.sql');
  const archivedObjects = data.find(block => block.table === storageTable);
  check(archivedObjects?.rows.length === storage.length && history.length === 1, 'Dump e inventário têm estruturas diferentes');
  const objectColumns = archivedObjects.columns.replaceAll('"', '').split(', ');
  const metadata = archivedObjects.rows.map(row => Object.fromEntries(
    row.split('\t').map((value, index) => [objectColumns[index], value])));
  const seen = new Set();
  for (const object of storage) {
    const { bucket_id: bucket, name, byte_size: bytes, media_type: type, sha256 } = object;
    check(buckets.includes(bucket) && typeof name === 'string' && name.split('/').every(part =>
      /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..') &&
      /^\d+$/.test(bytes) && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(type) &&
      /^[a-f0-9]{64}$/.test(sha256), 'Metadados de um comprovante inválidos');
    const key = bucket + '/' + name;
    const original = metadata.find(item => item.bucket_id === bucket && item.name === name);
    check(!seen.has(key) && original?.version === object.version &&
      (original.owner_id === '\\N' || uuid.test(original.owner_id)),
    'Comprovante duplicado, ausente ou incompatível no catálogo de origem');
    seen.add(key);
    const blob = await readFile(join(root, 'objects', key));
    check(blob.length === Number(bytes) && digest(blob) === sha256, 'Comprovante diverge do inventário SHA-256');
    object.owner = original.owner_id === '\\N' ? null : original.owner_id;
  }
  const major = Number(files['data.sql'].match(/^-- Dumped from database version (\d+)/m)?.[1]);
  check(major === 17, 'Versão principal do PostgreSQL não reconhecida no dump');
  return { database, storage, files, data, history, fileCount, major };
}

function makeDocker(socket) {
  const env = { PATH: process.env.PATH, DOCKER_CONFIG: process.env.DOCKER_CONFIG };
  return (label, args, options) => run(label, 'docker', ['--host', socket, ...args], { env, ...options });
}

async function connectColima(home, socket, report) {
  const path = socket.slice('unix://'.length);
  const missing = await lstat(path).then(() => false, error => {
    if (error.code === 'ENOENT') return true;
    throw failure('Consulta do socket Colima', error);
  });
  const docker = makeDocker(socket);
  if (missing) {
    // Only start the existing default VM. Never override resources or recreate its disk.
    console.log('Iniciando o perfil local default do Colima.');
    run('Inicialização do perfil default do Colima', 'colima', ['start', '--profile', 'default'], {
      env: { PATH: process.env.PATH, HOME: home }, timeout: 240_000,
    });
  }
  const info = JSON.parse(docker('Diagnóstico do Docker Colima', ['info', '--format', '{{json .}}']));
  const filesystem = await statfs(home);
  report.resources = {
    docker: String(info.ServerVersion).match(/^[0-9]+\.[0-9]+\.[0-9]+/)?.[0],
    cpus: Number(info.NCPU), memoryMiB: Math.round(Number(info.MemTotal) / 1048576),
    macFreeMiB: Math.floor(filesystem.bavail * filesystem.bsize / 1048576),
  };
  return docker;
}

const json = output => JSON.parse(output.toString().trim());
const literal = value => "'" + String(value).replaceAll("'", "''") + "'";

export function privateContainerArguments(template, { name, network, id }) {
  check(/^sha256:[a-f0-9]{64}$/.test(template.Image), 'Imagem da instância vazia não identificada');
  check(['/supabase_db_', '/supabase_storage_'].some(prefix => template.Name === prefix + id),
    'Contêiner de origem não pertence à instância vazia');
  check(!template.HostConfig.Privileged && template.Mounts.every(mount =>
    mount.Type === 'volume' && mount.Name?.includes(id) && /^\/[A-Za-z0-9_./-]+$/.test(mount.Destination)),
  'A instância vazia contém um volume não dedicado');
  const { Env = [], Entrypoint = [], Cmd = [], User, WorkingDir } = template.Config;
  check(Env.every(line => /^[A-Za-z_][A-Za-z0-9_]*=[^\r\n]*$/.test(line)),
    'A imagem contém variáveis incompatíveis com a inicialização isolada');
  return {
    args: ['create', '--pull=never', '--name', name, '--network', network, '--network-alias', template.Name.slice(1),
      '--env-file', '/dev/stdin', ...(User ? ['--user', User] : []),
      ...(WorkingDir ? ['--workdir', WorkingDir] : []),
      ...template.Mounts.flatMap(mount => ['--mount',
        'type=volume,src=' + mount.Name + ',dst=' + mount.Destination + (mount.RW ? '' : ',readonly')]),
      ...(Entrypoint?.length ? ['--entrypoint', Entrypoint[0]] : []),
      template.Image, ...(Entrypoint?.slice(1) ?? []), ...(Cmd ?? [])],
    input: Env.join('\n') + '\n',
  };
}

export function diagnoseRestoreCommand(label, error) {
  return failure(label, error).message;
}

async function waitLocal(label, probe) {
  let error;
  for (let attempt = 0; attempt < 40; attempt++) {
    try { return probe(); }
    catch (failure) { error = failure; }
    await delay(1000);
  }
  throw new RecoveryError(label + ' — ' + (error instanceof RecoveryError ? error.message : 'serviço sem resposta'));
}

async function startClone(workdir, docker, socket, report) {
  const id = 'eed-recovery-' + randomUUID().replaceAll('-', '').slice(0, 20);
  const network = id + '-private';
  const bootstrap = id + '-bootstrap';
  const seedDb = 'supabase_db_' + id;
  const seedStorage = 'supabase_storage_' + id;
  const db = id + '-db';
  const storage = id + '-storage';
  const port = await localPorts();
  const env = {
    PATH: process.env.PATH, HOME: homedir(), DOCKER_HOST: socket,
    SUPABASE_HOME: join(workdir, 'cli'), SUPABASE_TELEMETRY_DISABLED: '1', SUPABASE_NO_UPDATE_NOTIFIER: '1',
  };
  const cli = (label, args, timeout) => run(label, 'supabase',
    [...args, '--workdir', workdir], { cwd: workdir, env, timeout });
  const stopped = () => cli('Remoção da instância descartável', ['stop', '--project-id', id, '--no-backup'], 120_000);
  await mkdir(join(workdir, 'cli'), { mode: 0o700 });
  await mkdir(join(workdir, 'supabase'), { mode: 0o700 });
  await writeFile(join(workdir, 'supabase', 'config.toml'), `project_id = "${id}"
[api]
enabled = true
port = ${port}
[db]
port = ${port + 1}
shadow_port = ${port + 2}
major_version = 17
[db.seed]
enabled = false
[db.migrations]
enabled = false
[db.pooler]
enabled = false
[auth]
enabled = true
site_url = "http://127.0.0.1"
enable_signup = false
[local_smtp]
enabled = false
[storage]
enabled = true
[analytics]
enabled = false
[realtime]
enabled = false
[studio]
enabled = false
[edge_runtime]
enabled = false
`, { mode: 0o600, flag: 'wx' });
  const networks = [];
  const containersCreated = [];
  let bootstrapStarted = false;
  const cleanup = () => {
    const errors = [];
    for (const name of containersCreated.reverse()) {
      try { docker('Remoção do contêiner do ensaio', ['rm', '--force', name]); }
      catch (error) { errors.push(error); }
    }
    if (bootstrapStarted) {
      try { stopped(); } catch (error) { errors.push(error); }
    }
    for (const name of networks.reverse()) {
      try { docker('Remoção da rede do ensaio', ['network', 'rm', name]); }
      catch (error) {
        // The CLI may already have removed its startup network on rollback.
        if (docker('Consulta das redes locais', ['network', 'ls', '--format', '{{.Name}}'])
          .toString().split('\n').includes(name)) errors.push(error);
      }
    }
    if (errors.length) throw errors[0];
  };
  try {
    // The CLI opens a TCP connection from macOS while it initializes the managed schemas.
    docker('Rede loopback para inicializar o banco vazio', ['network', 'create',
      '--opt', 'com.docker.network.bridge.host_binding_ipv4=127.0.0.1', bootstrap]);
    networks.push(bootstrap);
    const startArgs = ['start', '--network-id', bootstrap, '--exclude',
      'postgrest,realtime,imgproxy,mailpit,studio,postgres-meta,edge-runtime,logflare,vector,supavisor'];
    report.bootstrap = { command: ['supabase', ...startArgs, '--workdir', workdir], dbPort: port+1 };
    bootstrapStarted = true;
    try {
      cli('Inicialização da instância vazia', startArgs, 480_000);
      report.bootstrap.exitCode = 0;
    } catch (error) {
      report.bootstrap.exitCode = error.exitCode;
      throw error;
    }
    const [initialBridge] = json(docker('Identificação da rede de inicialização', ['network', 'inspect', bootstrap]));
    const bootstrapNames = Object.values(initialBridge.Containers ?? {}).map(entry => entry.Name);
    check(bootstrapNames.includes(seedDb) && bootstrapNames.includes(seedStorage) &&
      bootstrapNames.every(name => [seedDb, seedStorage, 'supabase_auth_' + id, 'supabase_kong_' + id].includes(name)),
    'A rede de inicialização contém serviços inesperados');
    const [dbTemplate, storageTemplate] = json(docker('Identificação das imagens e volumes da instância vazia',
      ['container', 'inspect', seedDb, seedStorage]));
    docker('Desligamento da instância vazia e suas portas', ['stop', ...bootstrapNames]);
    docker('Criação da rede interna final', ['network', 'create', '--internal',
      '--opt', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', network]);
    networks.push(network);
    for (const [name, template] of [[db, dbTemplate], [storage, storageTemplate]]) {
      const spec = privateContainerArguments(template, { name, network, id });
      docker('Criação de contêiner final sem portas publicadas', spec.args, { input: spec.input });
      containersCreated.push(name);
      if (name === db) {
        // The CLI copies this generated local key into the container layer, outside PGDATA.
        const localKey = docker('Leitura da chave do banco vazio', ['cp', '--archive',
          seedDb + ':/etc/postgresql-custom/pgsodium_root.key', '-']);
        docker('Transferência da chave local ao banco isolado', ['cp', '--archive',
          '-', db + ':/etc/postgresql-custom/'], { input: localKey });
      }
      docker('Início de serviço na rede interna', ['start', name]);
      if (name === db) {
        await waitLocal('PostgreSQL isolado indisponível', () => docker('pg_isready no contêiner',
          ['exec', db, 'pg_isready', '-U', 'postgres', '-d', 'postgres'], { timeout: 4000 }));
      } else {
        await waitLocal('Storage isolado indisponível', () => docker('HTTP /status no contêiner',
          ['exec', storage, 'node', '-e', 'fetch("http://127.0.0.1:"+(process.env.PORT||5000)+"/status",{signal:AbortSignal.timeout(2000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))'],
          { timeout: 4000 }));
      }
    }
    const [bridge] = json(docker('Identificação da rede interna', ['network', 'inspect', network]));
    const names = Object.values(bridge.Containers ?? {}).map(entry => entry.Name);
    check(bridge.Internal && bridge.Options?.['com.docker.network.bridge.gateway_mode_ipv4'] === 'isolated' &&
      names.length === 2 && names.includes(db) && names.includes(storage),
    'A instância não está isolada na rede criada para o ensaio');
    const containers = json(docker('Verificação de portas e volumes', ['container', 'inspect', ...names]));
    for (const container of containers) {
      check(Object.keys(container.NetworkSettings.Networks).join() === network &&
        Object.values(container.NetworkSettings.Ports ?? {}).flat().filter(Boolean).length === 0 &&
        Object.keys(container.HostConfig.PortBindings ?? {}).length === 0 &&
        !container.HostConfig.Privileged && container.Mounts.every(mount =>
          mount.Type === 'volume' && mount.Name?.includes(id)),
      'A instância apresenta porta pública, rede externa ou volume compartilhado');
    }
    const psql = (label, input) => docker(label, ['exec', '-i', '-e', 'PGTZ=UTC', db,
      'psql', '-XqAt', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
      '-v', 'VERBOSITY=verbose', '-f', '-'], { input }).toString();
    check(psql('Identidade e estado inicial do banco', `
      select current_setting('server_version_num')::int / 10000=17
        and to_regclass('public.registrations') is null
        and not exists(select 1 from auth.users)
        and not exists(select 1 from storage.objects);`).trim() === 't',
    'O banco descartável precisa estar vazio e usar PostgreSQL 17');
    return { psql, storage, cleanup };
  } catch (error) {
    try { cleanup(); } catch { console.error('Falha na limpeza da instância descartável ' + id); }
    throw error;
  }
}

function loadDatabase(psql, capture) {
  const catalog = () => JSON.parse(psql('Catálogo de colunas do destino', `
    select coalesce(json_object_agg(name, columns),'{}') from (
      select table_schema||'.'||table_name as name, array_agg(column_name) as columns
      from information_schema.columns group by 1) tables;`));
  // The destination schema must exist before checking whether managed table columns match.
  psql('Restauração de roles e esquema', [
    'BEGIN;', '\\echo RESTORE roles.sql', capture.files['roles.sql'],
    '\\echo RESTORE schema.sql', capture.files['schema.sql'],
    '\\echo RESTORE migration-schema.sql', 'DROP SCHEMA IF EXISTS supabase_migrations CASCADE;',
    capture.files['migration-schema.sql'], 'COMMIT;',
  ].join('\n'));
  const tables = catalog();
  psql('Restauração dos dados e das políticas', [
    'BEGIN;', 'SET LOCAL session_replication_role = replica;',
    '\\echo RESTORE data.sql', prepareDump(capture.files['data.sql'], capture.data, tables, [storageTable]),
    '\\echo RESTORE migration-history.sql', prepareDump(capture.files['migration-history.sql'], capture.history, tables),
    'SET LOCAL session_replication_role = origin;',
    '\\echo RESTORE managed-policies.sql', capture.files['managed-policies.sql'], 'COMMIT;',
  ].join('\n'));
  let tablesCompared = 0;
  let emptyTablesUnavailable = 0;
  for (const block of [...capture.data, ...capture.history]) {
    if (block.table === storageTable) continue;
    const name = block.table.replaceAll('"', '');
    if (!tables[name]) {
      check(block.rows.length === 0, 'Tabela ausente ao comparar cópia — ' + name);
      emptyTablesUnavailable++;
      continue;
    }
    if (!block.rows.length) {
      check(psql('Conferência de tabela vazia — ' + name, `select count(*) from ${block.table};`).trim() === '0',
        'O destino contém linhas a mais — ' + name);
    } else {
      const restored = psql('Conferência dos dados — ' + name,
        `COPY (SELECT ${block.columns} FROM ${block.table}) TO stdout;`).replace(/\n$/, '');
      check(rowHash(restored ? restored.split('\n') : []) === rowHash(block.rows),
        'Os dados restaurados divergem da captura — ' + name);
    }
    tablesCompared++;
  }
  return { tablesCompared, emptyTablesUnavailable };
}

// Executed inside the isolated Storage container. The key is neither exported nor passed in argv.
async function storageRequest() {
  const { createHash, createHmac } = require('node:crypto');
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = Buffer.concat(chunks);
  const newline = input.indexOf(10);
  if (newline < 0) throw new Error();
  const { method, role, sub, bucket, name, mime, expectedHash } = JSON.parse(input.subarray(0, newline));
  const secret = process.env.AUTH_JWT_SECRET || process.env.PGRST_JWT_SECRET;
  if (!secret) {
    console.error('STORAGE_JWT_UNAVAILABLE');
    process.exitCode = 1;
    return;
  }
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = { role, aud: role, exp: Math.floor(Date.now() / 1000) + 60 };
  if (sub !== '-') payload.sub = sub;
  const signed = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode(payload);
  const jwt = signed + '.' + createHmac('sha256', secret).update(signed).digest('base64url');
  const body = method === 'POST' ? input.subarray(newline + 1) : undefined;
  const path = [bucket, ...name.split('/')].map(encodeURIComponent).join('/');
  const port = Number(process.env.PORT) || 5000;
  const url = 'http://127.0.0.1:' + port + '/object/' + (role === 'anon' ? 'public/' : '') + path;
  const response = await fetch(url, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': mime, 'x-upsert': 'false' },
  });
  if (expectedHash === '-') {
    if ([403, 404].includes(response.status)) return;
    if (response.status === 400) {
      const payload = await response.json();
      if ([403, 404].includes(Number(payload.statusCode))) return;
    }
  } else if (response.ok && (method === 'POST' ||
    createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex') === expectedHash)) return;
  console.error('STORAGE_HTTP ' + response.status);
  process.exitCode = 1;
}

async function restoreStorage(root, clone, docker, objects) {
  const request = (label, method, role, sub, object, expectedHash, body = Buffer.alloc(0)) => {
    const args = { method, role, sub: sub ?? '-', bucket: object.bucket_id, name: object.name,
      mime: object.media_type, expectedHash };
    const input = Buffer.concat([Buffer.from(JSON.stringify(args) + '\n'), body]);
    docker(label, ['exec', '-i', clone.storage, 'node', '-e',
      `(${storageRequest.toString()})().catch(() => process.exit(1))`], { input });
  };
  for (const object of objects) {
    const blob = await readFile(join(root, 'objects', object.bucket_id, object.name));
    check(digest(blob) === object.sha256, 'O arquivo da captura mudou após a verificação');
    request('Upload pelo Storage local', 'POST', 'service_role', object.owner, object, object.sha256, blob);
    request('Download de conferência SHA-256', 'GET', 'service_role', null, object, object.sha256);
    request('Bloqueio de acesso público', 'GET', 'anon', null, object, '-');
  }
  return request;
}

const readSql = name => readFile(new URL(name, import.meta.url), 'utf8');

async function verifyDatabaseAndAccess(clone, capture, request) {
  const { psql } = clone;
  const current = JSON.parse(psql('Comparação do inventário da origem', await readSql('./production-backup-inventory.sql')));
  for (const key of ['database_rows', 'receipt_count', 'private_bucket_count', 'public_bucket_count',
    'references_without_object', 'objects_without_payment', 'objects_without_version_or_size']) {
    check(isDeepStrictEqual(current[key], capture.database[key]), 'Inventário restaurado diverge — ' + key);
  }
  const report = JSON.parse(psql('Integridade financeira e vínculos do retiro', await readSql('./production-restore-checks.sql')));
  check(report.congregations === 23 && report.invalid_roster === 0 && report.balance_mismatches === 0 &&
    report.invalid_payments === 0 && report.foreign_key_violations === 0 && report.rls_enabled,
  'Falha na conferência de saldos, chaves, vínculos ou políticas');
  const actorsSql = await readSql('./production-restore-access.sql');
  let crossCongregation = 0;
  let authorized = 0;
  let otherOrganization = 0;
  for (const object of capture.storage) {
    const { bucket_id: bucket, name, owner, byte_size: bytes, media_type: type } = object;
    const objectCondition = `bucket_id=${literal(bucket)} and name=${literal(name)}`;
    check(psql('Vínculo e metadados do comprovante', `select count(*) from storage.objects
      where ${objectCondition} and owner_id is not distinct from ${owner ? literal(owner) : 'null'}
        and metadata->>'size'=${literal(bytes)} and metadata->>'mimetype'=${literal(type)};`).trim() === '1',
    'O Storage restaurado diverge no proprietário, chave, tipo ou tamanho');
    check(bucket === 'payment-receipts', 'A política deste bucket exige uma verificação própria');
    const actors = json(psql('Seleção local de perfis para a verificação de acesso',
      actorsSql.replace('RECEIPT_PATH', () => literal(name))));
    check(actors.allowed?.length > 0 && actors.denied?.length > 0, 'O backup não oferece controles de acesso suficientes');
    for (const { id, category, allow } of [...actors.allowed, ...actors.denied]) {
      check(uuid.test(id), 'Identidade inválida no teste local de acesso');
      const access = psql('Leitura de lançamentos e comprovantes com RLS', `
        begin read only;
        set local role authenticated;
        select set_config('request.jwt.claim.sub',${literal(id)},true) \\gset
        select (exists(select 1 from public.payment_submissions where receipt_path=${literal(name)}))::int
          || ':' || (exists(select 1 from storage.objects where ${objectCondition}))::int;
        rollback;`).trim();
      check(access === (allow ? '1:1' : '0:0'), 'As permissões do banco divergem dos vínculos restaurados');
      request(allow ? 'Download privado autorizado' : 'Download negado por RLS', 'GET',
        'authenticated', id, object, allow ? object.sha256 : '-');
      if (allow) authorized++;
      if (category === 'other_church') crossCongregation++;
      if (category === 'other_org') otherOrganization++;
    }
  }
  check(crossCongregation > 0, 'Não foi encontrado um controle de líder de outra congregação');
  return { ...report, authorized, crossCongregation, otherOrganization };
}

async function main() {
  const [arg, mode, ...extra] = process.argv.slice(2);
  check(arg && !extra.length && (!mode || mode === '--verify-only'),
    'Uso: node scripts/restore-production-backup.mjs /caminho/da/captura [--verify-only]');
  process.umask(0o077);
  const home = await realpath(homedir());
  const vault = join(home, '.evento-em-dia-backups');
  const root = resolve(arg);
  check(dirname(root) === vault && /^captura-[A-Za-z0-9]+$/.test(basename(root)),
    'Selecione uma captura diretamente no cofre local');
  for (const directory of [vault, root]) {
    const info = await lstat(directory);
    check(info.isDirectory() && !(info.mode & 0o077) && info.uid === process.getuid() &&
      await realpath(directory) === directory, 'Cofre e captura devem permanecer em diretórios locais privados');
  }
  const capture = await inspectCapture(root);
  console.log('PASSOU SHA-256 de ' + capture.fileCount + ' arquivos e catálogo de ' + capture.storage.length + ' comprovantes.');
  if (mode === '--verify-only') return;
  const socket = run('Contexto Docker local', 'docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
    .toString().trim();
  check(process.platform === 'darwin' && socket === 'unix://' + join(home, '.colima/default/docker.sock') &&
    (!process.env.DOCKER_HOST || process.env.DOCKER_HOST === socket), 'Use o contexto local Colima default');
  check(run('Verificação do FileVault', '/usr/bin/fdesetup', ['isactive']).toString().trim() === 'true' &&
    (await stat(vault)).dev === (await stat('/Users')).dev &&
    (await stat(dirname(socket.slice('unix://'.length)))).dev === (await stat(vault)).dev,
  'O cofre e o Colima devem estar no volume local protegido por FileVault');
  const workdir = await mkdtemp(join(vault, 'restauracao-'));
  const report = { version: 1, startedAt: new Date().toISOString(), files: capture.fileCount, checks: [] };
  let clone;
  try {
    const docker = await connectColima(home, socket, report);
    clone = await startClone(workdir, docker, socket, report);
    report.checks.push({ name: 'isolamento', passed: true });
    const database = loadDatabase(clone.psql, capture);
    report.checks.push({ name: 'PostgreSQL', passed: true, ...database });
    console.log('PASSOU PostgreSQL e histórico de migrations restaurados no destino local.');
    const request = await restoreStorage(root, clone, docker, capture.storage);
    report.checks.push({ name: 'Storage e SHA-256', passed: true, receipts: capture.storage.length });
    const verified = await verifyDatabaseAndAccess(clone, capture, request);
    report.checks.push({ name: 'saldos, congregações e permissões', passed: true, ...verified });
    console.log('PASSOU Storage privado, saldos, 23 congregações e isolamento dos comprovantes.');
  } catch (error) {
    report.failure = error instanceof RecoveryError ? error.message : 'Erro local inesperado';
    throw error;
  } finally {
    try {
      if (clone) clone.cleanup();
    } catch (error) {
      report.cleanup = 'Falha na remoção da instância descartável ' + basename(workdir);
      throw error;
    } finally {
      report.completedAt = new Date().toISOString();
      const reportPath = join(workdir, 'relatorio.json');
      await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      console.log('Relatório sanitizado: ' + reportPath);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error('FALHOU — ' + (error instanceof RecoveryError ? error.message : 'Não foi possível ler ou processar a captura local'));
    process.exitCode = 1;
  });
}
