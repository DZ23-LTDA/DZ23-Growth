import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * FIX-PEND-88 (estático): migração 20261222000200_f6_expurgo_midia_os.sql — guarda de 5 anos do traço e das fotos da OS e o
 * expurgo ao fim do prazo. Sem tabela nova: service_order_attachments ganha purged_at/purged_by e object_key aceita nulo só
 * junto com purged_at; o gatilho do anexo ganha UMA exceção (função de expurgo do migrador com a chave local ligada); a regra do
 * prazo fica numa função interna (fuso da empresa, +5 anos, trava de processo); duas SECURITY DEFINER com EXECUTE só para o
 * dz23_app; conferência final de RLS, privilégios, dono, proconfig e ACL. O down/ recusa fora de transação e com referência apagada.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const NAME = '20261222000200_f6_expurgo_midia_os.sql';
const up = read(new URL(NAME, scripts));
const down = read(new URL(`down/${NAME}`, scripts));
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('FIX-PEND-88: migração 20261222000200 (expurgo da mídia da OS ao fim da guarda)', () => {
  it('existe com o par down/ e o bloco padrão (lock_timeout, papel dz23_migrator, search_path vazio e de volta ao padrão)', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(up.indexOf("RAISE EXCEPTION 'DZ23_F6_EXPURGO_MIDIA_OS_MIGRATION_ROLE:%'")).toBeLessThan(up.indexOf('ALTER TABLE public.service_order_attachments'));
    expect(code(up)).not.toMatch(/CREATE TABLE|DROP TABLE|DELETE FROM|TRUNCATE/u);
  });

  it('referência apagada: purged_at/purged_by e object_key nulo SÓ junto com purged_at (CHECK refeito)', () => {
    const body = code(up);
    expect(body).toContain('ADD COLUMN purged_at timestamp with time zone');
    expect(body).toContain('ADD COLUMN purged_by text');
    expect(body).toContain('ALTER COLUMN object_key DROP NOT NULL');
    expect(body).toContain('DROP CONSTRAINT service_order_attachments_object_check');
    expect(body).toMatch(/OR \(\(object_key IS NULL\) AND \(purged_at IS NOT NULL\)\)/u);
    expect(body).toMatch(/\(object_key IS NOT NULL\) AND \(purged_at IS NULL\)/u);
    expect(body).toContain('service_order_attachments_purged_check CHECK (((purged_at IS NULL) = (purged_by IS NULL))');
  });

  it('gatilho do anexo: a exceção só para o migrador com a chave local, só object_key → nulo; o resto recusa purged_*', () => {
    const guard = up.slice(up.indexOf('CREATE OR REPLACE FUNCTION dz23_private.f5_service_order_attachment_guard()'), up.indexOf('$attachment$;'));
    expect(guard).toContain("CURRENT_USER = 'dz23_migrator'");
    expect(guard).toContain("pg_catalog.current_setting('dz23.f6_os_media_purge', true), '') = 'on'");
    expect(guard).toContain("(pg_catalog.to_jsonb(NEW) - ARRAY['object_key', 'purged_at', 'purged_by']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['object_key', 'purged_at', 'purged_by'])");
    expect(guard).toContain('NEW.purged_at IS DISTINCT FROM OLD.purged_at OR NEW.purged_by IS DISTINCT FROM OLD.purged_by');
    expect(guard).toContain('OR NEW.purged_at IS NOT NULL OR NEW.purged_by IS NOT NULL');
    // O DELETE continua recusado (guarda) e o texto da 000350 continua lá.
    expect(guard).toContain("RAISE EXCEPTION 'DOCUMENT_UNDER_LEGAL_RETENTION' USING ERRCODE = '42501'");
    expect(guard).toContain("RAISE EXCEPTION 'SERVICE_ORDER_ATTACHMENT_IMMUTABLE'");
  });

  it('a regra do prazo: fechamento = última passagem para concluída/faturada/cancelada, data no fuso da empresa + 5 anos, trava de processo', () => {
    const rule = up.slice(up.indexOf('CREATE FUNCTION dz23_private.f6_service_order_media_candidates'), up.indexOf('$candidates$;'));
    expect(rule).toContain("e.to_status = ANY (ARRAY['concluida', 'faturada', 'cancelada'])");
    expect(rule).toContain("o.status = ANY (ARRAY['concluida', 'faturada', 'cancelada'])");
    expect(rule).toContain('pg_catalog.max(e.occurred_at) AS closed_at');
    expect(rule).toContain('SELECT c.timezone AS tz FROM public.companies AS c');
    expect(rule).toContain('((closed.closed_at AT TIME ZONE zone.tz)::date + pg_catalog.make_interval(years => 5))::date <= p_today');
    expect(rule).toContain('h.party_id = closed.customer_party_id AND h.released_at IS NULL');
    expect(rule).toContain('a.purged_at IS NULL');
    expect(rule).not.toContain('SECURITY DEFINER');
  });

  it('funções: SECURITY DEFINER só nas três que conferem escopo; EXECUTE só due/purge para o dz23_app; nada para PUBLIC', () => {
    const body = code(up);
    expect(body.split('SECURITY DEFINER')).toHaveLength(4);
    for (const fn of ['f6_service_order_media_candidates(text, text, date)', 'f6_service_order_media_assert(text, text, date)',
      'f6_service_order_media_due(text, text, date, integer)', 'f6_service_order_media_purge(text, text, uuid, date, text)']) {
      expect(body).toContain(`ALTER FUNCTION dz23_private.${fn} OWNER TO dz23_migrator;`);
      expect(body).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn} FROM PUBLIC;`);
    }
    expect([...body.matchAll(/GRANT EXECUTE ON FUNCTION dz23_private\.(\w+)\([^)]*\) TO (\w+);/gu)].map((m) => `${m[1]}>${m[2]}`)).toEqual([
      'f6_service_order_media_due>dz23_app', 'f6_service_order_media_purge>dz23_app',
    ]);
    expect(body).not.toMatch(/GRANT (UPDATE|DELETE|INSERT)/u);
    expect(body.split("SET search_path TO 'pg_catalog'")).toHaveLength(6);
    // Escopo da transação e "hoje" que não passa do hoje real da empresa.
    expect(body).toContain("p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)");
    expect(body).toContain("p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true)");
    expect(body).toContain('IF p_today > (pg_catalog.now() AT TIME ZONE v_tz)::date THEN');
    expect(body).toContain("PERFORM pg_catalog.set_config('dz23.f6_os_media_purge', 'on', true);");
    expect(body).toContain("PERFORM pg_catalog.set_config('dz23.f6_os_media_purge', '', true);");
  });

  it('conferência final falha fechada: RLS, privilégios do app, dono, proconfig, SECURITY DEFINER, ACL e o gatilho', () => {
    const check = up.slice(up.indexOf('DO $f6expurgoos_check$'));
    for (const label of ['rls', 'privilegios', 'funcao:%', 'funcoes', 'gatilho']) expect(check).toContain(`DZ23_F6_EXPURGO_MIDIA_OS_CHECK:${label}`);
    expect(check).toContain("has_column_privilege('dz23_app', 'public.service_order_attachments', 'object_key', 'UPDATE')");
    expect(check).toContain("has_table_privilege('dz23_app', 'public.service_order_attachments', 'DELETE')");
  });

  it('down/: recusa fora de transação e com referência apagada; desfaz tudo no MESMO bloco DO', () => {
    expect(down).toContain("SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);");
    expect(down).toContain('DZ23_F6_EXPURGO_MIDIA_OS_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F6_EXPURGO_MIDIA_OS_DOWN_HAS_PURGED');
    expect(down.indexOf('DZ23_F6_EXPURGO_MIDIA_OS_DOWN_HAS_PURGED')).toBeLessThan(down.indexOf('DROP FUNCTION'));
    for (const fn of ['f6_service_order_media_purge', 'f6_service_order_media_due', 'f6_service_order_media_assert', 'f6_service_order_media_candidates']) {
      expect(down).toContain(`DROP FUNCTION dz23_private.${fn}(`);
    }
    expect(down).toContain('ALTER COLUMN object_key SET NOT NULL');
    expect(down).toContain('DROP COLUMN purged_at');
    expect(down).toContain('DROP COLUMN purged_by');
    // Só um bloco DO (guarda e mudanças juntas) e o gatilho volta sem a exceção.
    expect(down.match(/^DO \$/gmu)).toHaveLength(1);
    const restored = down.slice(down.indexOf('$guard_sql$'), down.lastIndexOf('$guard_sql$'));
    expect(restored).not.toContain('dz23.f6_os_media_purge');
    expect(restored).not.toContain('purged_at');
  });
});
