import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createManifest, verifyManifest } from './backup-manifest.mjs';
import { commandFailure, readOnlyQuery, storageDownload } from './production-backup-cli.mjs';

process.umask(0o077);
const project='blajaohsgebshqccnrcd';
const buckets=['payment-receipts','financial-receipts'];
const dumpNames=['roles.sql','schema.sql','data.sql','migration-schema.sql','migration-history.sql','managed-policies.sql'];
const cliEnv={...process.env,SUPABASE_TELEMETRY_DISABLED:'1',SUPABASE_NO_UPDATE_NOTIFIER:'1'};
let phase='pré-requisitos';

function require(condition,message) {
  if (!condition) throw new Error(message);
}

function command(label,program,args,display=program) {
  try {
    return execFileSync(program,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],
      env:cliEnv,timeout:120000,maxBuffer:8*1024*1024}).trim();
  } catch (error) {
    throw commandFailure(label,display,error);
  }
}

const cli=(label,args,display)=>command(label,'supabase',args,display);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const target='--remote='+project;

function rows(output,label) {
  let response;
  try { response=JSON.parse(output); }
  catch { throw new Error(label+' — a CLI não retornou JSON válido'); }
  const records=Array.isArray(response) ? response : response?.rows ?? response?.data ?? response?.result ?? response?.projects ?? response?.keys;
  require(Array.isArray(records),label+' — formato inesperado na resposta da CLI');
  return records;
}

function select(label,input) {
  const {args,display}=readOnlyQuery(project,input);
  return rows(cli(label,args,display),label);
}

async function protectedRoot() {
  let result;
  try { result=command('FileVault','/usr/bin/fdesetup',['isactive']); }
  catch { throw new Error('Não foi possível verificar o FileVault neste executor.'); }
  require(result==='true','O modo automático precisa do FileVault ativo no Mac.');
  const home=await realpath(homedir());
  const homeDevice=(await stat(home)).dev;
  require(homeDevice===(await stat('/Users')).dev,'A pasta pessoal está em outro volume. Use um cofre verificado.');
  const directory=join(home,'.evento-em-dia-backups');
  await mkdir(directory,{mode:0o700,recursive:true});
  const info=await lstat(directory);
  require(info.isDirectory() && !info.isSymbolicLink() && (info.mode&0o077)===0 &&
    info.uid===process.getuid() && info.dev===homeDevice,'O diretório de backup precisa ser privado e local.');
  return directory;
}

async function fetchObject(object,destination) {
  const {args,display}=storageDownload(project,object,destination);
  cli('Leitura do comprovante privado',args,display);
  const info=await lstat(destination);
  require(info.isFile() && info.size===Number(object.byte_size),'Tamanho do comprovante diverge do catálogo.');
  return digest(await readFile(destination));
}

async function dumpHashes(staging) {
  return Object.fromEntries(await Promise.all(dumpNames.map(async name=>{
    const file=join(staging,name);
    const info=await lstat(file);
    require(info.isFile() && info.size>0,'Um arquivo SQL está ausente ou vazio.');
    return [name,digest(await readFile(file))];
  })));
}

async function findCheckpoint(root,baseline) {
  const entries=await readdir(root,{withFileTypes:true});
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^captura-[a-zA-Z0-9]+$/.test(entry.name)) continue;
    const work=join(root,entry.name);
    if ((await lstat(work)).mode&0o077) continue;
    if (await lstat(join(work,'manifest.json')).catch(()=>null)) continue;
    const checkpointPath=join(work,'checkpoint.json');
    if (!(await lstat(checkpointPath).catch(()=>null))?.isFile()) continue;
    const checkpoint=await readFile(checkpointPath,'utf8').then(JSON.parse).catch(()=>null);
    if (!isDeepStrictEqual(checkpoint?.baseline,baseline)) continue;
    const staging=join(work,'sql');
    if (!(await lstat(staging).catch(()=>null))?.isDirectory()) continue;
    if (!isDeepStrictEqual(checkpoint.dumpHashes,await dumpHashes(staging).catch(()=>null))) continue;
    return work;
  }
}

