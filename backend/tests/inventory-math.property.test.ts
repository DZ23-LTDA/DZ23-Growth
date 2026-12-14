import { describe, expect, it } from 'vitest';

import {
  applyEntry,
  applyOutflow,
  applyValuedOutflow,
  EMPTY_STOCK_POSITION,
  proportionalValue,
  type StockPosition,
} from '../shared/src/inventory-math.js';
import { MAX_QTY_MILLI } from '../shared/src/quantity.js';

/*
 * F5-A5: propriedade do custo médio por valor (ADR-0007 §3, §4 e §10). O plano pede fast-check; ele NÃO está no
 * `backend/package.json` e este PC está sem rede (não dá para instalar pela junção agora). Ruling da A5: gerador
 * pseudoaleatório com SEMENTE FIXA (mulberry32) — 500 sequências reproduzíveis por rodada (a mesma semente dá a
 * mesma sequência, então uma falha se repete igual). Quando o fast-check entrar pela junção, este arquivo pode trocar
 * o gerador sem mudar as propriedades.
 *
 * Propriedades conferidas DEPOIS DE CADA operação:
 *   valor ≥ 0 · qtd ≥ 0 · qtd == 0 ⇒ valor == 0
 *   valor == Σ valores (com sinal) da sequência · qtd == Σ quantidades (com sinal) da sequência
 *   estorno de saída volta exatamente a posição anterior à saída quando é a operação seguinte
 */

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Inteiro em [min, max] (os dois inclusos), só com inteiros seguros. */
function intBetween(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1));
}

type Outflow = { qtyMilli: number; valueCents: number; returnedQty: number; returnedValue: number; reversed: boolean };
type Entry = { qtyMilli: number; valueCents: number; returnedQty: number; returnedValue: number };

type Scale = { maxEntryQty: number; maxEntryValue: number };

