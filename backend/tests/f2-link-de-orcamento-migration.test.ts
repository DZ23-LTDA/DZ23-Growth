import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-C9: migração 20261202001900_f2_link_de_orcamento.sql (link público de aprovação do orçamento e
 * registro dos envios por e-mail). Teste estático; o efeito no banco real (RLS por empresa, token só
 * como hash, função de resolução só para link ativo, guarda da decisão final) fica em
 * quote-share.integration.test.ts, banco dz23_f2_c9.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001900_f2_link_de_orcamento.sql';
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

const TENANT = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_QUOTE_LINK_DEPENDENCY_MISSING'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|INSERT INTO|ALTER TABLE public\.(?!quote_share_links |quote_share_email_sends )/u);
    expect(sql, 'nenhum privilégio novo nas tabelas das outras tarefas').not.toMatch(/GRANT [^;]* ON TABLE public\.(?!quote_share_)/u);
  });

  it('quote_share_links: colunas padrão, só o hash do token (único), decisão aprovado|recusado, máximo de 60 dias', () => {
    const table = block(sql, 'CREATE TABLE public.quote_share_links (', '\n);');
    for (const column of [
      'id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,',
      'tenant_id text NOT NULL,',
      'company_id text NOT NULL,',
      'document_id uuid NOT NULL,',
      'token_hash text NOT NULL,',
      'expires_at timestamp with time zone NOT NULL,',
      'revoked_at timestamp with time zone,',
      'viewed_at timestamp with time zone,',
      'decided_at timestamp with time zone,',
      'decision text,',
      'decision_name text,',
      'decision_comment text,',
      'decision_ip_hash text,',
      'created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,',
      'updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,',
      'created_by text NOT NULL,',
      'updated_by text NOT NULL,',
      'deleted_at timestamp with time zone,',
    ]) expect(table).toContain(`\n    ${column}`);
    expect(table, 'nenhuma coluna guarda o token em claro').not.toMatch(/\n {4}token text/u);
    expect(table).toContain('CONSTRAINT quote_share_links_token_hash_key UNIQUE (token_hash)');
    expect(table).toContain("CONSTRAINT quote_share_links_token_hash_check CHECK ((token_hash ~ '^[a-f0-9]{64}$'::text))");
    expect(table).toContain('CONSTRAINT quote_share_links_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.sales_documents(tenant_id, company_id, id)');
    expect(table).toContain("CONSTRAINT quote_share_links_decision_check CHECK (((decision IS NULL) OR (decision = ANY (ARRAY['aprovado'::text, 'recusado'::text]))))");
    expect(table).toContain("CONSTRAINT quote_share_links_expiry_check CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '60 days'::interval))))");
    expect(table).toContain('CONSTRAINT quote_share_links_decided_check CHECK');
    expect(table).toContain("decision_ip_hash ~ '^[a-f0-9]{64}$'::text");
    expect(sql).toContain('CREATE UNIQUE INDEX uq_quote_share_links_active ON public.quote_share_links USING btree (tenant_id, company_id, document_id) WHERE ((revoked_at IS NULL) AND (deleted_at IS NULL));');
  });

  it('quote_share_email_sends: e-mail só como hash, chave de envio única por empresa e quem enviou, índice por hora', () => {
    const table = block(sql, 'CREATE TABLE public.quote_share_email_sends (', '\n);');
    expect(table).toContain('\n    recipient_hash text NOT NULL,');
    expect(table).not.toMatch(/\n {4}recipient text/u);
    expect(table).toContain('CONSTRAINT quote_share_email_sends_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key)');
    expect(table).toContain('CONSTRAINT quote_share_email_sends_link_fkey FOREIGN KEY (tenant_id, company_id, link_id) REFERENCES public.quote_share_links(tenant_id, company_id, id)');
    expect(sql).toContain('CREATE INDEX idx_quote_share_email_sends_hour ON public.quote_share_email_sends USING btree (tenant_id, company_id, created_at);');
  });

  it('guarda do link: chave imutável, revogação e decisão só uma vez, decidido é final', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.quote_share_link_guard()', '$guard$;');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    for (const code of ['QUOTE_LINK_KEY_IMMUTABLE', 'QUOTE_LINK_REVOKED_FINAL', 'QUOTE_LINK_DECISION_FINAL', 'QUOTE_LINK_VIEW_FINAL']) expect(guard).toContain(code);
    expect(sql).toContain('CREATE TRIGGER trg_quote_share_links_guard BEFORE UPDATE ON public.quote_share_links FOR EACH ROW EXECUTE FUNCTION dz23_private.quote_share_link_guard();');
  });

  it('resolução pelo hash: SECURITY DEFINER, search_path fixo, só link ativo, devolve só a empresa; só o app executa', () => {
    const resolve = block(sql, 'CREATE FUNCTION dz23_private.quote_share_link_scope(p_token_hash text)', '$resolve$;');
    expect(resolve).toContain('SECURITY DEFINER');
    expect(resolve).toContain("SET search_path TO 'pg_catalog'");
    expect(resolve).toContain('RETURNS TABLE(tenant_id text, company_id text)');
    expect(resolve).toContain('l.revoked_at IS NULL');
    expect(resolve).toContain('l.deleted_at IS NULL');
    expect(resolve).toContain('l.expires_at > pg_catalog.now()');
    expect(resolve).toContain("p_token_hash ~ '^[a-f0-9]{64}$'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.quote_share_link_scope(text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.quote_share_link_scope(text) TO dz23_app;');
  });

  it('RLS forçado com as políticas por empresa e privilégio mínimo (sem DELETE nem TRUNCATE; UPDATE só do andamento)', () => {
    for (const table of ['quote_share_links', 'quote_share_email_sends']) {
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app\n  USING (${TENANT});`);
      expect(sql).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app\n  WITH CHECK (${TENANT});`);
      expect(sql).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator\n  USING (true) WITH CHECK (true);`);
      expect(sql).not.toContain(`${table}_app_delete`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    expect(sql).toContain(`CREATE POLICY quote_share_links_app_update ON public.quote_share_links FOR UPDATE TO dz23_app\n  USING (${TENANT})\n  WITH CHECK (${TENANT});`);
    expect(sql).toContain('GRANT UPDATE (revoked_at, viewed_at, decided_at, decision, decision_name, decision_comment, decision_ip_hash, updated_at, updated_by) ON TABLE public.quote_share_links TO dz23_app;');
    expect(sql).not.toMatch(/GRANT [^;]*(DELETE|TRUNCATE)[^;]* TO dz23_app/u);
  });

  it('conferência final falha fechada (RLS, políticas, privilégio, gatilho, funções sem PUBLIC)', () => {
    const check = block(sql, 'DO $f2_quote_link_check$', '$f2_quote_link_check$;');
    for (const code of ['DZ23_F2_QUOTE_LINK_RLS_MISSING', 'DZ23_F2_QUOTE_LINK_POLICY_MISSING', 'DZ23_F2_QUOTE_LINK_PRIVILEGE', 'DZ23_F2_QUOTE_LINK_TRIGGER_MISSING', 'DZ23_F2_QUOTE_LINK_FUNCTION_PUBLIC', 'DZ23_F2_QUOTE_LINK_APP_ACCESS_MISSING']) {
      expect(check).toContain(code);
    }
  });

  it('down/ desfaz na ordem inversa, como migrador', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    const order = ['DROP FUNCTION IF EXISTS dz23_private.quote_share_link_scope(text);', 'DROP TABLE IF EXISTS public.quote_share_email_sends;', 'DROP TABLE IF EXISTS public.quote_share_links;', 'DROP FUNCTION IF EXISTS dz23_private.quote_share_link_guard();'];
    const positions = order.map((statement) => down.indexOf(statement));
    expect(positions.every((position) => position > -1), JSON.stringify(positions)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });
});
