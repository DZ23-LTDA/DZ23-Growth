import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-E8: a migração 20261203001400 (texto). O comportamento no Postgres está em
 * payment-batches.integration.test.ts (banco descartável dz23_f3_e8).
 *   - quatro tabelas no bloco padrão da F3 (RLS forçado, políticas por empresa, FK compostas, privilégio
 *     mínimo sem DELETE/TRUNCATE, UPDATE só nas colunas de andamento);
 *   - aprovações só inserção (gatilho recusa UPDATE/DELETE/TRUNCATE até para o dono);
 *   - a parcela só em UM item ativo (lote não cancelado/recusado; item não falhou);
 *   - guarda no banco: quem montou não aprova, aprovação vale só para a revisão e o hash atuais, lote só
 *     fica aprovado/enviado com as aprovações da alçada, item só vai ao parceiro com o lote enviado;
 *   - função de dono SECURITY DEFINER (find_batch_payment_owner) para a rota do webhook (E5);
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001400_f3_lotes_e_alcadas.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

const TABLES = ['fin_approval_policies', 'fin_payment_batches', 'fin_payment_batch_items', 'fin_payment_approvals'] as const;

describe(`F3-E8: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_LOTES_MIGRATION_ROLE");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_settlements') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('tabelas: colunas padrão, dinheiro em centavos bigint, FK compostas e únicos', () => {
    const policies = block(sql, 'CREATE TABLE public.fin_approval_policies (', '\n);');
    for (const column of ['tenant_id text NOT NULL', 'company_id text NOT NULL', 'min_cents bigint NOT NULL', 'max_cents bigint', 'required_approvals integer NOT NULL',
      'active boolean DEFAULT true NOT NULL', 'created_by text NOT NULL', 'updated_by text']) expect(policies, column).toContain(column);
    expect(policies).toContain('required_approvals BETWEEN 1 AND 3');

    const batches = block(sql, 'CREATE TABLE public.fin_payment_batches (', '\n);');
    for (const column of ['number integer NOT NULL', 'bank_account_id uuid NOT NULL', 'scheduled_for date NOT NULL', "status text DEFAULT 'rascunho'::text NOT NULL",
      'total_cents bigint NOT NULL', 'items_hash text NOT NULL', 'revision integer DEFAULT 1 NOT NULL', 'required_approvals integer NOT NULL',
      'items_updated_by text NOT NULL', 'idempotency_key text NOT NULL', 'created_by text NOT NULL']) expect(batches, column).toContain(column);
    expect(batches).toContain('CONSTRAINT fin_payment_batches_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(batches).toContain('CONSTRAINT fin_payment_batches_number_key UNIQUE (tenant_id, company_id, number)');
    expect(batches).toContain('CONSTRAINT fin_payment_batches_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key)');
    expect(batches).toContain('FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id)');
    expect(batches).toContain("status = ANY (ARRAY['rascunho'::text, 'aguardando_aprovacao'::text, 'aprovado'::text, 'enviado'::text, 'concluido'::text, 'parcial'::text, 'recusado'::text, 'cancelado'::text, 'interrompido'::text])");
    expect(batches).toContain("items_hash ~ '^[0-9a-f]{64}$'::text");

    const items = block(sql, 'CREATE TABLE public.fin_payment_batch_items (', '\n);');
    for (const column of ['batch_id uuid NOT NULL', 'line integer NOT NULL', 'installment_id uuid NOT NULL', 'amount_cents bigint NOT NULL', 'method text NOT NULL',
      'target text NOT NULL', "status text DEFAULT 'pendente'::text NOT NULL", 'active boolean DEFAULT true NOT NULL', 'provider_payment_id text',
      'attempted_at timestamp with time zone', 'settlement_id uuid']) expect(items, column).toContain(column);
    expect(items).toContain('CONSTRAINT fin_payment_batch_items_line_key UNIQUE (tenant_id, company_id, batch_id, line)');
    expect(items).toContain('CONSTRAINT fin_payment_batch_items_provider_payment_key UNIQUE (provider, provider_payment_id)');
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES public.fin_payment_batches(tenant_id, company_id, id)');
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id)');
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, settlement_id) REFERENCES public.fin_settlements(tenant_id, company_id, id)');
    expect(items).toContain("method = ANY (ARRAY['boleto'::text, 'pix_chave'::text])");
    expect(items).toContain("status = ANY (ARRAY['pendente'::text, 'enviando'::text, 'agendado'::text, 'pago'::text, 'falhou'::text, 'cancelado'::text, 'verificar'::text])");
    expect(items).toContain('amount_cents BETWEEN 1 AND 9007199254740991');

    const approvals = block(sql, 'CREATE TABLE public.fin_payment_approvals (', '\n);');
    expect(approvals).toContain('PRIMARY KEY (tenant_id, company_id, batch_id, revision, approver_id)');
    expect(approvals).toContain("decision = ANY (ARRAY['aprovado'::text, 'recusado'::text])");
    expect(approvals).toContain('FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES public.fin_payment_batches(tenant_id, company_id, id)');
  });

  it('a parcela só em um item ativo (índice único parcial)', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX fin_payment_batch_items_one_active_per_installment ON public.fin_payment_batch_items USING btree (tenant_id, company_id, installment_id) WHERE active;');
  });

  it('RLS ligado e forçado com políticas por empresa em todas as tabelas; aprovações sem UPDATE', () => {
    for (const table of TABLES) {
      expect(sql, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app`);
      expect(sql, table).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app`);
      expect(sql, table).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).not.toContain(`CREATE POLICY ${table}_app_delete`);
    }
    expect(sql).not.toContain('CREATE POLICY fin_payment_approvals_app_update');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.fin_payment_approvals TO dz23_app;');
    expect(sql).not.toMatch(/GRANT[^;]*(DELETE|TRUNCATE)[^;]*TO dz23_app/u);
  });

  it('gatilhos de guarda: só inserção das aprovações, quem montou não aprova, alçada conferida pelo banco', () => {
    expect(sql).toContain('CREATE TRIGGER trg_fin_payment_approvals_append_only BEFORE UPDATE OR DELETE ON public.fin_payment_approvals');
    expect(sql).toContain('CREATE TRIGGER trg_fin_payment_approvals_no_truncate BEFORE TRUNCATE ON public.fin_payment_approvals');
    expect(sql).toContain("'PAYMENT_APPROVER_IS_CREATOR'");
    expect(sql).toContain("'PAYMENT_APPROVAL_STALE'");
    expect(sql).toContain("'PAYMENT_BATCH_APPROVALS_MISSING'");
    expect(sql).toContain("'PAYMENT_BATCH_ITEM_TRANSITION'");
    expect(sql).toContain("'PAYMENT_BATCH_NOT_SENT'");
    expect(sql).toContain("'PAYMENT_APPROVAL_POLICY_OVERLAP'");
    expect(sql).toContain("'PAYMENT_BATCH_REQUIRED_APPROVALS'");
  });

  it('função de dono do pagamento: SECURITY DEFINER, dono dz23_migrator, search_path fixo, só dz23_app executa', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.find_batch_payment_owner(p_provider text, p_provider_payment_id text)', '$owner$;');
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain('RETURNS TABLE(tenant_id text, company_id text)');
    expect(sql).toContain('ALTER FUNCTION dz23_private.find_batch_payment_owner(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.find_batch_payment_owner(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.find_batch_payment_owner(text, text) TO dz23_app;');
  });

  it('bloco final confere RLS, privilégios, gatilhos, funções e o dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3e8_check$', '$f3e8_check$;');
    expect(check).toContain('DZ23_F3_LOTES_RLS_MISSING');
    expect(check).toContain('DZ23_F3_LOTES_POLICY_MISSING');
    expect(check).toContain('DZ23_F3_LOTES_PRIVILEGE');
    expect(check).toContain('DZ23_F3_LOTES_TRIGGER_MISSING');
    expect(check).toContain('DZ23_F3_LOTES_FUNCTION_UNSAFE');
    expect(check).toContain('DZ23_F3_LOTES_FUNCTION_PUBLIC');
    expect(check).toContain('DZ23_F3_LOTES_SECURITY_DEFINER_OWNER');
    expect(check).toContain("n.nspname IN ('public', 'dz23_private', 'dz23_api')");
  });

  it('down: apaga tabelas e funções na ordem certa, só o que a migração criou', () => {
    expect(down.length).toBeGreaterThan(0);
    for (const table of TABLES) expect(down, table).toContain(`DROP TABLE IF EXISTS public.${table}`);
    expect(down.indexOf('fin_payment_approvals')).toBeLessThan(down.indexOf('DROP TABLE IF EXISTS public.fin_payment_batches;'));
    expect(down.indexOf('DROP TABLE IF EXISTS public.fin_payment_batch_items')).toBeLessThan(down.indexOf('DROP TABLE IF EXISTS public.fin_payment_batches;'));
    expect(down).toContain('DROP FUNCTION IF EXISTS dz23_private.find_batch_payment_owner(text, text);');
    expect(down).not.toMatch(/DROP TABLE IF EXISTS public\.fin_(installments|settlements|charges|bank_accounts)/u);
  });
});

describe('F3-E8 (integrador da onda 5): consultas dos gatilhos no padrão PERFORM/IF FOUND', () => {
  it('nenhum IF [NOT] EXISTS (SELECT 1 FROM public.…) — nem quebrado em linhas — nos gatilhos da 001400', () => {
    // A regra da F0-E1b (e1-mobile-tables-migration) só enxerga a forma numa linha; a consulta de tempo de
    // execução dos gatilhos usa PERFORM 1 …; IF FOUND, o mesmo padrão da 000700 e da 000900.
    const oneLine = sql.replace(/\s+/gu, ' ');
    expect(oneLine).not.toMatch(/IF (?:NOT )?EXISTS \( ?SELECT 1 FROM public\./u);
    expect(oneLine).toContain('PERFORM 1 FROM public.fin_approval_policies AS p');
    expect(oneLine).toContain('PERFORM 1 FROM public.fin_payment_approvals AS a');
  });
});
