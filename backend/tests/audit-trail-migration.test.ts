import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F1-D1: tabela audit_trail, só inserção. Conferência estática do SQL (padrão das migrações para
 * a frente); o efeito no banco real está em audit-trail-immutability.integration.test.ts e em
 * rls-coverage.integration.test.ts (o nome casa com o padrão de auditoria de lá).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261201120000_audit_trail.sql';
const read = (url: URL) => (existsSync(url) ? readFileSync(url, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const app = "pg_catalog.current_setting('dz23.tenant_id'::text, true)";
const company = "pg_catalog.current_setting('dz23.company_id'::text, true)";

describe(`migração ${name} (F1-D1)`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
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

  it('cria a tabela com as colunas do contrato, actor_kind fechado e os dois índices', () => {
    for (const column of [
      'id uuid DEFAULT gen_random_uuid() NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL',
      'occurred_at timestamp with time zone DEFAULT now() NOT NULL', 'actor_id text NOT NULL', 'actor_kind text NOT NULL',
      'action text NOT NULL', 'resource text NOT NULL', 'record_id text,', 'summary text NOT NULL', 'changes jsonb,',
      'request_id text,', 'ip_hash text,',
    ]) expect(sql).toContain(column);
    expect(sql).toContain("CHECK (actor_kind IN ('user', 'contador', 'system', 'agent'))");
    expect(sql).toMatch(/ON public\.audit_trail USING btree \(tenant_id, company_id, occurred_at DESC\)/u);
    expect(sql).toMatch(/ON public\.audit_trail USING btree \(tenant_id, company_id, resource, record_id\)/u);
    // Retenção legal: sem expurgo automático, documentado no SQL.
    expect(sql).toMatch(/expurgo/iu);
  });

  it('RLS forçado: dz23_app só lê e insere na própria empresa; migrador com política própria', () => {
    expect(sql).toContain('ALTER TABLE public.audit_trail ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.audit_trail FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain(`CREATE POLICY audit_trail_app_read ON public.audit_trail FOR SELECT TO dz23_app\n  USING ((tenant_id = ${app}) AND (company_id = ${company}));`);
    expect(sql).toContain(`CREATE POLICY audit_trail_app_insert ON public.audit_trail FOR INSERT TO dz23_app\n  WITH CHECK ((tenant_id = ${app}) AND (company_id = ${company}));`);
    expect(sql).toContain('CREATE POLICY audit_trail_migrator ON public.audit_trail TO dz23_migrator');
    expect([...sql.matchAll(/^CREATE POLICY /gmu)]).toHaveLength(3);
  });

  it('privilégio mínimo: tira tudo de PUBLIC e dos papéis de execução e dá só SELECT, INSERT ao app', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.audit_trail FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.audit_trail FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.audit_trail TO dz23_app;');
    expect(sql).not.toMatch(/^\s*GRANT [^;]*(UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER)/imu);
  });

  it('gatilhos: AUDIT_TRAIL_APPEND_ONLY antes de qualquer UPDATE/DELETE, mais o padrão reject_audit_mutation e o de TRUNCATE', () => {
    expect(sql).toContain("RAISE EXCEPTION 'AUDIT_TRAIL_APPEND_ONLY'");
    expect(sql).toContain("SET search_path TO 'pg_catalog'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.reject_audit_trail_mutation() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_audit_trail_a_append_only BEFORE DELETE OR UPDATE ON public.audit_trail FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_trail_mutation();');
    expect(sql).toContain('CREATE TRIGGER trg_audit_trail_append_only BEFORE DELETE OR UPDATE ON public.audit_trail FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();');
    expect(sql).toContain('CREATE TRIGGER trg_audit_trail_no_truncate BEFORE TRUNCATE ON public.audit_trail FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();');
    // Gatilhos BEFORE disparam em ordem de nome: o específico ("_a_") vem antes do padrão.
    expect('trg_audit_trail_a_append_only' < 'trg_audit_trail_append_only').toBe(true);
  });

  it('conferência final falha fechado se sobrar escrita, faltar leitura/inserção ou faltar gatilho', () => {
    const check = sql.slice(sql.indexOf('DO $audit_trail_check$'));
    expect(sql.indexOf('DO $audit_trail_check$')).toBeGreaterThan(sql.indexOf('GRANT SELECT, INSERT'));
    expect(check).toContain("'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'");
    expect(check).toContain('has_any_column_privilege');
    expect(check).toContain("RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_WRITABLE:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_APP_ACCESS_MISSING'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_GUARD_MISSING'");
    expect(check).toContain('relforcerowsecurity');
  });

  it('tem down/ que só desfaz com a trilha vazia (retenção legal)', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_NOT_EMPTY'");
    expect(down.indexOf('DZ23_AUDIT_TRAIL_NOT_EMPTY')).toBeLessThan(down.indexOf('DROP TABLE public.audit_trail;'));
    expect(down).toContain('DROP FUNCTION dz23_private.reject_audit_trail_mutation();');
    expect(down).not.toMatch(/\bCASCADE\b/u);
  });
});
