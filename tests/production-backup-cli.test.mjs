import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { commandFailure, readOnlyQuery, storageDownload } from '../scripts/production-backup-cli.mjs';

const project='blajaohsgebshqccnrcd';
const label='Inventário protegido do banco';

test('o inventário comentado vai por arquivo com o projeto explícito e a leitura protegida', async()=>{
  const file=fileURLToPath(new URL('../scripts/production-backup-inventory.sql',import.meta.url));
  const sql=await readFile(file,'utf8');
  assert.match(sql,/^--/);
  const query=readOnlyQuery(project,{file});
  assert.deepEqual(query.args,['db','query','--remote='+project,'--read-only','--output-format','json','--file',file]);
  assert.ok(!query.display.includes(sql));
  assert.deepEqual(readOnlyQuery(project,{sql}).args.slice(-2),['--',sql]);
});

test('o erro estruturado prevalece sobre a menção a access token na ajuda da CLI', ()=>{
  const {display}=readOnlyQuery(project,{file:'scripts/production-backup-inventory.sql'});
  const error=commandFailure(label,display,{
    status:1,
    stdout:JSON.stringify({_tag:'Error',error:{
      code:'UnrecognizedOption',message:'Unrecognized flag: -- comentário\nselect segredo_ficticio in command supabase db query',
    }}),
    stderr:JSON.stringify({_tag:'Help',doc:{title:'Scoped access token'}}),
  });
  assert.match(error.message,/saída 1 · UnrecognizedOption/);
  assert.match(error.message,/Unrecognized flag: \[argumento omitido\] in command supabase db query/);
  assert.doesNotMatch(error.message,/segredo_ficticio|Scoped access token|Access token not provided/);
});

test('o diagnóstico mantém o código de acesso negado e oculta valores da resposta', ()=>{
  const {display}=readOnlyQuery(project,{sql:"select 'segredo_ficticio'"});
  const error=commandFailure(label,display,{
    status:1,
    stdout:JSON.stringify({_tag:'Error',error:{code:'DatabaseQueryError',message:'HTTP 403: segredo_ficticio'}}),
    stderr:'Scoped access token',
  });
  assert.match(error.message,/saída 1 · DatabaseQueryError · HTTP 403/);
  assert.match(error.message,/Permissão negada/);
  assert.doesNotMatch(error.message,/segredo_ficticio/);
});

test('Storage CLI 3.6 recebe a flag experimental e copia do projeto explícito para o disco', ()=>{
  const {args,display}=storageDownload(project,{bucket_id:'payment-receipts',name:'privado/demo.png'},'/cofre/demo.png');
  assert.deepEqual(args,['storage','cp','--experimental','--remote='+project,'--output-format','json',
    'ss:///payment-receipts/privado/demo.png','/cofre/demo.png']);
  assert.doesNotMatch(display,/privado\/demo|\/cofre|demo\.png/);
});

test('o diagnóstico de Storage distingue a flag exigida da falta de acesso', ()=>{
  const {display}=storageDownload(project,{bucket_id:'payment-receipts',name:'privado/demo.png'},'/cofre/demo.png');
  const missingFlag=commandFailure('Comprovante',display,{status:1,stderr:'',
    stdout:JSON.stringify({_tag:'Error',error:{code:'ExperimentalRequiredError',
      message:'must set the --experimental flag to run this command'}}),
  });
  assert.match(missingFlag.message,/saída 1 · ExperimentalRequiredError/);
  assert.match(missingFlag.message,/must set the --experimental flag/);
  const forbidden=commandFailure('Comprovante',display,{status:1,stderr:'',
    stdout:JSON.stringify({_tag:'Error',error:{code:'StorageApiError',statusCode:403,
      message:'ss:///payment-receipts/privado/demo.png com token_ficticio'}}),
  });
  assert.match(forbidden.message,/StorageApiError · HTTP 403.*Permissão negada/);
  assert.doesNotMatch(forbidden.message,/demo\.png|\/cofre|token_ficticio/);
});
