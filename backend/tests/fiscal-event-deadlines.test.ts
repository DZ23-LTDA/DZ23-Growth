import { describe, expect, it } from 'vitest';

import {
  CANCELAMENTO_PRAZOS,
  cancellationDeadline,
  cancellationRule,
  evaluateCancellationDeadline,
} from '../api/src/fiscal/events/index.js';
import { DOCUMENT_KINDS } from '../api/src/fiscal/providers/index.js';

import type { DeadlineRules } from '../api/src/fiscal/events/index.js';

/*
 * F4-E1: prazo de cancelamento por modelo, com a fonte oficial (K1/K2). Prazo sem fonte (ou com leitura não confirmada)
 * → `null`: o DZ23 não bloqueia e deixa o emissor responder com o motivo (PEND-57). Função pura, sem relógio.
 */
const AUTHORIZED_AT = '2026-12-10T15:00:01.000Z';
const at = (iso: string, hours: number, minutes = 0) => new Date(Date.parse(iso) + hours * 3_600_000 + minutes * 60_000);

describe('F4-E1: prazos de cancelamento com fonte', () => {
  it('todo modelo com motor tem regra, e toda regra diz a fonte (ou por que não bloqueia)', () => {
    for (const type of DOCUMENT_KINDS) {
      const rule = cancellationRule(type);
      expect(rule, type).toBeDefined();
      expect(rule.source.length, type).toBeGreaterThan(10);
      if (rule.kind === 'horas') expect(rule.hours, type).toBeGreaterThan(0);
      else expect(rule.reason.length, type).toBeGreaterThan(10);
    }
    expect(Object.keys(CANCELAMENTO_PRAZOS.cancellation).sort()).toEqual([...DOCUMENT_KINDS].sort());
  });

  it('NF-e: 24 h da autorização (Ajuste SINIEF 07/05, cláusula décima segunda)', () => {
    expect(cancellationDeadline({ type: 'nfe', authorizedAt: AUTHORIZED_AT }, CANCELAMENTO_PRAZOS)).toBe('2026-12-11T15:00:01.000Z');
    const rule = cancellationRule('nfe');
    expect(rule).toMatchObject({ kind: 'horas', hours: 24 });
    expect(rule.source).toMatch(/Ajuste SINIEF 07\/05/u);
    expect(evaluateCancellationDeadline({ type: 'nfe', authorizedAt: AUTHORIZED_AT }, at(AUTHORIZED_AT, 23, 59)).passed).toBe(false);
    expect(evaluateCancellationDeadline({ type: 'nfe', authorizedAt: AUTHORIZED_AT }, at(AUTHORIZED_AT, 24, 1)).passed).toBe(true);
  });

  it('NFC-e: 30 minutos na redação vigente (Ajuste SINIEF 19/16, cláusula décima quinta, redação do Ajuste SINIEF 7/18)', () => {
    expect(cancellationDeadline({ type: 'nfce', authorizedAt: AUTHORIZED_AT }, CANCELAMENTO_PRAZOS)).toBe('2026-12-10T15:30:01.000Z');
    expect(cancellationRule('nfce').source).toMatch(/19\/16.*7\/18/u);
    expect(evaluateCancellationDeadline({ type: 'nfce', authorizedAt: AUTHORIZED_AT }, at(AUTHORIZED_AT, 0, 31)).passed).toBe(true);
  });

  it('CT-e, CT-e OS e CT-e Simplificado: 168 h (MOC CT-e 4.00, regra O06); MDF-e e DC-e: 24 h', () => {
    for (const type of ['cte', 'cteos', 'cte_simplificado'] as const) {
      expect(cancellationRule(type), type).toMatchObject({ kind: 'horas', hours: 168 });
      expect(cancellationRule(type).source, type).toMatch(/MOC CT-e 4\.00.*O06/u);
    }
    expect(cancellationRule('mdfe')).toMatchObject({ kind: 'horas', hours: 24 });
    expect(cancellationRule('mdfe').source).toMatch(/MDF-e 3\.00b.*K04/u);
    expect(cancellationRule('dce')).toMatchObject({ kind: 'horas', hours: 24 });
    expect(cancellationRule('dce').source).toMatch(/DC-e.*2P12-14/u);
    expect(evaluateCancellationDeadline({ type: 'cte', authorizedAt: AUTHORIZED_AT }, at(AUTHORIZED_AT, 169)).passed).toBe(true);
    expect(evaluateCancellationDeadline({ type: 'cte', authorizedAt: AUTHORIZED_AT }, at(AUTHORIZED_AT, 167)).passed).toBe(false);
  });

  it('NFS-e (prefeitura e Nacional), NFCom e NFGas: não bloqueia por prazo e diz por quê', () => {
    for (const type of ['nfse', 'nfse_nacional', 'nfcom', 'nfgas'] as const) {
      expect(cancellationDeadline({ type, authorizedAt: AUTHORIZED_AT }, CANCELAMENTO_PRAZOS), type).toBeNull();
      const evaluation = evaluateCancellationDeadline({ type, authorizedAt: AUTHORIZED_AT }, at(AUTHORIZED_AT, 24 * 365));
      expect(evaluation, type).toMatchObject({ deadline: null, passed: false });
    }
    expect(cancellationRule('nfse')).toMatchObject({ kind: 'sem_prazo' });
    expect((cancellationRule('nfse') as { reason: string }).reason).toMatch(/depende da prefeitura/u);
    expect((cancellationRule('nfse_nacional') as { reason: string }).reason).toMatch(/munic/u);
    expect(cancellationRule('nfcom').source).toMatch(/L11/u);
    expect(cancellationRule('nfgas').source).toMatch(/L11/u);
  });

  it('sem data de autorização não há prazo a conferir (o emissor responde)', () => {
    expect(cancellationDeadline({ type: 'nfe', authorizedAt: null }, CANCELAMENTO_PRAZOS)).toBeNull();
    expect(evaluateCancellationDeadline({ type: 'nfe', authorizedAt: 'não é data' }, new Date()).deadline).toBeNull();
  });

  it('as regras são injetáveis (fonte nova sem mudar código)', () => {
    const rules: DeadlineRules = {
      cancellation: { ...CANCELAMENTO_PRAZOS.cancellation, nfe: { kind: 'horas', hours: 1, source: 'Regra SINTETICO de teste, nunca lei' } },
    };
    expect(cancellationDeadline({ type: 'nfe', authorizedAt: AUTHORIZED_AT }, rules)).toBe('2026-12-10T16:00:01.000Z');
  });
});
