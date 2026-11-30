// F0-D9 (A26) / F0-D9b: a suíte do front não pode imprimir aviso. Um aviso de `act(...)` é uma
// atualização de estado que o teste não esperou (o teste pode passar olhando a tela errada) e o
// aviso experimental de `localStorage` do Node esconde o resto da saída.
//
// Decisão (D9b): a suíte INTEIRA não roda aqui dentro do node --test (são ~2 min e ela já roda no
// gate). Quem garante a suíte inteira é o executor scripts/vitest-sem-avisos.mjs, que `npm test` e
// `npm run test:coverage` (este dentro de `frontend:validate`) usam: o vitest roda uma vez e o
// executor falha com qualquer aviso. Este arquivo prova (1) que o detector pega cada tipo de aviso,
// (2) que os scripts do gate passam pelo executor e (3) que o executor de verdade falha com um
// arquivo de teste que avisa e passa com arquivos limpos.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { encontrarAvisos } from './lib/vitest-avisos.mjs';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXECUTOR = path.join(RAIZ, 'scripts', 'vitest-sem-avisos.mjs');

const rodarExecutor = (arquivos) => spawnSync(process.execPath, [EXECUTOR, 'run', ...arquivos], {
  cwd: RAIZ,
  encoding: 'utf8',
  env: { ...process.env, CI: '1' },
  timeout: 230_000,
});

test('detector: pega act, Warning do React, aviso do Node, localStorage e stderr de teste', () => {
  const amostras = {
    act: 'An update to LoginPage inside a test was not wrapped in act(...).',
    'react-warning': 'Warning: Each child in a list should have a unique "key" prop.',
    'node-warning': '(node:4242) ExperimentalWarning: localStorage is not available',
    localstorage: '`--localstorage-file` was provided without a valid path',
    'stderr-de-teste': 'stderr | src/pages/X.test.tsx > X > renderiza',
  };
  for (const [id, linha] of Object.entries(amostras)) {
    const achados = encontrarAvisos(`antes\n${linha}\ndepois`);
    assert.ok(achados.some((a) => a.id === id),`não pegou ${id}: ${linha}`);
  }
  assert.deepEqual(encontrarAvisos('\u001b[33mstderr | src/a.test.tsx > a\u001b[39m').map((a) => a.id), ['stderr-de-teste']);
  assert.deepEqual(encontrarAvisos(' ✓ src/a.test.tsx (3 tests) 20ms\n Test Files  1 passed (1)\n      Tests  3 passed (3)'), []);
});

test('gate: npm test e test:coverage (dentro de frontend:validate) passam pelo executor sem avisos', () => {
  const { scripts } = JSON.parse(readFileSync(path.join(RAIZ, 'package.json'), 'utf8'));
  assert.equal(scripts.test, 'node scripts/vitest-sem-avisos.mjs run');
  assert.equal(scripts['test:coverage'], 'node scripts/vitest-sem-avisos.mjs run --coverage');
  assert.match(scripts['frontend:validate'], /npm run test:coverage/u);
});

test('executor: falha com um arquivo de teste que avisa e passa com os arquivos que já tiveram aviso', { timeout: 480_000 }, () => {
  const mutacao = path.join(RAIZ, 'src', `zz-aviso-proposital-${process.pid}.test.ts`);
  writeFileSync(mutacao, [
    "import { it, expect } from 'vitest';",
    "it('avisa de propósito', () => {",
    "  console.error('Warning: An update to X inside a test was not wrapped in act(...).');",
    '  expect(1).toBe(1);',
    '});',
    '',
  ].join('\n'));
  let comAviso;
  try {
    comAviso = rodarExecutor([path.relative(RAIZ, mutacao).replaceAll('\\', '/')]);
  } finally {
    unlinkSync(mutacao);
  }
  const saidaAviso = `${comAviso.stdout}\n${comAviso.stderr}`;
  assert.notEqual(comAviso.status, 0, `o executor aceitou um teste com aviso:\n${saidaAviso.slice(-2000)}`);
  assert.match(saidaAviso, /\[vitest-sem-avisos\] FALHA: \d+ aviso/u);
  assert.match(saidaAviso, /Tests\s+1 passed/u, 'o teste mutante passa no vitest; quem reprova é o executor');

  const limpo = rodarExecutor([
    'src/pages/LandingPage.test.tsx',
    'src/pages/auth/LoginPage.component.test.tsx',
    'src/hooks/useMe.test.tsx',
  ]);
  const saidaLimpa = `${limpo.stdout}\n${limpo.stderr}`;
  assert.equal(limpo.status, 0, `executor falhou nos arquivos limpos:\n${saidaLimpa.slice(-3000)}`);
  assert.match(saidaLimpa, /\[vitest-sem-avisos\] OK: 0 avisos/u);
  assert.match(saidaLimpa, /Tests\s+\d+ passed/u);
});

// F0-D9b (auditoria Qwen): um --reporter vindo de fora não pode desligar o gate (o console some).
test('recusa --reporter passado por quem chama', () => {
  const r = spawnSync(process.execPath, ['scripts/vitest-sem-avisos.mjs', 'run', '--reporter=dot'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /reporter/iu);
});
