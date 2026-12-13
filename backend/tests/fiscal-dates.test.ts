import { describe, expect, it } from 'vitest';

import { BusinessDateError } from '../shared/src/business-date.js';
import { fiscalFactDate } from '../shared/src/fiscal-dates.js';

/*
 * F4-A6 (ADR-0004 §2.1): data do fato gerador por modelo, sempre no fuso do ESTABELECIMENTO.
 * - NF-e / NFC-e: data de negócio de `exitAt ?? issuedAt` (saída; sem saída informada, a emissão).
 * - NFS-e: a competência informada (`serviceCompetenceDate`); nunca o dia do servidor; ausente → recusa.
 * Instantes SINTETICOS (nenhuma nota real).
 */

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('fiscalFactDate — NF-e e NFC-e', () => {
  it.each([
    // [modelo, instante UTC, fuso, data do fato]
    ['nfe', '2027-01-01T04:30:00Z', 'America/Rio_Branco', '2026-12-31'], // 31/12 23h30 no Acre (UTC−5)
    ['nfe', '2027-01-01T04:30:00Z', 'America/Sao_Paulo', '2027-01-01'], // 01h30 de 01/01 em São Paulo (UTC−3)
    ['nfce', '2027-01-01T04:30:00Z', 'America/Rio_Branco', '2026-12-31'],
    ['nfce', '2027-01-01T02:59:59Z', 'America/Sao_Paulo', '2026-12-31'],
    ['nfce', '2027-01-01T03:00:00Z', 'America/Sao_Paulo', '2027-01-01'],
    ['nfe', '2026-12-31T23:30:00Z', 'America/Noronha', '2026-12-31'], // UTC−2: 21h30
    ['nfe', '2027-01-01T01:59:59Z', 'America/Noronha', '2026-12-31'],
    ['nfe', '2027-01-01T02:00:00Z', 'America/Noronha', '2027-01-01'],
    ['nfe', '2027-01-01T03:59:59Z', 'America/Manaus', '2026-12-31'], // UTC−4
  ] as const)('%s emitida em %s no fuso %s → %s', (kind, instant, timeZone, expected) => {
    expect(fiscalFactDate({ kind, issuedAt: new Date(instant), timeZone })).toBe(expected);
  });

  it('com saída informada, vale a data da saída (não a da emissão)', () => {
    expect(
      fiscalFactDate({
        kind: 'nfe',
        issuedAt: new Date('2026-12-31T20:00:00Z'), // 31/12 15h no Acre
        exitAt: new Date('2027-01-01T05:10:00Z'), // 01/01 00h10 no Acre
        timeZone: 'America/Rio_Branco',
      }),
    ).toBe('2027-01-01');
  });

  it('saída nula ou ausente cai na emissão', () => {
    const issuedAt = new Date('2027-01-01T04:30:00Z');
    expect(fiscalFactDate({ kind: 'nfe', issuedAt, exitAt: null, timeZone: 'America/Rio_Branco' })).toBe('2026-12-31');
  });

  it('a competência informada não muda a NF-e (só a NFS-e usa competência)', () => {
    expect(
      fiscalFactDate({
        kind: 'nfe',
        issuedAt: new Date('2027-01-05T12:00:00Z'),
        serviceCompetenceDate: '2026-12-20',
        timeZone: 'America/Sao_Paulo',
      }),
    ).toBe('2027-01-05');
  });
});

describe('fiscalFactDate — NFS-e', () => {
  it('usa a competência informada, nunca o dia da emissão', () => {
    expect(
      fiscalFactDate({
        kind: 'nfse',
        serviceCompetenceDate: '2026-12-20',
        issuedAt: new Date('2027-01-05T12:00:00Z'),
        timeZone: 'America/Sao_Paulo',
      }),
    ).toBe('2026-12-20');
  });

  it.each([[undefined], [null], ['']])('competência ausente (%p) → FISCAL_COMPETENCE_REQUIRED', (competence) => {
    expect(
      codeOf(() =>
        fiscalFactDate({
          kind: 'nfse',
          issuedAt: new Date('2027-01-05T12:00:00Z'),
          ...(competence === undefined ? {} : { serviceCompetenceDate: competence }),
          timeZone: 'America/Sao_Paulo',
        }),
      ),
    ).toBe('FISCAL_COMPETENCE_REQUIRED');
  });

  it.each([['2026-02-30'], ['2026-13-01'], ['2026-12-1'], ['20/12/2026'], ['2026-12-20T00:00:00Z'], ['2025-02-29']])(
    'competência que não é data real AAAA-MM-DD (%p) → FISCAL_COMPETENCE_INVALID',
    (competence) => {
      expect(
        codeOf(() =>
          fiscalFactDate({
            kind: 'nfse',
            issuedAt: new Date('2027-01-05T12:00:00Z'),
            serviceCompetenceDate: competence,
            timeZone: 'America/Sao_Paulo',
          }),
        ),
      ).toBe('FISCAL_COMPETENCE_INVALID');
    },
  );

  it('aceita 29 de fevereiro de ano bissexto', () => {
    expect(
      fiscalFactDate({
        kind: 'nfse',
        issuedAt: new Date('2028-03-01T12:00:00Z'),
        serviceCompetenceDate: '2028-02-29',
        timeZone: 'America/Sao_Paulo',
      }),
    ).toBe('2028-02-29');
  });
});

describe('fiscalFactDate — falha fechada', () => {
  it('modelo desconhecido → FISCAL_FACT_KIND_INVALID', () => {
    expect(
      codeOf(() =>
        fiscalFactDate({ kind: 'cte' as unknown as 'nfe', issuedAt: new Date('2027-01-01T00:00:00Z'), timeZone: 'America/Sao_Paulo' }),
      ),
    ).toBe('FISCAL_FACT_KIND_INVALID');
  });

  it('fuso inválido ou ausente falha (não há fuso padrão: o do estabelecimento é obrigatório)', () => {
    expect(() =>
      fiscalFactDate({ kind: 'nfe', issuedAt: new Date('2027-01-01T00:00:00Z'), timeZone: 'Brasil/Acre-errado' }),
    ).toThrow(BusinessDateError);
    expect(() =>
      fiscalFactDate({ kind: 'nfe', issuedAt: new Date('2027-01-01T00:00:00Z'), timeZone: '' }),
    ).toThrow(BusinessDateError);
    expect(() =>
      fiscalFactDate({
        kind: 'nfse',
        issuedAt: new Date('2027-01-01T00:00:00Z'),
        serviceCompetenceDate: '2026-12-20',
        timeZone: 'UTC-3',
      }),
    ).toThrow(BusinessDateError);
  });

  it('instante inválido falha (emissão e saída)', () => {
    expect(() => fiscalFactDate({ kind: 'nfe', issuedAt: new Date('x'), timeZone: 'America/Sao_Paulo' })).toThrow(
      BusinessDateError,
    );
    expect(() =>
      fiscalFactDate({
        kind: 'nfe',
        issuedAt: new Date('2027-01-01T00:00:00Z'),
        exitAt: new Date('x'),
        timeZone: 'America/Sao_Paulo',
      }),
    ).toThrow(BusinessDateError);
    expect(() =>
      fiscalFactDate({
        kind: 'nfse',
        issuedAt: new Date('x'),
        serviceCompetenceDate: '2026-12-20',
        timeZone: 'America/Sao_Paulo',
      }),
    ).toThrow(BusinessDateError);
  });
});
