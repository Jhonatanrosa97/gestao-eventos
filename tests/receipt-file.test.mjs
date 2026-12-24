import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/receiptFile.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { validateReceipt } = await import('data:text/javascript;base64,' + Buffer.from(compiled).toString('base64'));

test('valida comprovantes pelo tipo, assinatura, tamanho e extensão ao abrir', async () => {
  const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const image = new Blob([png], { type: 'image/png' });
  assert.deepEqual(await validateReceipt(image, 'ficticio.png'), { extension: 'png', contentType: 'image/png' });
  assert.equal((await validateReceipt(new Blob(['%PDF-1.7'], { type: 'application/pdf' }))).extension, 'pdf');
  assert.equal((await validateReceipt(new Blob([Uint8Array.of(255,216,255)], { type: 'image/jpeg' }))).extension, 'jpg');
  await assert.rejects(validateReceipt(image, 'ficticio.pdf'));
  await assert.rejects(validateReceipt(new Blob(['<html>arquivo inválido</html>'], { type: 'image/png' })));
  await assert.rejects(validateReceipt(new Blob([png], { type: 'text/html' })));
  await assert.rejects(validateReceipt(new Blob([png, new Uint8Array(5 * 1024 * 1024)], { type: 'image/png' })));
});
