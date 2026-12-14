import { describe, expect, it } from 'vitest';

import { assertRaceProvedSomething, parseFlaw, parseRounds, refusalTolerated, roundMode } from './helpers/f5-corrida.js';

/*
 * FIX-F5-O2 (item 3): o teste de corrida `f5-juncao-o2.integration.test.ts` não pode passar sem provar nada. As regras dele
 * (puras) provadas aqui, sem banco; a rodada real (Postgres) e as rodadas com ROUNDS=0 e viciadas estão nas evidências.
 */
describe('FIX-F5-O2: regras da corrida venda × fechamento × cartão', () => {
  it('ROUNDS: inteiro ≥ 3; vazio, zero, negativo, fração ou texto → erro claro; ausente → 12', () => {
    expect(parseRounds(undefined)).toBe(12);
    expect(parseRounds('3')).toBe(3);
    expect(parseRounds(' 30 ')).toBe(30);
    for (const raw of ['', ' ', '0', '2', '-5', '3.5', 'abc', '1e3', '9007199254740993']) {
      expect(() => parseRounds(raw), raw).toThrow(/F5_JUNCAO_O2_ROUNDS inválido .*no mínimo 3/u);
    }
  });

  it('modos determinísticos alternados (venda antes, fechamento antes, simultâneo); o vício "só fechamento antes" força o modo', () => {
    expect([0, 1, 2, 3, 4, 5].map((round) => roundMode(round))).toEqual(['venda-antes', 'fechamento-antes', 'simultaneo', 'venda-antes', 'fechamento-antes', 'simultaneo']);
    expect([0, 1, 2].map((round) => roundMode(round, 'so-fechamento-antes'))).toEqual(['fechamento-antes', 'fechamento-antes', 'fechamento-antes']);
    expect(parseFlaw(undefined)).toBe('nenhum');
    expect(() => parseFlaw('qualquer')).toThrow(/F5_JUNCAO_O2_VICIO inválido/u);
  });

  it('recusa só é tolerada com o turno fechando/fechado/divergente relido; com o turno ABERTO (rodada viciada) é falha', () => {
    expect(refusalTolerated({ op: 'venda', code: 'POS_SHIFT_CLOSED' }, 'fechado')).toBe(true);
    expect(refusalTolerated({ op: 'venda', code: 'POS_REGISTER_REQUIRED' }, 'divergente')).toBe(true);
    expect(refusalTolerated({ op: 'cartao', code: 'POS_SHIFT_CLOSING' }, 'fechando')).toBe(true);
    // Rodada viciada: a recusa veio com o turno ainda aberto (ou sem turno relido) → não é tolerada.
    expect(refusalTolerated({ op: 'venda', code: 'POS_SHIFT_CLOSED' }, 'aberto')).toBe(false);
    expect(refusalTolerated({ op: 'cartao', code: 'POS_SHIFT_CLOSED' }, null)).toBe(false);
    // Código fora da lista, ou operação que nunca pode ser recusada por turno fechado → falha.
    expect(refusalTolerated({ op: 'cartao', code: 'POS_REGISTER_REQUIRED' }, 'fechado')).toBe(false);
    expect(refusalTolerated({ op: 'estoque-saida', code: 'POS_SHIFT_CLOSED' }, 'fechado')).toBe(false);
  });

  it('a corrida que não gravou venda, não aprovou cobrança ou não teve recusa tolerada reprova', () => {
    expect(() => assertRaceProvedSomething({ soldUnits: 4, approvedCards: 2, tolerated: 3, rounds: 3 })).not.toThrow();
    expect(() => assertRaceProvedSomething({ soldUnits: 0, approvedCards: 2, tolerated: 3, rounds: 3 })).toThrow(/nenhuma venda gravada/u);
    expect(() => assertRaceProvedSomething({ soldUnits: 4, approvedCards: 0, tolerated: 3, rounds: 3 })).toThrow(/nenhuma cobrança aprovada/u);
    expect(() => assertRaceProvedSomething({ soldUnits: 4, approvedCards: 2, tolerated: 0, rounds: 3 })).toThrow(/nenhuma recusa tolerada/u);
  });
});
