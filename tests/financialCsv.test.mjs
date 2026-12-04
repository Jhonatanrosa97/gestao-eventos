import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/financialCsv.ts', import.meta.url), 'utf8');
const {outputText} = ts.transpileModule(source, {compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}});
const {makeCsv} = await import('data:text/javascript,' + encodeURIComponent(outputText));

test('CSV usa UTF-8, preserva campos e neutraliza fórmulas em texto', () => {
  assert.equal(makeCsv([
    ['Participante', 'Valor (R$)'],
    ['Ana; “grupo”', '184,75'],
    ['  =1+2', 0],
    ['@fórmula', 'Igreja "A"\nRetiro'],
  ]), '\uFEFF"Participante";"Valor (R$)"\r\n"Ana; “grupo”";"184,75"\r\n"\'  =1+2";"0"\r\n"\'@fórmula";"Igreja ""A""\nRetiro"\r\n');
});
