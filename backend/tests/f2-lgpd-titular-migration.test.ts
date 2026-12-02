import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  SUBJECT_REQUEST_CHANNELS,
  SUBJECT_REQUEST_DUE_DAYS,
  SUBJECT_REQUEST_STATUSES,
  SUBJECT_REQUEST_TYPES,
} from '../api/src/privacy/subject-requests/index.js';

/*
 * F2-H3: migração 20261202001700_f2_lgpd_titular.sql (pedidos do titular, guarda legal do mínimo e
 * limpeza do rastro da pessoa anonimizada). Teste estático; o efeito no banco real (RLS por empresa,
 * protocolo único, transições, limpeza só de pessoa anonimizada e só da empresa da transação) fica em
 * privacy-subjects.integration.test.ts, banco dz23_f2_h3.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001700_f2_lgpd_titular.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

function listIn(table: string, constraint: string): string[] {
  const match = table.match(new RegExp(`CONSTRAINT ${constraint} CHECK \\(\\w+ IN \\(([^)]*)\\)\\)`, 'u'));
  expect(match, constraint).not.toBeNull();
  return match![1]!.split(',').map((value) => value.trim().replace(/'/gu, ''));
}

const TENANT = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_LGPD_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_LGPD_DEPENDENCY_MISSING'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    // Não mexe em papel, não apaga tabela, não grava dado e não altera tabela de outra tarefa.
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|INSERT INTO|ALTER TABLE public\.(?!privacy_subject_requests |privacy_retention_records )/u);
    expect(sql, 'nenhum privilégio novo nas tabelas das outras tarefas').not.toMatch(/GRANT [^;]* ON TABLE public\.(?!privacy_)/u);
  });

  it('privacy_subject_requests: colunas padrão, protocolo único por empresa, tipos, estados, canais e prazo de 15 dias', () => {
    const table = block(sql, 'CREATE TABLE public.privacy_subject_requests (', '\n);');
    for (const column of [
      'id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,',
      'tenant_id text NOT NULL,',
      'company_id text NOT NULL,',
      'protocol text NOT NULL,',
      'party_id uuid,',
      'requester_name text NOT NULL,',
      'channel text NOT NULL,',
      'type text NOT NULL,',
      "status text DEFAULT 'aberto'::text NOT NULL,",
      'opened_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,',
      'due_at timestamp with time zone NOT NULL,',
      'response text,',
      'legal_basis text,',
      'completed_at timestamp with time zone,',
      'completed_by text,',
      'idempotency_key text,',
      'created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,',
      'updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,',
      'created_by text NOT NULL,',
      'updated_by text NOT NULL,',
      'deleted_at timestamp with time zone,',
    ]) expect(table).toContain(`\n    ${column}`);
    expect(table).toContain('CONSTRAINT privacy_subject_requests_protocol_key UNIQUE (tenant_id, company_id, protocol)');
    expect(table).toContain('CONSTRAINT privacy_subject_requests_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key)');
    expect(table).toContain('CONSTRAINT privacy_subject_requests_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(table).toContain("CONSTRAINT privacy_subject_requests_protocol_check CHECK ((protocol ~ '^LGPD-[0-9]{4}-[0-9]{6}$'::text))");
    expect(table).toContain(`CONSTRAINT privacy_subject_requests_due_check CHECK ((due_at = (opened_at + '${SUBJECT_REQUEST_DUE_DAYS} days'::interval)))`);
    expect(listIn(table, 'privacy_subject_requests_type_check')).toEqual([...SUBJECT_REQUEST_TYPES]);
    expect(listIn(table, 'privacy_subject_requests_status_check')).toEqual([...SUBJECT_REQUEST_STATUSES]);
    expect(listIn(table, 'privacy_subject_requests_channel_check')).toEqual([...SUBJECT_REQUEST_CHANNELS]);
    // Pedido fechado tem resposta, quem fechou e quando; aberto não tem.
    expect(table).toContain('CONSTRAINT privacy_subject_requests_closed_check CHECK');
  });

  it('privacy_retention_records: o mínimo guardado por lei (nome e documento) por venda/título, com retenção e base legal; o app só lê e insere', () => {
    const table = block(sql, 'CREATE TABLE public.privacy_retention_records (', '\n);');
    for (const column of [
      'request_id uuid NOT NULL,',
      'party_id uuid NOT NULL,',
      'source text NOT NULL,',
      'source_id text NOT NULL,',
      'retained_name text NOT NULL,',
      'retained_document_kind text,',
      'retained_document_value text,',
      'retention_until date NOT NULL,',
      'legal_basis text NOT NULL,',
    ]) expect(table).toContain(`\n    ${column}`);
    expect(listIn(table, 'privacy_retention_records_source_check')).toEqual(['sales_document', 'receivable']);
    expect(table).toContain('CONSTRAINT privacy_retention_records_source_key UNIQUE (tenant_id, company_id, source, source_id)');
    expect(table).toContain('CONSTRAINT privacy_retention_records_request_fkey FOREIGN KEY (tenant_id, company_id, request_id) REFERENCES public.privacy_subject_requests(tenant_id, company_id, id)');
    expect(table).toContain('CONSTRAINT privacy_retention_records_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.privacy_retention_records TO dz23_app;');
    expect(sql).not.toMatch(/GRANT [^;]*(UPDATE|DELETE)[^;]* ON TABLE public\.privacy_retention_records/u);
  });

  it('RLS forçado com políticas por empresa e privilégio mínimo (pedido: UPDATE só das colunas de andamento; nada de DELETE)', () => {
    for (const table of ['privacy_subject_requests', 'privacy_retention_records']) {
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app\n  USING (${TENANT});`);
      expect(sql).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app\n  WITH CHECK (${TENANT});`);
      expect(sql).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator`);
      expect(sql).not.toContain(`${table}_app_delete`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(sql).toContain('CREATE POLICY privacy_subject_requests_app_update ON public.privacy_subject_requests FOR UPDATE TO dz23_app');
    expect(sql).not.toContain('privacy_retention_records_app_update');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.privacy_subject_requests TO dz23_app;');
    expect(sql).toContain('GRANT UPDATE (status, party_id, response, legal_basis, completed_at, completed_by, updated_at, updated_by) ON TABLE public.privacy_subject_requests TO dz23_app;');
  });

  it('guarda do pedido: chave imutável, pessoa só de vazio para preenchida, transições só para a frente, fechado é final', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.privacy_subject_request_guard()', '$guard$;');
    expect(guard).toContain("RAISE EXCEPTION 'PRIVACY_REQUEST_KEY_IMMUTABLE'");
    expect(guard).toContain("RAISE EXCEPTION 'PRIVACY_REQUEST_PARTY_IMMUTABLE'");
    expect(guard).toContain("RAISE EXCEPTION 'PRIVACY_REQUEST_CLOSED'");
    expect(guard).toContain("RAISE EXCEPTION 'PRIVACY_REQUEST_TRANSITION_INVALID'");
    expect(sql).toContain('CREATE TRIGGER trg_privacy_subject_requests_guard BEFORE UPDATE ON public.privacy_subject_requests FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_subject_request_guard();');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.privacy_subject_request_guard() FROM PUBLIC;');
  });

  it('limpeza do rastro: SECURITY DEFINER, só pessoa JÁ anonimizada da empresa da transação; apaga consultas de crédito e esvazia linhas brutas de importação', () => {
    const purge = block(sql, 'CREATE FUNCTION dz23_private.privacy_purge_party_traces(', '$purge$;');
    expect(purge).toContain('SECURITY DEFINER');
    expect(purge).toContain("SET search_path TO 'pg_catalog'");
    expect(purge).toContain("RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH'");
    expect(purge).toContain("RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED'");
    expect(purge).toContain('anonymized_at IS NOT NULL');
    expect(purge).toContain('DELETE FROM public.credit_checks');
    expect(purge).toContain('UPDATE public.data_import_rows');
    expect(purge).toContain("raw = '[]'::jsonb");
    expect(purge).toContain('normalized = NULL');
    // Toda leitura e escrita filtra pela empresa explícita (o dono passa pelo RLS).
    expect((purge.match(/tenant_id = p_tenant_id/gu) ?? []).length).toBeGreaterThanOrEqual(4);
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.privacy_purge_party_traces(text, text, uuid, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.privacy_purge_party_traces(text, text, uuid, text) TO dz23_app;');
  });

  it('conferência final falha fechada (RLS, políticas, privilégio, gatilho e funções)', () => {
    const check = block(sql, 'DO $f2_lgpd_check$', '$f2_lgpd_check$;');
    for (const code of ['DZ23_F2_LGPD_RLS_MISSING', 'DZ23_F2_LGPD_POLICY_MISSING', 'DZ23_F2_LGPD_PRIVILEGE', 'DZ23_F2_LGPD_APP_ACCESS_MISSING', 'DZ23_F2_LGPD_TRIGGER_MISSING', 'DZ23_F2_LGPD_FUNCTION_PUBLIC']) {
      expect(check).toContain(code);
    }
  });

  it('down desfaz na ordem inversa e não toca em tabela das outras tarefas', () => {
    expect(down.length).toBeGreaterThan(0);
    const order = [
      'DROP FUNCTION IF EXISTS dz23_private.privacy_purge_party_traces(text, text, uuid, text);',
      'DROP TABLE IF EXISTS public.privacy_retention_records;',
      'DROP TABLE IF EXISTS public.privacy_subject_requests;',
      'DROP FUNCTION IF EXISTS dz23_private.privacy_subject_request_guard();',
    ].map((statement) => down.indexOf(statement));
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(down).not.toMatch(/DROP TABLE IF EXISTS public\.(?!privacy_)/u);
  });
});
