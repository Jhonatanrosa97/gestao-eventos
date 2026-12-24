import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('valida o par de produção e rejeita homologação, chave divergente e credenciais privadas', async t => {
  const root = await mkdtemp(join(tmpdir(), 'eed-bundle-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const route of ['index.html', 'app/index.html', 'eventos/alta-frequencia-2027/index.html']) {
    const path = join(root, route);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '<!doctype html>');
  }
  const script = fileURLToPath(new URL('../scripts/verify-release-bundle.mjs', import.meta.url));
  const fixture = 'https://blajaohsgebshqccnrcd.supabase.co sb_publishable_fixture';
  const verify = (expected = 'sb_publishable_fixture') => execFileSync(process.execPath, [script, root], {
    env: { ...process.env, EED_RELEASE_PUBLISHABLE: expected },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  const bundle = join(root, 'app.js');
  await writeFile(bundle, fixture);
  assert.match(verify(), /A chave pública coincide/);
  assert.throws(() => verify('sb_publishable_other_fixture'), /diverge da chave esperada/);

  await writeFile(bundle, fixture + ' dpvnuumqmxdefmoenofv.supabase.co');
  assert.throws(verify, /homologação/);
  const claims = Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url');
  const token = 'eyJhbGciOiJIUzI1NiJ9.' + claims + '.synthetic';
  await writeFile(bundle, fixture + ' ' + token);
  assert.throws(verify, error => /Credencial privada/.test(error.stderr) && !error.stderr.includes(token));
});
