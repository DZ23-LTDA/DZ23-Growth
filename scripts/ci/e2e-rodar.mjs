#!/usr/bin/env node
/**
 * Roda uma parte do job `e2e` e reprova a parte que executou menos testes do que o mínimo dela, mesmo que o comando saia
 * verde. E2E_COMANDO é o comando; E2E_MINIMO conta os testes que passaram, mais os pulados e instáveis (0 = parte sem
 * executor de testes do Playwright).
 */
import { spawn } from 'node:child_process';

const comando = process.env.E2E_COMANDO;
const minimo = Number(process.env.E2E_MINIMO);
if (!comando || !process.env.E2E_MINIMO || !Number.isInteger(minimo) || minimo < 0) {
  console.error('uso: E2E_COMANDO=... E2E_MINIMO=<inteiro> node scripts/ci/e2e-rodar.mjs');
  process.exit(2);
}

let saida = '';
const filho = spawn(comando, { shell: true, stdio: ['ignore', 'pipe', 'inherit'] });
filho.stdout.on('data', (pedaco) => {
  process.stdout.write(pedaco);
  saida += pedaco;
});
// `exitCode` em vez de `exit`: o fim da saída ainda pode estar a caminho quando o comando fecha.
filho.on('close', (codigo) => {
  if (codigo !== 0) {
    process.exitCode = codigo ?? 1;
    return;
  }
  if (minimo === 0) return;
  const total = { passed: 0, skipped: 0, flaky: 0 };
  for (const [, quantos, tipo] of saida.replace(/\u001b\[[0-9;]*m/gu, '').matchAll(/^\s*(\d+) (passed|skipped|flaky)\b/gmu)) total[tipo] += Number(quantos);
  const contados = total.passed + total.skipped + total.flaky;
  if (total.passed === 0 || contados < minimo) {
    console.error(`parte reprovada: ${total.passed} passaram e ${contados} foram contados; o mínimo é ${minimo}`);
    process.exitCode = 1;
  }
});
