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

  it('nenhum arquivo do PDV soma um total em reais e arredonda com Number(total.toFixed(2))', () => {
    const offenders = filesUnder(posDir).filter((file) => /Number\(\s*total\.toFixed\(\s*2\s*\)\s*\)/u.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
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