async function captureSql(staging,capturedPolicies) {
  const dump=(name,options=[])=>cli('Exportação '+name,['db','dump',target,...options,'-f',join(staging,name)]);
  dump('roles.sql',['--role-only']);
  dump('schema.sql');
  dump('data.sql',['--data-only','--use-copy','-x','storage.buckets_vectors','-x','storage.vector_indexes']);
  dump('migration-schema.sql',['--schema','supabase_migrations']);
  dump('migration-history.sql',['--data-only','--use-copy','--schema','supabase_migrations']);
  const dataSql=await readFile(join(staging,'data.sql'),'utf8');
  for (const relation of [/^COPY "?auth"?\."?users"?\s/m,/^COPY "?storage"?\."?objects"?\s/m,
    /^COPY "?public"?\."?registrations"?\s/m]) {
    require(relation.test(dataSql),'O dump de dados não contém uma das relações exigidas de Auth, Storage ou inscrições.');
  }
  await writeFile(join(staging,'managed-policies.sql'),capturedPolicies.map(policy=>policy.ddl).join('\n')+'\n',
    {mode:0o600,flag:'wx'});
  await Promise.all(dumpNames.map(name=>chmod(join(staging,name),0o600)));
  return dumpHashes(staging);
}

async function copyAndVerifyObject(object,objectRoot,staging) {
  const destination=join(objectRoot,object.bucket_id,object.name);
  await mkdir(dirname(destination),{recursive:true,mode:0o700});
  require(await realpath(dirname(destination))===dirname(destination),'Destino do comprovante precisa permanecer no cofre local.');
  const existing=await lstat(destination).catch(error=>{
    if (error.code!=='ENOENT') throw error;
  });
  require(!existing || existing.isFile(),'O destino do comprovante precisa ser um arquivo regular.');
  const scratch=await mkdtemp(join(staging,'objeto-'));
  try {
    const verification=await fetchObject(object,join(scratch,'verificacao'));
    if (existing) {
      require(existing.size===Number(object.byte_size) && digest(await readFile(destination))===verification,
        'Um comprovante já capturado diverge da nova leitura.');
      return {...object,sha256:verification};
    }
    const copy=join(scratch,'copia');
    const sha256=await fetchObject(object,copy);
    require(sha256===verification,'O conteúdo de um comprovante mudou entre as leituras.');
    await chmod(copy,0o600);
    await rename(copy,destination);
    return {...object,sha256};
  } finally {
    await rm(scratch,{recursive:true,force:true});
  }
}

