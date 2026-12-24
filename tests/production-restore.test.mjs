import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnoseRestoreCommand, prepareDump, privateContainerArguments, readCopyBlocks } from '../scripts/restore-production-backup.mjs';

test('restauração preserva os dados da captura e recria os objetos do Storage pela API', () => {
  const data = [
    'COPY "auth"."users" ("id", "email") FROM stdin;', '1\tfixture@example.invalid', '\\.',
    'COPY "storage"."objects" ("name") FROM stdin;', 'ficticio.png', '\\.',
    'COPY "auth"."future_table" ("id") FROM stdin;', '\\.',
    'COPY "auth"."future_columns" ("id", "new_column") FROM stdin;', '\\.',
    "SELECT pg_catalog.setval('auth.users_id_seq', 1, true);", '',
  ].join('\n');
  const tables = { 'auth.users': ['id', 'email'], 'auth.future_columns': ['id'], 'storage.objects': ['name'] };
  const blocks = readCopyBlocks(data, 'fixture');
  const compatible = prepareDump(data, blocks, tables, ['"storage"."objects"']);
  assert.deepEqual(readCopyBlocks(compatible, 'fixture').map(block=>block.table), ['"auth"."users"']);
  assert.match(compatible, /setval/);
  assert.throws(() => prepareDump(data, blocks, {}, ['"storage"."objects"']), /Tabela com dados ausente/);
  assert.throws(() => prepareDump(data, blocks, { ...tables, 'auth.users': ['id'] }), /Colunas com dados ausentes/);
});

test('restauração recusa COPY truncado ou registro duplicado', () => {
  const header = 'COPY "public"."registrations" ("id") FROM stdin;';
  assert.throws(() => readCopyBlocks(header + '\n1', 'fixture'), /Bloco COPY inválido/);
  assert.throws(() => readCopyBlocks(Array(2).fill(header + '\n1\n\\.').join('\n'), 'fixture'), /Bloco COPY inválido/);
});

test('diagnóstico da CLI identifica conexão local, conflito, memória e disco sem copiar logs', () => {
  const report = message => diagnoseRestoreCommand('Supabase start', {
    status: 1, stderr: message + '\nPRIVATE_DETAIL=fixture@example.invalid',
  });
  const refused = report('container is not ready: failed to connect to postgres: dial error (connect ECONNREFUSED 127.0.0.1:52514)');
  assert.equal(refused, 'Supabase start — saída 1, PostgreSQL inacessível no loopback (porta 52514)');
  assert.match(report('failed to bind host port: address already in use'), /porta local em uso/);
  assert.match(report('worker exited with code 137'), /memória/);
  assert.match(report('no space left on device'), /sem espaço/);
  assert.doesNotMatch(refused, /PRIVATE_DETAIL|fixture@example.invalid/);
});

test('destino do restore reutiliza o volume vazio e omite portas e rede do bootstrap', () => {
  const id = 'eed-recovery-fixture';
  const template = {
    Name: '/supabase_db_' + id,
    Image: 'sha256:' + 'a'.repeat(64),
    Config: { Env: ['POSTGRES_PASSWORD=local-only'], Entrypoint: ['entrypoint'], Cmd: ['postgres'] },
    HostConfig: { PortBindings: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '52514' }] } },
    Mounts: [{ Type: 'volume', Name: 'supabase_db_' + id, Destination: '/var/lib/postgresql/data', RW: true }],
  };
  const options = { name: id + '-db', network: id + '-private', id };
  const result = privateContainerArguments(template, options);
  assert.ok(result.args.includes(options.network));
  assert.ok(result.args.includes(template.Name.slice(1)));
  assert.ok(result.args.includes('type=volume,src=supabase_db_' + id + ',dst=/var/lib/postgresql/data'));
  assert.doesNotMatch(result.args.join(' '), /52514|--publish|--privileged|local-only/);
  assert.equal(result.input, 'POSTGRES_PASSWORD=local-only\n');
  assert.throws(() => privateContainerArguments({
    ...template, Mounts: [{ Type: 'bind', Source: '/tmp/fixture' }],
  }, options), /volume não dedicado/);
});
