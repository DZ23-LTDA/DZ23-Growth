import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CRM_LOST_REASON_REMOVED } from '../shared/src/privacy-anonymization.js';

/*
 * F2-FIX12: migração 20261202002900_f2_lgpd_historico_etapas.sql — a anonimização do titular troca o
 * motivo livre do histórico de etapas (crm_stage_history.reason, só-inserção) por "Motivo removido
 * (LGPD)". A exceção ao gatilho só-inserção vale só para a função da anonimização. Teste estático; o
 * efeito no banco real fica em privacy-subjects.integration.test.ts (dz23_f2_fix12).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202002900_f2_lgpd_historico_etapas.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const migration = read(new URL(name, scriptsDir));
/** Só o código (sem as linhas de comentário), para as proibições. */
const code = migration.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const down = read(new URL(`down/${name}`, scriptsDir));
const repository = read(new URL('../api/src/privacy/subject-requests/subject-requests.repository.ts', import.meta.url));
const GUC = 'dz23.privacy_stage_history_redaction';

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe(`migração ${name}`, () => {
  it('existe, roda como migrador, com lock_timeout curto, search_path vazio e sem BEGIN/COMMIT', () => {
    expect(migration.length).toBeGreaterThan(0);
    expect(migration).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(migration).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(migration).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(migration).toContain('DZ23_F2_LGPD_HISTORICO_MIGRATION_ROLE');
    expect(code).not.toMatch(/\bBEGIN;|\bCOMMIT;/u);
  });

  it('função SECURITY DEFINER no padrão da FIX10: empresa da transação e pessoa anonimizada antes de tocar no histórico; liga e desliga a chave local', () => {
    const fn = block(migration, 'CREATE FUNCTION dz23_private.privacy_redact_stage_history(', '$redact$;');
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain("pg_catalog.current_setting('dz23.tenant_id', true)");
    expect(fn).toContain("pg_catalog.current_setting('dz23.company_id', true)");
    expect(fn).toContain('PRIVACY_PURGE_SCOPE_MISMATCH');
    expect(fn).toContain('p.anonymized_at IS NOT NULL');
    expect(fn).toContain('PRIVACY_PARTY_NOT_ANONYMIZED');
    expect(fn.indexOf('PRIVACY_PARTY_NOT_ANONYMIZED')).toBeLessThan(fn.indexOf('UPDATE public.crm_stage_history'));
    expect(fn).toContain(`'${CRM_LOST_REASON_REMOVED}'`);
    expect(fn).toContain('h.tenant_id = p_tenant_id AND h.company_id = p_company_id');
    // A chave local da transação (is_local = true) liga só em volta do UPDATE e volta a vazio.
    expect(fn).toContain(`pg_catalog.set_config('${GUC}', 'on', true)`);
    expect(fn).toContain(`pg_catalog.set_config('${GUC}', '', true)`);
    expect(fn.indexOf(`'${GUC}', 'on', true`)).toBeLessThan(fn.indexOf('UPDATE public.crm_stage_history'));
    expect(fn.lastIndexOf(`'${GUC}', '', true`)).toBeGreaterThan(fn.indexOf('UPDATE public.crm_stage_history'));
    expect(fn).not.toMatch(/DELETE FROM public\.crm_stage_history/u);
    expect(migration).toContain('ALTER FUNCTION dz23_private.privacy_redact_stage_history(text, text, uuid, text[]) OWNER TO dz23_migrator;');
    expect(migration).toContain('REVOKE ALL ON FUNCTION dz23_private.privacy_redact_stage_history(text, text, uuid, text[]) FROM PUBLIC;');
    expect(migration).toContain('GRANT EXECUTE ON FUNCTION dz23_private.privacy_redact_stage_history(text, text, uuid, text[]) TO dz23_app;');
  });

  it('o gatilho só-inserção continua o reject_audit_mutation, recusando tudo, menos quando o dono E a chave local estão juntos (falha fechada)', () => {
    expect(code).toContain('DROP TRIGGER trg_crm_stage_history_append_only ON public.crm_stage_history;');
    const trigger = block(code, 'CREATE TRIGGER trg_crm_stage_history_append_only', ';');
    expect(trigger).toContain('BEFORE DELETE OR UPDATE ON public.crm_stage_history FOR EACH ROW');
    // NULL na condição pula o gatilho: por isso IS DISTINCT FROM (chave nunca ligada = recusa).
    expect(trigger).toContain(`WHEN ((CURRENT_USER <> 'dz23_migrator'::name) OR (pg_catalog.current_setting('${GUC}'::text, true) IS DISTINCT FROM 'on'::text))`);
    expect(trigger).toContain('EXECUTE FUNCTION dz23_private.reject_audit_mutation()');
    // Não mexe na função compartilhada por ~25 tabelas nem no gatilho de TRUNCATE; não desliga gatilho; sem privilégio novo de tabela.
    expect(code).not.toMatch(/FUNCTION dz23_private\.reject_audit_mutation\(\)\s+RETURNS/u);
    expect(code).not.toMatch(/(DROP|CREATE|ALTER) TRIGGER trg_crm_stage_history_no_truncate/u);
    expect(code).not.toMatch(/DISABLE TRIGGER|session_replication_role/u);
    expect(code).not.toMatch(/GRANT [A-Z, ]+ ON TABLE/u);
  });

  it('guarda da exceção: com a chave ligada, DELETE é recusado e o UPDATE só troca reason pelo texto de removido, em oportunidade de pessoa anonimizada', () => {
    const guard = block(migration, 'CREATE FUNCTION dz23_private.crm_stage_history_redaction_guard()', '$guard$;');
    expect(guard).toContain("TG_OP = 'DELETE'");
    expect(guard).toContain('DZ23_AUDIT_APPEND_ONLY');
    expect(guard).toContain("(pg_catalog.to_jsonb(NEW) - 'reason') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'reason')");
    expect(guard).toContain(`NEW.reason IS DISTINCT FROM '${CRM_LOST_REASON_REMOVED}'`);
    expect(guard).toContain('p.anonymized_at IS NOT NULL');
    expect(guard).not.toContain('SECURITY DEFINER');
    expect(code).toContain('CREATE TRIGGER trg_crm_stage_history_privacy_redaction BEFORE DELETE OR UPDATE ON public.crm_stage_history FOR EACH ROW EXECUTE FUNCTION dz23_private.crm_stage_history_redaction_guard();');
    const check = block(migration, 'DO $f2_lgpd_historico_check$', '$f2_lgpd_historico_check$;');
    expect(check).toContain("'dz23_scheduler'");
    expect(check).toContain("'dz23_omnichannel_worker'");
    expect(check).toContain('prosecdef');
    expect(check).toContain("'public.crm_stage_history', 'UPDATE'");
  });

  it('down/ volta o gatilho original (sem condição) e remove a guarda e as funções; o motivo já trocado não volta', () => {
    expect(down).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(down).toContain('CREATE TRIGGER trg_crm_stage_history_append_only BEFORE DELETE OR UPDATE ON public.crm_stage_history FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();');
    expect(down).toContain('DROP TRIGGER IF EXISTS trg_crm_stage_history_privacy_redaction ON public.crm_stage_history;');
    expect(down).toContain('DROP FUNCTION IF EXISTS dz23_private.crm_stage_history_redaction_guard();');
    expect(down).toContain('DROP FUNCTION IF EXISTS dz23_private.privacy_redact_stage_history(text, text, uuid, text[]);');
    expect(down).not.toMatch(/\bUPDATE public|DELETE FROM|INSERT INTO/u);
  });

  it('a anonimização chama a função na transação, com os motivos que ficam (lista única do shared)', () => {
    const anonymize = block(repository, 'async anonymize(tx: DatabaseTransaction', '\n  }\n}');
    expect(anonymize).toContain('dz23_private.privacy_redact_stage_history(');
    expect(anonymize).toContain('KEPT_LOST_REASONS_LIST');
    expect(repository).not.toContain('NÃO é limpo aqui');
  });
});