try {
  const resume=process.argv[2]==='--resume';
  require(process.argv.length===(resume ? 3 : 2),'O único argumento aceito é --resume.');
  const root=await protectedRoot();
  const projects=rows(cli('Listagem de projetos',['projects','list','--output','json']),'Identidade do projeto');
  require(projects.some(item=>(item.id===project || item.ref===project) && item.name==='evento-em-dia-dev'),
    'O projeto de produção esperado não está acessível pela CLI.');
  const socket=command('Contexto Docker','docker',['context','inspect','--format','{{.Endpoints.docker.Host}}']);
  require(socket.startsWith('unix://') && (!process.env.DOCKER_HOST || process.env.DOCKER_HOST===socket),
    'Use um contexto Docker com socket local.');
  command('Docker local','docker',['info','--format','{{.ServerVersion}}']);
  const inventoryFile=fileURLToPath(new URL('./production-backup-inventory.sql',import.meta.url));
  const sourceInventory=()=>select('Inventário protegido do banco',{file:inventoryFile})[0]?.inventory;
  const vault=select('Verificação do Vault',{sql:'select count(*)::int as stored_secrets from vault.secrets'});
  require(vault[0]?.stored_secrets===0,'O Vault contém registros ou não pôde ser verificado. A restauração exige um plano para as chaves.');
  const policies=()=>select('Políticas de schemas gerenciados',{sql:`
    select format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s;',
      policyname,schemaname,tablename,permissive,cmd,
      (select string_agg(quote_ident(r::text),', ') from unnest(roles) as r),
      case when qual is not null then ' USING ('||qual||')' else '' end,
      case when with_check is not null then ' WITH CHECK ('||with_check||')' else '' end
    ) as ddl
    from pg_policies where schemaname in ('auth','storage') order by schemaname,tablename,policyname
  `});
  const listObjects=()=>select('Versões dos comprovantes',{sql:`
    select bucket_id,name,version,updated_at,metadata->>'eTag' as etag,
      metadata->>'size' as byte_size,metadata->>'mimetype' as media_type
    from storage.objects where bucket_id in ('payment-receipts','financial-receipts') order by bucket_id,name
  `});

  phase='inventário antes da captura';
  const before=sourceInventory();
  const objects=listObjects();
  const capturedPolicies=policies();
  require(before?.receipt_count===objects.length && before.private_bucket_count>=1 &&
    before.public_bucket_count===0 && before.objects_without_version_or_size===0 &&
    before.references_without_object===0,'O inventário inicial tem divergência ou referência incompleta.');
  for (const object of objects) {
    require(buckets.includes(object.bucket_id) && /^\d+$/.test(object.byte_size) &&
      object.name.split('/').every(part=>/^[\w.-]+$/.test(part) && part!=='.' && part!=='..'),
    'O inventário contém um caminho ou tamanho incompatível com a cópia automática.');
  }

  const baseline={version:1,project,database:before,objects,policies:capturedPolicies};
  const resumed=resume ? await findCheckpoint(root,baseline) : null;
  const work=resumed ?? await mkdtemp(join(root,'captura-'));
  const staging=join(work,'sql');
  const checkpointPath=join(work,'checkpoint.json');
  const lock=join(work,'.capture-lock');
  await mkdir(lock,{mode:0o700}).catch(error=>{
    if (error.code==='EEXIST') throw new Error('Esta captura já está reservada por outra execução.');
    throw error;
  });
  try {
    if (resumed) {
      require(!(await lstat(join(work,'manifest.json')).catch(()=>null)),'Esta captura já foi finalizada por outra execução.');
      console.log('Dump verificado e reaproveitado. Retomando a captura dos comprovantes.');
    } else {
      if (resume) console.log('Nenhum dump com inventário verificável da origem atual. Iniciando nova cópia protegida.');
      phase='captura do PostgreSQL';
      await mkdir(staging,{mode:0o700});
      const hashes=await captureSql(staging,capturedPolicies);
      await writeFile(checkpointPath,JSON.stringify({baseline,dumpHashes:hashes})+'\n',{mode:0o600,flag:'wx'});
    }

    phase='captura dos arquivos privados';
    const objectRoot=join(work,'objects');
    await mkdir(objectRoot,{mode:0o700,recursive:true});
    require(await realpath(objectRoot)===objectRoot,'Diretório de comprovantes precisa permanecer no cofre local.');
    const saved=[];
    for (const object of objects) saved.push(await copyAndVerifyObject(object,objectRoot,staging));

    phase='verificação da consistência da captura';
    require(isDeepStrictEqual(objects,listObjects()) && isDeepStrictEqual(capturedPolicies,policies()) &&
      isDeepStrictEqual(before,sourceInventory()),
    'O banco ou as versões do Storage mudaram durante a captura. O pacote provisório não foi finalizado.');
    await writeFile(join(staging,'inventory.json'),JSON.stringify({database:before,storage:saved},null,2),
      {mode:0o600});
    command('Empacotamento','tar',['-cf',join(work,'database.dump'),'-C',staging,'.']);
    await chmod(join(work,'database.dump'),0o600);
    let count;
    try {
      await createManifest(work);
      count=await verifyManifest(work);
    } catch {
      throw new Error('Falha ao criar ou conferir o manifesto protegido.');
    }
    await rm(staging,{recursive:true});
    await rm(checkpointPath);
    console.log('Captura protegida: '+work);
    console.log('Integridade conferida de '+count+' arquivos. Banco e versões do Storage estáveis durante a coleta.');
    console.log('A classificação como ponto de recuperação aguarda restauração e comparação isoladas.');
  } finally {
    await rmdir(lock);
  }
} catch (error) {
  const known=error.code ? 'erro local '+error.code : error.message;
  console.error('FALHOU em '+phase+' — '+known);
  process.exitCode=1;
}
