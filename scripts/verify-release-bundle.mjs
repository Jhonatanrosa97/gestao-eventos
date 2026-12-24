import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const production = 'blajaohsgebshqccnrcd';
const homologation = 'dpvnuumqmxdefmoenofv';
const required = ['index.html','app/index.html','eventos/alta-frequencia-2027/index.html'];
const unsafeFilename = /^(?:\.env(?:\.|$)|\.git(?:\.|$)|test-results$)|\.(?:map|sql|dump|pem|key|p12|zip|tar|log|gz)$/i;
const assetLimit = 25 * 1024 * 1024;
const publicKeys = new Set();
let productionConfig = false;
let files = 0;

function hasPrivateToken(content) {
  if (/\b(?:sb_secret_|sbp_|github_pat_|gh[opurs]_|sk_live_)[\w-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----|postgres(?:ql)?:\/\/[^\s"'@]+:[^\s"'@]+@/i.test(content)) {
    return true;
  }
  for (const token of content.matchAll(/\beyJ[\w-]+\.(eyJ[\w-]+)\.[\w-]+/g)) {
    try {
      const claims = JSON.parse(Buffer.from(token[1], 'base64url').toString('utf8'));
      if (['service_role', 'supabase_admin'].includes(claims?.role)) return true;
    } catch {
      // A JWT-shaped substring may occur in vendored code without being a token.
    }
  }
  return false;
}

async function inspect(root, relative='') {
  for (const name of await readdir(join(root,relative))) {
    const path = join(relative,name);
    const entry = await lstat(join(root,path));
    if (unsafeFilename.test(name) || entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
      throw new Error('Item indevido no pacote: '+path);
    }
    if (entry.isDirectory()) {
      await inspect(root,path);
    } else {
      files++;
      if (entry.size > assetLimit) throw new Error('Ativo maior que 25 MiB no pacote: '+path);
      if (!/\.(?:html|m?js|json|css|txt|webmanifest|svg|xml)$/i.test(name) && !/^_(?:headers|redirects)$/.test(name)) continue;
      const content = await readFile(join(root,path),'utf8');
      if (hasPrivateToken(content)) throw new Error('Credencial privada detectada no pacote: '+path);
      if (content.includes(homologation)) throw new Error('Referência de homologação no pacote: '+path);
      const projects = [...content.matchAll(/\b([a-z0-9]{20})\.supabase\.co\b/gi)].map(match=>match[1].toLowerCase());
      if (projects.some(project=>project!==production)) throw new Error('Projeto Supabase indevido em '+path);
      const keys = [...content.matchAll(/\bsb_publishable_[\w-]+/g)].map(match=>match[0]);
      for (const key of keys) publicKeys.add(key);
      if (/\.m?js$/i.test(name) && content.includes('https://'+production+'.supabase.co') && keys.length) {
        productionConfig = true;
      }
    }
  }
}

try {
  if (process.argv.length!==3) throw new Error('Uso: node scripts/verify-release-bundle.mjs <diretório do build>');
  const root = resolve(process.argv[2]);
  for (const route of required) {
    if (!(await lstat(join(root,route))).isFile()) throw new Error('Entrada HTML inválida: '+route);
  }
  await inspect(root);
  if (files > 20000) throw new Error('Pacote excede o limite de 20 mil arquivos no Pages Free.');
  if (!productionConfig || publicKeys.size!==1) throw new Error('O bundle precisa conter a URL HTTPS de produção e uma única chave pública.');
  const expectedKey = process.env.EED_RELEASE_PUBLISHABLE;
  if (expectedKey && !publicKeys.has(expectedKey)) throw new Error('A chave pública do bundle diverge da chave esperada.');
  console.log('Entradas HTML e configuração de produção verificadas em '+files+' arquivos.'+
    (expectedKey ? ' A chave pública coincide com a esperada.' : ' Confira a correspondência da chave no painel.'));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Falha na inspeção do pacote.');
  process.exitCode = 1;
}
