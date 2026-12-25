import { describe, expect, it } from 'vitest';

import {
  assertPeriodLimit,
  bucketsOf,
  businessDateIn,
  daysBetween,
  type PeriodPreset,
  previousPeriod,
  ReportPeriodError,
  resolvePeriod,
  samePeriodLastYear,
} from '../shared/src/report-period.js';

/*
 * F6-A3 (REQ-F6-023, ADR-0002): períodos dos relatórios em DATA DE NEGÓCIO (`AAAA-MM-DD`) no fuso da empresa.
 * "Hoje" vem de quem chama (relógio injetado); nada de `new Date()` solto. Valores fechados à mão no plano da F6.
 */

const TODAY = '2026-12-21';

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('resolvePeriod: presets a partir de "hoje" (2026-12-21)', () => {
  it.each([
    ['hoje', '2026-12-21', '2026-12-21'],
    ['ontem', '2026-12-20', '2026-12-20'],
    ['ultimos_7_dias', '2026-12-15', '2026-12-21'],
    ['ultimos_30_dias', '2026-11-22', '2026-12-21'],
    ['mes_atual', '2026-12-01', '2026-12-21'],
    ['mes_anterior', '2026-11-01', '2026-11-30'],
    ['trimestre_atual', '2026-10-01', '2026-12-21'],
    ['ano_atual', '2026-01-01', '2026-12-21'],
    ['ano_anterior', '2025-01-01', '2025-12-31'],
  ] as const)('%s → %s..%s', (preset, from, to) => {
    expect(resolvePeriod({ preset }, TODAY)).toEqual({ from, to });
  });

  it('mês anterior a janeiro é dezembro do ano anterior; trimestre de fevereiro começa em janeiro', () => {
    expect(resolvePeriod({ preset: 'mes_anterior' }, '2026-01-15')).toEqual({ from: '2025-12-01', to: '2025-12-31' });
    expect(resolvePeriod({ preset: 'mes_anterior' }, '2028-03-31')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(resolvePeriod({ preset: 'trimestre_atual' }, '2026-02-10')).toEqual({ from: '2026-01-01', to: '2026-02-10' });
  });

  it('personalizado devolve as datas pedidas; um dia só vale', () => {
    expect(resolvePeriod({ preset: 'personalizado', from: '2026-03-05', to: '2026-04-10' }, TODAY))
      .toEqual({ from: '2026-03-05', to: '2026-04-10' });
    expect(resolvePeriod({ preset: 'personalizado', from: '2026-03-05', to: '2026-03-05' }, TODAY))
      .toEqual({ from: '2026-03-05', to: '2026-03-05' });
  });

  it('personalizado com from > to → REPORT_PERIOD_INVALID (mensagem em português com a próxima ação)', () => {
    let caught: unknown;
    try {
      resolvePeriod({ preset: 'personalizado', from: '2026-12-10', to: '2026-12-01' }, TODAY);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReportPeriodError);
    expect((caught as ReportPeriodError).code).toBe('REPORT_PERIOD_INVALID');
    expect((caught as ReportPeriodError).message).toMatch(/data inicial/u);
  });

  it.each([
    ['sem datas', { preset: 'personalizado' as const }],
    ['sem "to"', { preset: 'personalizado' as const, from: '2026-01-01' }],
    ['formato errado', { preset: 'personalizado' as const, from: '01/01/2026', to: '2026-01-31' }],
    ['data que não existe (31/02)', { preset: 'personalizado' as const, from: '2026-02-01', to: '2026-02-31' }],
    ['29/02 em ano comum', { preset: 'personalizado' as const, from: '2027-02-29', to: '2027-03-01' }],
    ['mês 13', { preset: 'personalizado' as const, from: '2026-13-01', to: '2026-13-02' }],
  ])('personalizado inválido (%s) → REPORT_PERIOD_INVALID', (_label, input) => {
    expect(codeOf(() => resolvePeriod(input, TODAY))).toBe('REPORT_PERIOD_INVALID');
  });

  it('preset desconhecido e "hoje" inválido → REPORT_PERIOD_INVALID', () => {
    const unknownPreset = JSON.parse('{"preset":"semana_que_vem"}') as { preset: PeriodPreset };
    expect(codeOf(() => resolvePeriod(unknownPreset, TODAY))).toBe('REPORT_PERIOD_INVALID');
    expect(codeOf(() => resolvePeriod({ preset: 'hoje' }, '2026-12-32'))).toBe('REPORT_PERIOD_INVALID');
  });
});

describe('previousPeriod: período anterior para comparação (decisão 8 do plano)', () => {
  it('período que não é de meses cheios → mesma duração imediatamente antes (21 dias)', () => {
    expect(previousPeriod({ from: '2026-12-01', to: '2026-12-21' })).toEqual({ from: '2026-11-10', to: '2026-11-30' });
  });

  it('meses cheios → os mesmos meses imediatamente antes', () => {
    expect(previousPeriod({ from: '2026-10-01', to: '2026-12-31' })).toEqual({ from: '2026-07-01', to: '2026-09-30' });
    expect(previousPeriod({ from: '2026-03-01', to: '2026-03-31' })).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(previousPeriod({ from: '2028-03-01', to: '2028-03-31' })).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(previousPeriod({ from: '2026-01-01', to: '2026-12-31' })).toEqual({ from: '2025-01-01', to: '2025-12-31' });
  });

  it('um dia → o dia anterior; atravessa a virada do ano', () => {
    expect(previousPeriod({ from: '2026-01-01', to: '2026-01-01' })).toEqual({ from: '2025-12-31', to: '2025-12-31' });
  });

  it('período inválido → REPORT_PERIOD_INVALID', () => {
    expect(codeOf(() => previousPeriod({ from: '2026-12-21', to: '2026-12-01' }))).toBe('REPORT_PERIOD_INVALID');
  });
});

describe('samePeriodLastYear: mesmo período do ano anterior (29/02 → 28/02)', () => {
  it('fevereiro bissexto inteiro → fevereiro do ano anterior inteiro', () => {
    expect(samePeriodLastYear({ from: '2028-02-01', to: '2028-02-29' })).toEqual({ from: '2027-02-01', to: '2027-02-28' });
  });

  it('29/02 solto vira 28/02', () => {
    expect(samePeriodLastYear({ from: '2028-02-29', to: '2028-03-05' })).toEqual({ from: '2027-02-28', to: '2027-03-05' });
  });

  it('fevereiro comum inteiro, com o ano anterior bissexto, pega o mês inteiro (até 29/02)', () => {
    expect(samePeriodLastYear({ from: '2029-02-01', to: '2029-02-28' })).toEqual({ from: '2028-02-01', to: '2028-02-29' });
  });

  it('período qualquer só troca o ano', () => {
    expect(samePeriodLastYear({ from: '2026-12-01', to: '2026-12-21' })).toEqual({ from: '2025-12-01', to: '2025-12-21' });
  });
});

describe('bucketsOf: chaves dos grupos do período', () => {
  it('mês → AAAA-MM de cada mês tocado', () => {
    expect(bucketsOf({ from: '2026-01-30', to: '2026-03-02' }, 'mes')).toEqual(['2026-01', '2026-02', '2026-03']);
  });

  it('semana → segunda-feira da semana ISO de cada semana tocada', () => {
    expect(bucketsOf({ from: '2026-12-16', to: '2026-12-28' }, 'semana')).toEqual(['2026-12-14', '2026-12-21', '2026-12-28']);
    // Semana ISO que atravessa o ano: 2026-01-01 é quinta; a segunda é 2025-12-29.
    expect(bucketsOf({ from: '2026-01-01', to: '2026-01-04' }, 'semana')).toEqual(['2025-12-29']);
  });

  it('dia → cada data, inclusive 29/02', () => {
    expect(bucketsOf({ from: '2028-02-27', to: '2028-03-01' }, 'dia')).toEqual(['2028-02-27', '2028-02-28', '2028-02-29', '2028-03-01']);
  });
});

describe('assertPeriodLimit: limites de período', () => {
  it('diário: 367 dias → REPORT_PERIOD_TOO_LONG; 365 e 366 passam', () => {
    expect(codeOf(() => assertPeriodLimit({ from: '2025-01-01', to: '2026-01-02' }, 'dia'))).toBe('REPORT_PERIOD_TOO_LONG');
    expect(() => assertPeriodLimit({ from: '2026-01-01', to: '2026-12-31' }, 'dia')).not.toThrow();
    expect(() => assertPeriodLimit({ from: '2028-01-01', to: '2028-12-31' }, 'dia')).not.toThrow(); // 366 (bissexto)
  });

  it('mensal: até 24 meses por padrão; o relatório pode pedir outro máximo', () => {
    expect(() => assertPeriodLimit({ from: '2025-01-01', to: '2026-12-31' }, 'mes')).not.toThrow();
    expect(codeOf(() => assertPeriodLimit({ from: '2025-01-01', to: '2027-01-01' }, 'mes'))).toBe('REPORT_PERIOD_TOO_LONG');
    expect(codeOf(() => assertPeriodLimit({ from: '2026-01-01', to: '2026-07-01' }, 'mes', 6))).toBe('REPORT_PERIOD_TOO_LONG');
    expect(() => assertPeriodLimit({ from: '2026-01-01', to: '2026-06-30' }, 'mes', 6)).not.toThrow();
  });

  it('período invertido → REPORT_PERIOD_INVALID (não TOO_LONG)', () => {
    expect(codeOf(() => assertPeriodLimit({ from: '2026-02-01', to: '2026-01-01' }, 'dia'))).toBe('REPORT_PERIOD_INVALID');
  });
});

describe('businessDateIn e daysBetween', () => {
  it('o mesmo instante cai em dias diferentes conforme o fuso', () => {
    const instant = new Date('2026-12-22T02:30:00Z');
    expect(businessDateIn(instant, 'America/Sao_Paulo')).toBe('2026-12-21');
    expect(businessDateIn(instant, 'UTC')).toBe('2026-12-22');
    expect(businessDateIn(instant, 'America/Rio_Branco')).toBe('2026-12-21');
  });

  it('fuso inválido falha (não cai calado no padrão)', () => {
    expect(codeOf(() => businessDateIn(new Date('2026-12-22T02:30:00Z'), 'BRT'))).toBe('BUSINESS_TIME_ZONE_INVALID');
  });

  it('daysBetween é inteiro, atravessa 29/02 e pode ser negativo', () => {
    expect(daysBetween('2026-12-01', '2026-12-21')).toBe(20);
    expect(daysBetween('2028-02-28', '2028-03-01')).toBe(2);
    expect(daysBetween('2026-12-21', '2026-12-01')).toBe(-20);
    expect(daysBetween('2025-01-01', '2026-01-02')).toBe(366);
  });
});
