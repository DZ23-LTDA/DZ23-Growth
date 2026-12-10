import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-AE: a migração 20261203001770 (texto). O comportamento no Postgres está em
 * f3-accounting-events.integration.test.ts (banco descartável dz23_f3_ae).
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001770_f3_eventos_contabeis.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));

describe(`F3-AE: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_MIGRATION_ROLE");
    expect(sql).toContain('DZ23_F3_EVENTOS_CONTABEIS_DEPENDENCY_MISSING');
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/mu);
    expect(sql).not.toMatch(/LOCK TABLE/u);
  });

  it('accounting_events: só inserção, idempotência pela origem, FK composta do estorno, um estorno por evento, centavos bigint, sem conta contábil', () => {
    expect(sql).toContain('CONSTRAINT accounting_events_source_key UNIQUE (tenant_id, company_id, source_domain, source_event_id)');
    expect(sql).toContain('CONSTRAINT accounting_events_reversal_fkey FOREIGN KEY (tenant_id, company_id, reversal_of) REFERENCES public.accounting_events(tenant_id, company_id, id)');
    expect(sql).toContain('CREATE UNIQUE INDEX accounting_events_one_reversal_key ON public.accounting_events USING btree (tenant_id, company_id, reversal_of) WHERE (reversal_of IS NOT NULL);');
    expect(sql).toMatch(/total_cents bigint NOT NULL/u);
    expect(sql).toContain('CREATE TRIGGER trg_accounting_events_append_only BEFORE UPDATE OR DELETE ON public.accounting_events FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();');
    expect(sql).toContain('CREATE TRIGGER trg_accounting_events_no_truncate BEFORE TRUNCATE ON public.accounting_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();');
    const table = sql.slice(sql.indexOf('CREATE TABLE public.accounting_events ('), sql.indexOf('CREATE TABLE public.accounting_event_cursors'));
    // F3-FIX8 (B): o recorte precisa ser a tabela (marcador sumido → recorte vazio → a ausência passaria no vazio).
    expect(table.startsWith('CREATE TABLE public.accounting_events (')).toBe(true);
    expect(table).toContain('total_cents bigint NOT NULL');
    expect(table).toContain('accounting_events_source_key');
    expect(table).not.toMatch(/debit|credit|debito|credito|chart_of_accounts|plano_de_contas|account_code/iu);
  });

  it('RLS forçado, políticas pela empresa da transação, dz23_app só SELECT e INSERT (sem UPDATE/DELETE)', () => {
    for (const table of ['accounting_events', 'accounting_event_cursors']) {
      expect(sql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    for (const policy of ['app_select', 'app_insert', 'migrator']) expect(sql).toContain(`CREATE POLICY accounting_events_${policy}`);
    expect(sql).not.toContain('CREATE POLICY accounting_events_app_update');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.accounting_events TO dz23_app;');
    expect(sql).not.toMatch(/GRANT[^;]*(UPDATE|DELETE)[^;]*ON TABLE public\.accounting_events TO/u);
    expect(sql).toContain('GRANT UPDATE (last_seq, updated_at) ON TABLE public.accounting_event_cursors TO dz23_app;');
  });

  it('gatilho de conferência: payload = colunas, total = Σ linhas, chaves só do contrato, SHA-256 do texto canônico, estorno não se estorna', () => {
    const check = sql.slice(sql.indexOf('CREATE FUNCTION dz23_private.accounting_event_check()'), sql.indexOf('$check$;'));
    expect(check).toContain("SET search_path TO 'pg_catalog'");
    expect(check).not.toContain('SECURITY DEFINER');
    expect(check).toContain("pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_payload::text, 'UTF8')), 'hex')");
    expect(check).not.toContain('deterministic_uuid'); // dz23_app não tem EXECUTE nela; o id é conferido no TypeScript
    expect(check).toContain("HINT = 'DZ23_ACCOUNTING_EVENT_REVERSAL_OF_REVERSAL'");
    expect(check).toContain('Total do evento diferente da soma das linhas.');
    expect(check).toContain('Campo fora do contrato do evento contábil');
  });

  it('preenchimento: função SECURITY INVOKER só do migrador, idempotente, rodada para toda empresa; bloco final confere RLS, funções e o razão', () => {
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.f3_accounting_events_backfill\(p_tenant_id text, p_company_id text\) RETURNS integer\s+LANGUAGE plpgsql\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f3_accounting_events_backfill(text, text) TO dz23_migrator;');
    expect(sql).toContain('ON CONFLICT ON CONSTRAINT accounting_events_source_key DO NOTHING;');
    expect(sql).toContain('PERFORM dz23_private.f3_accounting_events_backfill(v_scope.tenant_id, v_scope.company_id);');
    expect(sql).not.toMatch(/SECURITY DEFINER\n/u);
    const check = sql.slice(sql.indexOf('DO $f3ae_check$'));
    for (const code of ['DZ23_F3_EVENTOS_CONTABEIS_RLS_MISSING', 'DZ23_F3_EVENTOS_CONTABEIS_POLICY_MISSING', 'DZ23_F3_EVENTOS_CONTABEIS_PRIVILEGE',
      'DZ23_F3_EVENTOS_CONTABEIS_TRIGGER_MISSING', 'DZ23_F3_EVENTOS_CONTABEIS_FUNCTION_UNSAFE', 'DZ23_F3_EVENTOS_CONTABEIS_FUNCTION_PUBLIC',
      'DZ23_F3_EVENTOS_CONTABEIS_SECURITY_DEFINER_OWNER', 'DZ23_F3_EVENTOS_CONTABEIS_BACKFILL_MISSING', 'DZ23_F3_EVENTOS_CONTABEIS_LEDGER_MISMATCH']) {
      expect(check).toContain(code);
    }
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
  });

  it('down: só como migrador; recusa com evento ou cursor gravado (PERFORM … IF FOUND); apaga só o que a 001770 criou', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('PERFORM 1 FROM public.accounting_events LIMIT 1;');
    expect(down).toContain('PERFORM 1 FROM public.accounting_event_cursors LIMIT 1;');
    expect(down.match(/IF FOUND THEN/gu)).toHaveLength(2);
    expect(down).toContain('DZ23_F3_EVENTOS_CONTABEIS_DOWN_NOT_EMPTY');
    for (const dropped of ['DROP TABLE public.accounting_events;', 'DROP TABLE public.accounting_event_cursors;', 'DROP FUNCTION dz23_private.accounting_event_check();',
      'DROP FUNCTION dz23_private.f3_accounting_events_backfill(text, text);']) expect(down).toContain(dropped);
    expect(down).not.toMatch(/fin_reject_mutation\(\);\s*$/mu);
    expect(down).not.toMatch(/DROP FUNCTION dz23_private\.fin_reject_mutation/u);
  });
});
