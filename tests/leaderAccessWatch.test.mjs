import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../src/leaderAccessWatch.ts',import.meta.url),'utf8');
const compiled = ts.transpileModule(source,{
  compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022},
}).outputText;
const {watchLeaderAccess} = await import('data:text/javascript;base64,'+Buffer.from(compiled).toString('base64'));

test('revogação confirmada fecha o painel sem alterar a sessão', async () => {
  const lost = [];
  const approved = {status:'approved',church_name:'Congregação fictícia'};
  const revoked = {...approved,status:'revoked'};
  let data = approved;
  const watcher = watchLeaderAccess(async () => ({status:200,error:null,data}), value=>lost.push(value));
  await watcher.check();
  assert.deepEqual(lost,[]);
  data = revoked;
  await watcher.check();
  assert.deepEqual(lost,[revoked]);
});

test('consulta única por vez e descarte após troca de sessão', async () => {
  const lost = [];
  let complete;
  let calls = 0;
  const watcher = watchLeaderAccess(() => {
    calls++;
    return new Promise(resolve=>{complete=resolve;});
  },value=>lost.push(value));
  const first = watcher.check();
  await watcher.check();
  assert.equal(calls,1);
  watcher.stop();
  complete({status:200,error:null,data:{status:'revoked'}});
  await first;
  assert.deepEqual(lost,[]);
});

test('distingue erro transitório de falta de autorização', async () => {
  const lost = [];
  let status = 503;
  const watcher = watchLeaderAccess(async () => ({status,error:new Error(),data:null}),value=>lost.push(value));
  await watcher.check();
  assert.deepEqual(lost,[]);
  status = 403;
  await watcher.check();
  assert.deepEqual(lost,[null]);
});
