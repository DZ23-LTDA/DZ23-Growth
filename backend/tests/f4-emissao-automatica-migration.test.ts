import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  AUTO_ISSUE_MODELS,
  AUTO_ISSUE_PENDING_KINDS,
  AUTO_ISSUE_PENDING_STATUSES,
  AUTO_ISSUE_REVOKE_REASONS,
  AUTO_ISSUE_TRIGGERS,
} from '../api/src/fiscal/origins/auto-issue.types.js';

/*
 * F4-H2: migração 20261210001360_f4_emissao_automatica.sql (teste estático; o efeito no banco fica em
 * f4-emissao-automatica.integration.test.ts, banco descartável dz23_f4_h2).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001360_f4_emissao_automatica.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const TABLES = ['fiscal_standing_approvals', 'fiscal_standing_approval_revocations', 'fiscal_auto_issue_settings', 'fiscal_auto_issue_pendings', 'fiscal_certificate_removals'];

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}
const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
const sorted = (values: readonly string[]) => [...new Set(values)].sort();

describe('F4-H2: migração da emissão automática (estático)', () => {
  it('existe com o down/, vem depois da 001340, confere papel e dependências, sem SECURITY DEFINER', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210001340_f4_ctribnac.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_MIGRATION_ROLE:%'");
    for (const dependency of ['public.company_establishments', 'public.fiscal_documents', 'public.fiscal_certificates', 'public.accounting_event_cursors']) {
      expect(code).toContain(`'${dependency}'`);
    }
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS', () => {
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_standing_approvals_trigger_check CHECK', '\n')))).toEqual(sorted(AUTO_ISSUE_TRIGGERS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_standing_approvals_models_check CHECK', '\n    CONSTRAINT')))).toEqual(sorted(AUTO_ISSUE_MODELS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_standing_approval_revocations_reason_check CHECK', '\n')))).toEqual(sorted(AUTO_ISSUE_REVOKE_REASONS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_auto_issue_pendings_kind_check CHECK', '\n')))).toEqual(sorted(AUTO_ISSUE_PENDING_KINDS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_auto_issue_pendings_status_check CHECK', '\n')))).toEqual(sorted(AUTO_ISSUE_PENDING_STATUSES));
  });

  it('autorização, revogação e remoção de certificado são SÓ-INSERÇÃO; nada apaga; RLS forçada nas 5 tabelas', () => {
    for (const table of ['fiscal_standing_approvals', 'fiscal_standing_approval_revocations', 'fiscal_certificate_removals']) {
      expect(code).toContain(`BEFORE UPDATE OR DELETE ON public.${table} FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();`);
      expect(code).toContain(`BEFORE TRUNCATE ON public.${table} FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();`);
    }
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_standing_approvals, public.fiscal_standing_approval_revocations, public.fiscal_certificate_removals TO dz23_app;');
    expect(code).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_auto_issue_settings TO dz23_app;');
    expect(code).toContain('GRANT UPDATE (status, resolution, resolved_by, resolved_at) ON TABLE public.fiscal_auto_issue_pendings TO dz23_app;');
    for (const table of TABLES) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code).not.toMatch(new RegExp(`GRANT[^;]*DELETE[^;]*public\\.${table}`, 'u'));
    }
  });

  it('desligada por padrão; ligar exige autorização vigente do mesmo estabelecimento e escopo (gatilho)', () => {
    const settings = block(code, 'CREATE TABLE public.fiscal_auto_issue_settings (', ');\n');
    expect(settings).toContain('enabled boolean DEFAULT false NOT NULL');
    expect(settings).toContain('CONSTRAINT fiscal_auto_issue_settings_enabled_check CHECK (enabled = (standing_approval_id IS NOT NULL)');
    const guard = block(code, 'CREATE FUNCTION dz23_private.f4_auto_issue_settings_guard()', '$guard$;');
    expect(guard).toContain('fiscal_standing_approval_revocations');
    expect(guard).toContain('v_approval.establishment_id <> NEW.establishment_id');
    expect(guard).toContain('v_approval.models IS DISTINCT FROM NEW.models');
    expect(guard).toContain('v_approval.preview_hash IS DISTINCT FROM NEW.preview_hash');
    expect(guard).toContain("RAISE EXCEPTION 'FISCAL_AUTO_ISSUE_APPROVAL_MISMATCH'");
    expect(guard).toContain('NEW.enabled_at := v_approval.approved_at;');
  });

  it('pendência: uma por evento e chave, mensagem "Nota não emitida automaticamente: <motivo>", só aberta → resolvida', () => {
    expect(code).toContain('CONSTRAINT fiscal_auto_issue_pendings_event_key UNIQUE (tenant_id, company_id, event_id, dedupe_key)');
    expect(code).toContain("message LIKE 'Nota não emitida automaticamente: %'::text");
    const guard = block(code, 'CREATE FUNCTION dz23_private.f4_auto_issue_pending_guard()', '$guard$;');
    expect(guard).toContain("IF OLD.status <> 'aberta' OR NEW.status <> 'resolvida'");
  });

  it('bloco final confere RLS, políticas, privilégios, 15 gatilhos, FK e funções; down recusa com qualquer dado', () => {
    const check = block(code, 'DO $f4h2_check$', '$f4h2_check$;');
    expect(check).toContain('DZ23_F4_EMISSAO_AUTOMATICA_RLS_MISSING');
    expect(check).toContain('DZ23_F4_EMISSAO_AUTOMATICA_POLICY_MISSING');
    expect(check).toContain('DZ23_F4_EMISSAO_AUTOMATICA_PRIVILEGE');
    expect(check).toMatch(/<> 15 THEN\s+RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_TRIGGER_MISSING'/u);
    expect(check).toContain('DZ23_F4_EMISSAO_AUTOMATICA_SECURITY_DEFINER_OWNER');
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_DOWN_HAS_ROWS:%'");
    for (const table of TABLES) {
      expect(downCode).toContain(`FROM public.${table})`);
      expect(downCode).toContain(`DROP TABLE public.${table};`);
    }
    expect(downCode.indexOf('DOWN_HAS_ROWS')).toBeLessThan(downCode.indexOf('DROP TABLE'));
    expect(downCode).not.toContain('accounting_event_cursors');
  });
});
