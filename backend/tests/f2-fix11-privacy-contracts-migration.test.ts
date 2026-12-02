import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-FIX11: migração 20261202002800_f2_lgpd_contratos_guarda.sql — o registro de guarda da LGPD
 * (privacy_retention_records, H3) aceita a fonte `sales_contract` (contrato recorrente com cobrança
 * gerada). Teste estático; o efeito no banco real fica em privacy-subjects.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202002800_f2_lgpd_contratos_guarda.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const migration = read(new URL(name, scriptsDir));
const code = migration.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const down = read(new URL(`down/${name}`, scriptsDir));
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const repository = read(new URL('../api/src/privacy/subject-requests/subject-requests.repository.ts', import.meta.url));

describe(`migração ${name}`, () => {
  it('existe, roda como migrador, com lock_timeout curto, search_path vazio e sem BEGIN/COMMIT', () => {
    expect(migration.length).toBeGreaterThan(0);
    expect(migration).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(migration).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(migration).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(migration).toContain('DZ23_F2_LGPD_CONTRATOS_MIGRATION_ROLE');
    expect(code).not.toMatch(/\bBEGIN;|\bCOMMIT;/u);
  });

  it('só troca o CHECK da fonte (3 valores) — sem mexer em privilégio, RLS, dado ou outra tabela', () => {
    expect(code).toContain('ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_source_check');
    expect(code).toContain("ADD CONSTRAINT privacy_retention_records_source_check CHECK (source IN ('sales_document', 'receivable', 'sales_contract'))");
    expect(code).not.toMatch(/\bGRANT\b|\bREVOKE\b|POLICY|UPDATE public\.|DELETE FROM|INSERT INTO|DROP TABLE|DISABLE/u);
    expect((code.match(/ALTER TABLE/gu) ?? []).length).toBe(1);
  });

  it('conferência final falha fechada: o CHECK tem os 3 valores e o app continua sem UPDATE/DELETE na guarda', () => {
    expect(code).toContain('DO $f2_lgpd_contratos_check$');
    expect(code).toContain("'sales_contract'");
    expect(code).toContain('DZ23_F2_LGPD_CONTRATOS_CHECK_MISSING');
    expect(code).toContain("pg_catalog.has_table_privilege('dz23_app', 'public.privacy_retention_records', 'UPDATE,DELETE,TRUNCATE')");
    expect(code).toContain('DZ23_F2_LGPD_CONTRATOS_PRIVILEGE');
  });

  it('down/ volta aos 2 valores e recusa se já houver guarda de contrato (não apaga guarda legal)', () => {
    expect(down).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(downCode).toContain("CHECK (source IN ('sales_document', 'receivable'))");
    expect(downCode).toContain("source = 'sales_contract'");
    expect(downCode).toContain('DZ23_F2_LGPD_CONTRATOS_DOWN_HAS_ROWS');
    expect(downCode).not.toMatch(/DELETE FROM|UPDATE public\./u);
  });

  it('o repositório grava a guarda do contrato e limpa termos e observações dos contratos da pessoa', () => {
    expect(repository).toContain('async contractsOf(');
    expect(repository).toContain('public.sales_contract_billings');
    expect(repository).toContain('redactPartyTraces(row.terms');
    expect(repository).toContain('erasedContractTerms(row.terms)');
    expect(repository).toContain('anonymizedLostReason(row.lost_reason)');
  });
});
