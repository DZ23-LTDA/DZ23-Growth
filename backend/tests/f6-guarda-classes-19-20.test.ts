import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  RETENTION_POLICIES, RETENTION_POLICY_CLASSES, RETENTION_POLICY_VERSION, isRetentionExpired, retentionPolicy, retentionTermOf, retentionUntil, retentionUntilOf,
} from '../api/src/privacy/retention/retention-policy.js';
import { EXPORT_RETENTION_DAYS, EXPORT_TTL_MS } from '../api/src/reports/export/export-files.js';
import { ReportExportServiceError } from '../api/src/reports/export/export.service.js';
import { MEDIA_RETENTION_YEARS } from '../api/src/service-orders/attachments/media-retention.job.js';

/*
 * FIX-GUARDA-19 (R-F6-20; TRIAGEM-W3 #23): classe 19 v2 (fotos e traço da OS, 5 anos) e classe 20 v1 (arquivo de exportação de
 * relatório, 7 dias) no catálogo do TypeScript, com a v1 da 19 guardada, e as duas rotinas de limpeza lendo o prazo DO catálogo.
 * A igualdade com a tabela e com as rotinas no Postgres real está em f6-guarda-classes-19-20.integration.test.ts.
 */
const versions = (policyClass: string) => RETENTION_POLICIES.filter((policy) => policy.policyClass === policyClass);

describe('FIX-GUARDA-19: classes 19 v2 e 20 no catálogo', () => {
  it('a classe 19 tem a v1 (indeterminado, intacta) e a v2 (60 meses); a vigente é a v2', () => {
    expect(versions('ordem_servico').map((policy) => [policy.classNumber, policy.version, policy.rule, policy.amount])).toEqual([
      [19, 1, 'indeterminado', null], [19, 2, 'meses', 60],
    ]);
    expect(retentionPolicy('ordem_servico')).toBe(versions('ordem_servico')[1]);
    expect(retentionPolicy('ordem_servico')).toMatchObject({ extendedHold: true, followsLinked: false, afterPeriod: 'eliminar_arquivo', aValidar: true });
    expect(retentionPolicy('ordem_servico').legalBasis).toMatch(/CDC art\. 27.*5 anos depois do fechamento.*PEND-85/u);
  });

  it('a classe 20 (exportacao_relatorio) nasce na v1 com 7 dias, sem guarda estendida', () => {
    expect(versions('exportacao_relatorio')).toHaveLength(1);
    expect(retentionPolicy('exportacao_relatorio')).toMatchObject({
      classNumber: 20, version: 1, rule: 'dias', amount: 7, extendedHold: false, followsLinked: false, afterPeriod: 'eliminar_arquivo', valueOrigin: 'proposta_tecnica', aValidar: true,
    });
    expect(retentionPolicy('exportacao_relatorio').legalBasis).toMatch(/7 dias.*PEND-94/u);
  });

  it('classes sem repetição, versões em ordem crescente por classe e a versão da matriz é a maior', () => {
    expect(new Set(RETENTION_POLICY_CLASSES).size).toBe(RETENTION_POLICY_CLASSES.length);
    expect([...new Set(RETENTION_POLICIES.map((policy) => policy.policyClass))]).toEqual([...RETENTION_POLICY_CLASSES]);
    for (const policyClass of RETENTION_POLICY_CLASSES) {
      expect(versions(policyClass).map((policy) => policy.version), policyClass).toEqual(versions(policyClass).map((_, index) => index + 1));
    }
    expect(RETENTION_POLICY_VERSION).toBe(Math.max(...RETENTION_POLICIES.map((policy) => policy.version)));
  });

  it('prazo da OS: 5 anos na mesma data (29/02 → 28/02); processo aberto segura; exportação: 7 dias, e a trava não muda', () => {
    expect(retentionUntil('ordem_servico', { factDate: '2020-03-10' })).toMatchObject({ until: '2025-03-10', policyVersion: 2, held: false });
    expect(retentionUntil('ordem_servico', { factDate: '2020-02-29' }).until).toBe('2025-02-28');
    expect(retentionUntil('ordem_servico', { factDate: '2020-03-10', holds: ['processo'] })).toMatchObject({ until: null, held: true, holds: ['processo'] });
    expect(retentionUntil('exportacao_relatorio', { factDate: '2026-12-28' }).until).toBe('2027-01-04');
    expect(retentionUntil('exportacao_relatorio', { factDate: '2026-12-28', holds: ['processo'] })).toMatchObject({ until: '2027-01-04', held: false });
  });

  it('a v1 da OS continua calculável (não vence, nem sem data): é o que valia para quem gravou com ela', () => {
    for (const factDate of ['2015-01-10', '', 'sem-data']) {
      const decision = retentionUntilOf(versions('ordem_servico')[0]!, { factDate });
      expect(decision, factDate).toMatchObject({ policyVersion: 1, until: null, held: true });
      expect(isRetentionExpired(decision, '2099-12-31'), factDate).toBe(false);
    }
  });

  it('as duas rotinas usam o prazo do catálogo (sem número próprio); regra trocada sem mexer na rotina falha na hora', () => {
    expect(MEDIA_RETENTION_YEARS * 12).toBe(retentionPolicy('ordem_servico').amount);
    expect(MEDIA_RETENTION_YEARS).toBe(5);
    expect(EXPORT_RETENTION_DAYS).toBe(retentionPolicy('exportacao_relatorio').amount);
    expect(EXPORT_TTL_MS).toBe(7 * 86_400_000);
    expect(retentionTermOf('ordem_servico', 'meses')).toBe(60);
    expect(() => retentionTermOf('ordem_servico', 'dias')).toThrow('PRIVACY_RETENTION_RULE_MISMATCH');
    expect(() => retentionTermOf('cadastro', 'meses')).toThrow('PRIVACY_RETENTION_RULE_MISMATCH');
    const source = (path: string) => readFileSync(new URL(`../api/src/${path}`, import.meta.url), 'utf8');
    expect(source('service-orders/attachments/media-retention.job.ts')).not.toMatch(/MEDIA_RETENTION_YEARS = \d/u);
    expect(source('reports/export/export-files.ts')).not.toMatch(/EXPORT_TTL_MS = \d/u);
  });

  it('o aviso de arquivo vencido diz o mesmo prazo do catálogo', () => {
    expect(new ReportExportServiceError('REPORT_EXPORT_EXPIRED').message).toContain(`${EXPORT_RETENTION_DAYS} dias`);
  });
});
