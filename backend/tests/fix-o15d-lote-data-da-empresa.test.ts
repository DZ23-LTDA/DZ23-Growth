import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { batchWorld } from './helpers/payment-batches-fixtures.js';

/*
 * FIX-O15D: o CI #106 (03:19 UTC = 00:19 de 21/12 em Brasília) falhou na F3-H2 com 422 PAYMENT_BATCH_INPUT_INVALID ao
 * montar um lote com `scheduledFor: '2026-12-20'` fixo no teste. Causa: a data fixa VENCEU (a regra "hoje ou depois"
 * usa o hoje DA EMPRESA, e à 00h de 21/12 em Brasília o dia 20 virou passado). O produto está certo; o teste é que
 * envelheceu. Aqui fica provado, com o relógio fixo em horários noturnos (21h–3h de Brasília), que:
 *   1. das 21h às 23h59 de Brasília (UTC já é o dia seguinte) o lote para HOJE da empresa ainda passa;
 *   2. a partir da 00h de Brasília o dia anterior é recusado e o novo hoje passa (o instante exato do CI);
 *   3. o "hoje" é o do fuso da empresa (Manaus, uma hora atrás de Brasília, ainda está no dia 20 à 00h19 de Brasília);
 *   4. guarda: teste de integração (relógio real) não fixa a data do lote nem usa o dia UTC como "hoje".
 */
async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'sem-codigo');
  }
}

async function createAt(instant: string, scheduledFor: string, timeZone?: string): Promise<string> {
  const world = await batchWorld({ now: () => new Date(instant) });
  if (timeZone) world.setup.setBusinessTimeZone(world.scope, timeZone);
  const installmentId = await world.payable(10_000, '2026-12-28');
  return codeOf(world.service.create(world.context('montador'), {
    bankAccountId: world.account, scheduledFor, idempotencyKey: `fix-o15d-${scheduledFor}-${instant}`,
    items: [{ installmentId, method: 'pix_chave', target: 'fornecedor@exemplo.test' }],
  }));
}

describe('FIX-O15D: data do lote de pagamento no relógio da empresa, à noite', () => {
  it.each([
    ['21h00 de 20/12 em Brasília (00h00 UTC de 21/12)', '2026-12-20T21:00:00-03:00'],
    ['22h21 de 20/12 (instante do CI #105, que passou)', '2026-12-20T22:21:00-03:00'],
    ['23h59 de 20/12', '2026-12-20T23:59:59-03:00'],
  ])('%s: lote para hoje (20/12) passa, embora o dia UTC já seja 21/12', async (_label, instant) => {
    expect(new Date(instant).toISOString().slice(0, 10)).toBe('2026-12-21');
    expect(await createAt(instant, '2026-12-20')).toBe('ok');
    expect(await createAt(instant, '2026-12-19')).toBe('PAYMENT_BATCH_INPUT_INVALID');
  });

  it.each([
    ['00h00 de 21/12 em Brasília', '2026-12-21T00:00:00-03:00'],
    ['00h19 de 21/12 (instante do CI #106, que falhou)', '2026-12-21T00:19:00-03:00'],
    ['02h59 de 21/12', '2026-12-21T02:59:59-03:00'],
    ['03h00 de 21/12', '2026-12-21T03:00:00-03:00'],
  ])('%s: o dia 20 já é passado (422) e o novo hoje (21/12) passa', async (_label, instant) => {
    expect(await createAt(instant, '2026-12-20')).toBe('PAYMENT_BATCH_INPUT_INVALID');
    expect(await createAt(instant, '2026-12-21')).toBe('ok');
  });

  it('o hoje é o do fuso da empresa: em Manaus (UTC−4), à 00h19 de Brasília ainda é 20/12', async () => {
    const instant = '2026-12-21T00:19:00-03:00';
    expect(await createAt(instant, '2026-12-20', 'America/Manaus')).toBe('ok');
    expect(await createAt(instant, '2026-12-20', 'America/Sao_Paulo')).toBe('PAYMENT_BATCH_INPUT_INVALID');
  });
});

describe('FIX-O15D: guarda contra data que envelhece nos testes de integração (relógio real)', () => {
  const testsDir = dirname(fileURLToPath(import.meta.url));
  const integrationFiles = readdirSync(testsDir).filter((name) => name.endsWith('.integration.test.ts'));

  it('acha os testes de integração (a guarda não passa por vazio)', () => {
    expect(integrationFiles).toContain('finance-access-matrix.integration.test.ts');
  });

  it('nenhum lote montado pela API com data fixa (a data tem de sair do hoje da empresa)', () => {
    const offenders = integrationFiles.filter((name) => {
      const text = readFileSync(join(testsDir, name), 'utf8');
      return text.includes('/api/finance/payment-batches') && /scheduledFor:\s*'\d{4}-\d{2}-\d{2}'/u.test(text);
    });
    expect(offenders).toEqual([]);
  });

  it('nenhum "hoje" pelo dia UTC (new Date().toISOString().slice(0, 10)): das 21h às 24h de Brasília já é amanhã', () => {
    const pattern = /new Date\(\)\.toISOString\(\)\.(?:slice\(0,\s*10\)|split\('T'\)\[0\]|substring\(0,\s*10\))/u;
    const offenders = integrationFiles.filter((name) => pattern.test(readFileSync(join(testsDir, name), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