function runSequence(seed: number, scale: Scale): { operations: number } {
  const random = mulberry32(seed);
  let position: StockPosition = EMPTY_STOCK_POSITION;
  let ledgerValue = 0n;
  let ledgerQty = 0n;
  const outflows: Outflow[] = [];
  const entries: Entry[] = [];
  const length = intBetween(random, 1, 40);

  const check = (label: string): void => {
    const where = `semente ${seed}, ${label}`;
    expect(position.valueCents, where).toBeGreaterThanOrEqual(0);
    expect(position.qtyMilli, where).toBeGreaterThanOrEqual(0);
    if (position.qtyMilli === 0) expect(position.valueCents, where).toBe(0);
    expect(BigInt(position.valueCents), where).toBe(ledgerValue);
    expect(BigInt(position.qtyMilli), where).toBe(ledgerQty);
    expect(Number.isSafeInteger(position.valueCents), where).toBe(true);
  };

  for (let step = 0; step < length; step += 1) {
    const kind = random();
    if (kind < 0.35 || position.qtyMilli === 0) {
      const room = MAX_QTY_MILLI - position.qtyMilli;
      const valueRoom = Number.MAX_SAFE_INTEGER - position.valueCents;
      if (room < 1 || valueRoom < 0) break;
      const qtyMilli = intBetween(random, 1, Math.min(scale.maxEntryQty, room));
      const valueCents = intBetween(random, 0, Math.min(scale.maxEntryValue, valueRoom));
      position = applyEntry(position, qtyMilli, valueCents);
      ledgerValue += BigInt(valueCents);
      ledgerQty += BigInt(qtyMilli);
      entries.push({ qtyMilli, valueCents, returnedQty: 0, returnedValue: 0 });
      check(`passo ${step} (entrada)`);
    } else if (kind < 0.7) {
      const before = position;
      const qtyMilli = intBetween(random, 1, position.qtyMilli);
      const out = applyOutflow(position, qtyMilli);
      expect(out.valueCents).toBeGreaterThanOrEqual(0);
      expect(out.valueCents).toBeLessThanOrEqual(before.valueCents);
      position = out.pos;
      ledgerValue -= BigInt(out.valueCents);
      ledgerQty -= BigInt(qtyMilli);
      outflows.push({ qtyMilli, valueCents: out.valueCents, returnedQty: 0, returnedValue: 0, reversed: false });
      check(`passo ${step} (saída)`);
      if (random() < 0.3) {
        // Estorno imediato: volta exatamente ao que era.
        position = applyEntry(position, qtyMilli, out.valueCents);
        ledgerValue += BigInt(out.valueCents);
        ledgerQty += BigInt(qtyMilli);
        outflows[outflows.length - 1]!.reversed = true;
        expect(position, `semente ${seed}, passo ${step} (estorno imediato)`).toEqual(before);
        check(`passo ${step} (estorno imediato)`);
      }
    } else if (kind < 0.85) {
      // Estorno ou devolução parcial de uma saída anterior, pelo valor da saída (proporcional; a última leva o resto).
      const open = outflows.filter((exit) => !exit.reversed && exit.returnedQty < exit.qtyMilli);
      if (open.length === 0) continue;
      const exit = open[intBetween(random, 0, open.length - 1)]!;
      const part = intBetween(random, 1, exit.qtyMilli - exit.returnedQty);
      if (position.qtyMilli + part > MAX_QTY_MILLI) continue;
      const value = proportionalValue(exit.valueCents, exit.qtyMilli, part, exit.returnedQty, exit.returnedValue);
      if (BigInt(position.valueCents) + BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) continue;
      position = applyEntry(position, part, value);
      exit.returnedQty += part;
      exit.returnedValue += value;
      expect(exit.returnedValue).toBeLessThanOrEqual(exit.valueCents);
      if (exit.returnedQty === exit.qtyMilli) expect(exit.returnedValue).toBe(exit.valueCents);
      ledgerValue += BigInt(value);
      ledgerQty += BigInt(part);
      check(`passo ${step} (devolução de venda)`);
    } else {
      // Devolução de compra de uma entrada anterior, pelo custo da entrada (limitada ao valor em estoque).
      const open = entries.filter((entry) => entry.returnedQty < entry.qtyMilli);
      if (open.length === 0) continue;
      const entry = open[intBetween(random, 0, open.length - 1)]!;
      const part = Math.min(intBetween(random, 1, entry.qtyMilli - entry.returnedQty), position.qtyMilli);
      if (part < 1) continue;
      const wanted = proportionalValue(entry.valueCents, entry.qtyMilli, part, entry.returnedQty, entry.returnedValue);
      const out = applyValuedOutflow(position, part, wanted);
      expect(out.valueCents + out.costDifferenceCents).toBe(wanted);
      entry.returnedQty += part;
      entry.returnedValue += wanted;
      position = out.pos;
      ledgerValue -= BigInt(out.valueCents);
      ledgerQty -= BigInt(part);
      check(`passo ${step} (devolução de compra)`);
    }
  }
  return { operations: length };
}

describe('propriedade: custo médio por valor', () => {
  it('500 sequências aleatórias (semente fixa) de entradas/saídas/estornos mantêm valor ≥ 0, qtd ≥ 0, qtd 0 ⇒ valor 0 e valor = Σ razão', () => {
    let total = 0;
    for (let seed = 1; seed <= 500; seed += 1) {
      total += runSequence(seed, { maxEntryQty: 50_000, maxEntryValue: 1_000_000 }).operations;
    }
    expect(total).toBeGreaterThan(500);
  });

  it('500 sequências com quantidade e valor perto do limite (valor × qtd acima de 2^53) sem perda', () => {
    for (let seed = 10_001; seed <= 10_500; seed += 1) {
      runSequence(seed, { maxEntryQty: 250_000_000_000_000, maxEntryValue: 2_000_000_000_000_000 });
    }
  });

  it('a mesma semente gera a mesma sequência (falha reproduzível)', () => {
    const first = mulberry32(42);
    const second = mulberry32(42);
    const a = Array.from({ length: 20 }, () => first());
    const b = Array.from({ length: 20 }, () => second());
    expect(a).toEqual(b);
  });
});
