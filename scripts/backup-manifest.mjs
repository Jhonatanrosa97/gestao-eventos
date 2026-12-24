import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function fingerprint(root, path) {
  const file = join(root, path);
  const info = await lstat(file);
  if (!info.isFile()) throw new Error('O pacote contém um item que não é arquivo: '+path);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return {path,bytes:info.size,sha256:hash.digest('hex')};
}

async function listObjects(root, relative = 'objects') {
  if (!(await lstat(join(root, relative))).isDirectory()) throw new Error('Pasta de objetos inválida: '+relative);
  const entries = await readdir(join(root,relative),{withFileTypes:true});
  const files = [];
  for (const entry of entries) {
    const path = relative+'/'+entry.name;
    if (entry.isDirectory()) files.push(...await listObjects(root,path));
    else if (entry.isFile()) files.push(path);
    else throw new Error('Objeto inválido: '+path);
  }
  return files.sort();
}

async function inventory(root) {
  const paths = ['database.dump',...await listObjects(root)];
  return Promise.all(paths.map(path=>fingerprint(root,path)));
}

export async function createManifest(root) {
  const files = await inventory(root);
  const manifest = {version:1,algorithm:'sha256',files};
  await writeFile(join(root,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
  return files.length;
}

export async function verifyManifest(root) {
  const manifest = JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));
  const actual = await inventory(root);
  if (manifest.version!==1 || manifest.algorithm!=='sha256' || !Array.isArray(manifest.files) || manifest.files.length!==actual.length ||
      actual.some(({path,bytes,sha256},index)=>{
        const saved = manifest.files[index];
        return path!==saved?.path || bytes!==saved?.bytes || sha256!==saved?.sha256;
      })) throw new Error('O conteúdo do pacote diverge do manifesto.');
  return actual.length;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const [action,root] = process.argv.slice(2);
  if (!root || !['create','verify'].includes(action)) {
    process.stderr.write('Uso: node scripts/backup-manifest.mjs create|verify /caminho/do/pacote\n');
    process.exitCode=2;
  } else {
    try {
      const count = await (action==='create'?createManifest:verifyManifest)(root);
      process.stdout.write(count+' arquivos verificados pelo manifesto SHA-256.\n');
    } catch (error) {
      process.stderr.write(String(error.message)+'\n');
      process.exitCode=1;
    }
  }
}
