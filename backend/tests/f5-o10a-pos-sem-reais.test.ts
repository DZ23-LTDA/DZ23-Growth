import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import * as pos from '../api/src/pos/index.js';
import { expectedByMethod } from '../api/src/pos/shifts/closing.js';

import type { ClosingFacts } from '../api/src/pos/shifts/shift.types.js';

/*
 * FIX-O10A (B-02 da revisão independente da F5-J3): a conta antiga do caixa esperado (`computeExpectedCashAmount`, em
 * `pos/pos.domain.ts`) somava dinheiro em REAIS (`Number`) e arredondava com `Number(total.toFixed(2))` — o risco 3 do
 * plano F5 (dinheiro em reais). Nada de produção a usava (só o teste `pos-core`); o fechamento real é o do turno, em
 * centavos inteiros (`pos/shifts/closing.ts`, `expectedByMethod`). A função sai do módulo do PDV (e o teste que só existia
 * para ela); o comportamento (troco inicial + dinheiro das vendas concluídas + suprimento − sangria) continua provado em
 * centavos pelo fechamento (pos-shift-closing.test.ts e abaixo). Dados SINTETICOS.
 */
const posDir = fileURLToPath(new URL('../api/src/pos/', import.meta.url));

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : path.endsWith('.ts') ? [path] : [];
  });
}

describe('FIX-O10A (B-02): o PDV não soma dinheiro em reais', () => {
  it('o módulo do PDV não exporta mais a conta antiga em reais (computeExpectedCashAmount)', () => {
    expect(pos).not.toHaveProperty('computeExpectedCashAmount');
    expect(existsSync(join(posDir, 'pos.domain.ts'))).toBe(false);
  });

  // JUNCAO-O11 (triagem O10, T10-6): qualquer variável (não só `total`) com Number(x.toFixed(2)), e Math.round(... * 100).
  it('nenhum arquivo do PDV arredonda reais com Number(<valor>.toFixed(2)) nem com Math.round(<valor> * 100)', () => {
    // JUNCAO-O12 (T-O11-14 b): Math.round com parênteses internos — `Math.round((a + b) * 100)` — também conta; varredura por linha.
    const reais = [/Number\(\s*[\w$.[\]]+\.toFixed\(\s*2\s*\)\s*\)/u, /Math\.round\(.*\*\s*100\s*\)/u];
    const offenders = filesUnder(posDir).filter((file) =>
      readFileSync(file, 'utf8').split(/\r?\n/u).some((line) => reais.some((pattern) => pattern.test(line))));
    expect(offenders).toEqual([]);
    // O padrão pega os jeitos conhecidos (prova de que a varredura não é vácua).
    expect(reais[0]!.test('const x = Number(subtotal.toFixed(2));')).toBe(true);
    expect(reais[1]!.test('const c = Math.round(valor * 100);')).toBe(true);
    expect(reais[1]!.test('const c = Math.round((a + b) * 100);')).toBe(true);
  });

  it('o caixa esperado do turno sai em centavos inteiros: troco + dinheiro das vendas concluídas + suprimento − sangria', () => {
    // Os mesmos números do teste antigo em reais (100 + 50 em dinheiro + 30 − 10 = 170; o pix e a venda cancelada não entram).
    const facts: ClosingFacts = {
      initialCents: 10_000, paymentsByMethod: { dinheiro: 5_000, pix: 2_500 }, changeCents: 0, suprimentoCents: 3_000, sangriaCents: 1_000,
      cashRefundCents: 0, refundsByMethod: {}, salesCount: 1, lastSale: null, movementsCount: 2,
    };
    const lines = expectedByMethod(facts);
    expect(lines).toEqual([{ method: 'dinheiro', expectedCents: 17_000 }, { method: 'pix', expectedCents: 2_500 }]);
    for (const line of lines) expect(Number.isSafeInteger(line.expectedCents)).toBe(true);
  });
});
