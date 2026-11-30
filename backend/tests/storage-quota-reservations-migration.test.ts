import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-D6c item 2: conferência estática da migração da reserva de armazenamento. O efeito
 * no banco real (RLS, unicidade, concorrência) está em plan-limit-usage.integration.test.ts
 * e rls-coverage.integration.test.ts.
 */
const name = '20261128170000_storage_quota_reservations.sql';
const sql = readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n');

describe(`migração ${name} (F0-D6c)`, () => {
  it('roda na transação do motor, como migrador, sem vazar configuração', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('SET LOCAL search_path TO DEFAULT;');
  });

  it('só acrescenta: nada de DROP nem de DELETE em dado existente', () => {
    expect(sql).not.toMatch(/\bDROP\b/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|TRUNCATE)\b/imu);
  });

  it('estados, tamanho positivo e chave única por empresa e recurso', () => {
    expect(sql).toContain("CHECK (status IN ('reserved', 'confirmed', 'released'))");
    expect(sql).toContain('CHECK (size_kib > 0)');
    expect(sql).toContain("CHECK ((status = 'released') = (released_at IS NOT NULL))");
    expect(sql).toContain('CREATE UNIQUE INDEX uq_storage_quota_reservations_resource\n  ON public.storage_quota_reservations USING btree (tenant_id, company_id, resource_key);');
  });

  it('RLS forçado por empresa para dz23_app; nada para PUBLIC', () => {
    expect(sql).toContain('ALTER TABLE public.storage_quota_reservations ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.storage_quota_reservations FORCE ROW LEVEL SECURITY;');
    expect(sql).toMatch(/CREATE POLICY storage_quota_reservations_app_scope ON public\.storage_quota_reservations TO dz23_app\n {2}USING \(\(tenant_id = pg_catalog\.current_setting\('dz23\.tenant_id'::text, true\)\) AND \(company_id = pg_catalog\.current_setting\('dz23\.company_id'::text, true\)\)\)\n {2}WITH CHECK/u);
    expect(sql).toContain('REVOKE ALL ON TABLE public.storage_quota_reservations FROM PUBLIC;');
    expect([...sql.matchAll(/^GRANT ([^\n]+) ON TABLE public\.storage_quota_reservations TO (\w+);$/gmu)].map((m) => `${m[1]} ${m[2]}`))
      .toEqual(['SELECT, INSERT, UPDATE, DELETE dz23_app']);
    expect(sql).not.toMatch(/TO PUBLIC;/u);
  });
});
