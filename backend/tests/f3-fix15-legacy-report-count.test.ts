import { describe, expect, it } from 'vitest';

import { summarizeLegacyReports } from '../api/src/legacy-migration-report/legacy-migration-report.js';

/*
 * F3-FIX15 (achado A4 do F3-J2): o relatório do legado mistura o que NÃO veio com os avisos da C3 ("Migrado,
 * confira: …", code 'aviso'), que VIERAM. `notMigratedCount` continua contando tudo (contrato que a integração da
 * C3 fixa); o campo opcional `missingCount` conta só o que de fato não veio, e só aparece quando há aviso
 * (sem aviso os dois números são iguais e a resposta fica exatamente como antes).
 */
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';

describe('F3-FIX15: contagem só do que não veio do legado', () => {
  it('com avisos: missingCount conta só os não migrados; notMigratedCount segue contando tudo', () => {
    const report = summarizeLegacyReports([
      { notMigrated: [
        { resource: 'finance', id: A, code: 'valor_zero', reason: 'Título com valor zero: não foi copiado.' },
        { resource: 'finance', id: B, code: 'aviso', reason: 'Migrado, confira: título sem categoria.' },
        // Aviso gravado sem código (formato antigo): reconhecido pelo texto do motivo.
        { resource: 'finance', id: C, reason: 'Migrado, confira: conta bancária não existe.' },
        { resource: 'contacts', id: D, reason: 'erro_banco' },
      ], updatedAt: '2026-12-09T10:00:00.000Z' },
    ], new Map());
    expect(report.notMigratedCount).toBe(4);
    expect(report.missingCount).toBe(2);
  });

  it('a contagem vale mesmo quando a lista é cortada no teto', () => {
    const warnings = Array.from({ length: 600 }, (_, index) => ({
      resource: 'finance', id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, code: 'aviso', reason: 'Migrado, confira: x.',
    }));
    const report = summarizeLegacyReports([{ notMigrated: [...warnings, { resource: 'contacts', id: A, reason: 'erro_banco' }], updatedAt: '2026-12-09T10:00:00.000Z' }], new Map());
    expect(report.notMigratedCount).toBe(601);
    expect(report.missingCount).toBe(1);
  });

  it('sem aviso: a resposta não ganha campo novo (forma igual à de antes)', () => {
    const report = summarizeLegacyReports([{ notMigrated: [{ resource: 'contacts', id: A, reason: 'erro_banco' }], updatedAt: '2026-12-09T10:00:00.000Z' }], new Map());
    expect(report).toEqual({ notMigratedCount: 1, items: [{ resource: 'contacts', id: A, reason: 'erro_banco', label: null }], generatedAt: '2026-12-09T10:00:00.000Z' });
    expect('missingCount' in report).toBe(false);
  });
});
