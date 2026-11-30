import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-G (revisão focada, B1 e B3): conferência estática da migração 20261128290000. O efeito no
 * banco real está em rls-coverage.integration.test.ts (catálogo somente leitura) e em
 * c4b-rls-reinforcements.integration.test.ts (inventário recusa sem escopo de plataforma).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261128290000_f0g_plataforma_e_catalogo.sql';
const path = new URL(name, scriptsDir);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';
const at = (needle: string) => sql.indexOf(needle);

describe(`migração ${name} (F0-G)`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^\\/mu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE|DROP)\b/imu);
    expect(sql).not.toMatch(/\bCASCADE\b/u);
  });

  it('B1: o inventário de inquilinos continua DEFINER com search_path fixo e agora exige escopo de plataforma antes de ler', () => {
    const start = at('CREATE OR REPLACE FUNCTION dz23_api.list_platform_tenant_inventory()');
    const end = sql.indexOf('$$;', start);
    const body = sql.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain('RETURNS TABLE(id uuid, slug text, name text, status text, created_at timestamp with time zone)');
    expect(body).toMatch(/LANGUAGE plpgsql STABLE SECURITY DEFINER\n {4}SET search_path TO 'pg_catalog'\n/u);
    const guard = body.indexOf('PERFORM dz23_private.assert_platform_scope();');
    const query = body.indexOf('RETURN QUERY');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(query);
    expect(body.slice(body.indexOf('AS $$'))).not.toMatch(/email|phone|credential|password|membership/iu);
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_api.list_platform_tenant_inventory() FROM PUBLIC;');
    expect(sql).toContain('GRANT ALL ON FUNCTION dz23_api.list_platform_tenant_inventory() TO dz23_app;');
  });

  it('B3: o app perde a escrita no catálogo global de planos e mantém a leitura', () => {
    expect(sql).toContain('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.plans FROM dz23_app;');
    expect(sql).toContain('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.plan_features FROM dz23_app;');
    expect(sql).toContain('GRANT SELECT ON TABLE public.plans TO dz23_app;');
    expect(sql).toContain('GRANT SELECT ON TABLE public.plan_features TO dz23_app;');
    expect(sql).not.toMatch(/GRANT [^;]*(INSERT|UPDATE|DELETE)[^;]*ON TABLE public\.plan/u);
  });

  it('ordem das checagens: papel e pré-requisito antes de tudo; conferência final depois de todas as mudanças', () => {
    const roleCheck = at("RAISE EXCEPTION 'DZ23_F0G_MIGRATION_ROLE:%'");
    const prerequisite = at("RAISE EXCEPTION 'DZ23_F0G_PLATFORM_SCOPE_GUARD_MISSING'");
    const roleBlockEnd = at('$f0g_role$;');
    const firstChange = Math.min(
      at('CREATE OR REPLACE FUNCTION dz23_api.list_platform_tenant_inventory()'),
      at('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.plans'),
    );
    const lastChange = Math.max(
      at('GRANT SELECT ON TABLE public.plan_features TO dz23_app;'),
      at('GRANT ALL ON FUNCTION dz23_api.list_platform_tenant_inventory() TO dz23_app;'),
    );
    const finalCheck = at('DO $f0g_check$');
    for (const position of [roleCheck, prerequisite, roleBlockEnd, firstChange, lastChange, finalCheck]) expect(position).toBeGreaterThan(-1);
    expect(roleCheck).toBeLessThan(prerequisite);
    expect(prerequisite).toBeLessThan(roleBlockEnd);
    expect(roleBlockEnd).toBeLessThan(firstChange);
    expect(lastChange).toBeLessThan(finalCheck);
    for (const code of ['DZ23_F0G_INVENTORY_GUARD_MISSING', 'DZ23_F0G_INVENTORY_PUBLIC_EXECUTE', 'DZ23_F0G_PLAN_CATALOG_STILL_WRITABLE', 'DZ23_F0G_PLAN_CATALOG_NOT_READABLE']) {
      expect(at(`RAISE EXCEPTION '${code}'`), code).toBeGreaterThan(finalCheck);
    }
  });
});
