import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-D6: a migração 20261203001500 (texto). O comportamento no Postgres está em dda.integration.test.ts
 * (banco descartável dz23_f3_d6).
 *   - fin_dda_boletos no bloco padrão da F3 (RLS forçado, políticas por empresa, FK compostas para a parcela
 *     e para a pessoa, privilégio mínimo sem DELETE/TRUNCATE, UPDATE só nas colunas de decisão);
 *   - o mesmo boleto do parceiro uma vez por empresa (sincronizar de novo não duplica) e a parcela ligada a
 *     UM boleto só;
 *   - guarda no banco: dados do boleto imutáveis, transições novo → lançado|vinculado|ignorado → pago, linha
 *     inválida não liga, parcela ligada é a pagar e tem o mesmo valor aberto;
 *   - consultas do gatilho no padrão PERFORM/IF FOUND (sem IF EXISTS (SELECT 1 FROM public.…));
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001500_f3_dda.sql';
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

describe(`F3-D6: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_DDA_MIGRATION_ROLE");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_installments') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('tabela: colunas do plano, dinheiro em centavos bigint, situação com CHECK, FK compostas e únicos', () => {
    const table = block(sql, 'CREATE TABLE public.fin_dda_boletos (', '\n);');
    for (const column of ['id uuid NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'provider text NOT NULL', 'provider_boleto_id text NOT NULL',
      'beneficiary_name text NOT NULL', 'beneficiary_document text NOT NULL', 'amount_cents bigint NOT NULL', 'due_date date NOT NULL',
      'linha_digitavel text NOT NULL', 'linha_valida boolean NOT NULL', 'warning text', "status text DEFAULT 'novo'::text NOT NULL", 'installment_id uuid',
      'party_id uuid', 'ignore_reason text', 'first_seen_at timestamp with time zone DEFAULT now() NOT NULL', 'updated_at timestamp with time zone DEFAULT now() NOT NULL',
      'created_by text NOT NULL', 'updated_by text']) expect(table, column).toContain(column);
    expect(table).toContain("status = ANY (ARRAY['novo'::text, 'lancado'::text, 'vinculado'::text, 'ignorado'::text, 'pago'::text])");
    expect(table).toContain('CONSTRAINT fin_dda_boletos_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(table).toContain('CONSTRAINT fin_dda_boletos_provider_key UNIQUE (tenant_id, company_id, provider, provider_boleto_id)');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id)');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(table).toContain('amount_cents BETWEEN 0 AND 9007199254740991');
    // Ligado (lançado/vinculado/pago) ⇔ tem parcela; ignorado ⇔ tem motivo.
    expect(table).toContain("((status = ANY (ARRAY['novo'::text, 'ignorado'::text])) = (installment_id IS NULL))");
    expect(table).toContain("((status = 'ignorado'::text) = (ignore_reason IS NOT NULL))");
    expect(sql).toMatch(/CREATE UNIQUE INDEX fin_dda_boletos_installment_key ON public\.fin_dda_boletos USING btree \(tenant_id, company_id, installment_id\) WHERE \(installment_id IS NOT NULL\);/u);
    expect(sql).toContain('CREATE INDEX fin_dda_boletos_status_due_idx ON public.fin_dda_boletos USING btree (tenant_id, company_id, status, due_date);');
    expect(sql).toContain('CREATE INDEX fin_dda_boletos_document_idx ON public.fin_dda_boletos USING btree (tenant_id, company_id, beneficiary_document);');
  });

  it('guarda: dados do boleto imutáveis, transições, linha inválida não liga e parcela a pagar com o mesmo valor aberto', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.fin_dda_boleto_guard()', '$fn$;');
    expect(guard).toContain('SECURITY INVOKER');
    expect(guard).toContain('SET search_path = pg_catalog');
    expect(guard).toContain("HINT = 'DZ23_DDA_INSERT_STATUS'");
    expect(guard).toContain("HINT = 'DZ23_DDA_IMMUTABLE'");
    expect(guard).toContain("HINT = 'DZ23_DDA_TRANSITION'");
    expect(guard).toContain("HINT = 'DZ23_DDA_LINHA_INVALIDA'");
    expect(guard).toContain("HINT = 'DZ23_DDA_INSTALLMENT_MISMATCH'");
    for (const column of ['provider', 'provider_boleto_id', 'beneficiary_name', 'beneficiary_document', 'amount_cents', 'due_date', 'linha_digitavel',
      'linha_valida', 'first_seen_at', 'created_by']) expect(guard, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    const oneLine = guard.replace(/\s+/gu, ' ');
    expect(oneLine).toContain("PERFORM 1 FROM public.fin_installments AS i JOIN public.fin_documents AS d");
    expect(oneLine).toContain("d.direction = 'pagar'");
    expect(oneLine).toContain('(i.amount_cents - i.paid_cents) = NEW.amount_cents');
    expect(oneLine).toContain('IF NOT FOUND THEN');
    expect(sql).toContain('CREATE TRIGGER trg_fin_dda_boletos_guard BEFORE INSERT OR UPDATE ON public.fin_dda_boletos FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dda_boleto_guard();');
    expect(sql.replace(/\s+/gu, ' ')).not.toMatch(/IF (?:NOT )?EXISTS \( ?SELECT 1 FROM public\./u);
  });

  it('RLS forçado, políticas por empresa e privilégio mínimo (sem DELETE; UPDATE só nas colunas de decisão)', () => {
    expect(sql).toContain('ALTER TABLE public.fin_dda_boletos ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.fin_dda_boletos FORCE ROW LEVEL SECURITY;');
    for (const policy of ['fin_dda_boletos_app_select', 'fin_dda_boletos_app_insert', 'fin_dda_boletos_app_update', 'fin_dda_boletos_migrator']) {
      expect(sql, policy).toContain(`CREATE POLICY ${policy} ON public.fin_dda_boletos`);
    }
    expect(sql).not.toContain('fin_dda_boletos_app_delete');
    expect(sql).toContain("pg_catalog.current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("pg_catalog.current_setting('dz23.company_id'::text, true)");
    expect(sql).toContain('REVOKE ALL ON TABLE public.fin_dda_boletos FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.fin_dda_boletos FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.fin_dda_boletos TO dz23_app;');
    expect(sql).toContain('GRANT UPDATE (status, installment_id, party_id, ignore_reason, decided_at, decided_by, updated_at, updated_by) ON TABLE public.fin_dda_boletos TO dz23_app;');
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*fin_dda_boletos/u);
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.fin_dda_boleto_guard() FROM PUBLIC;');
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_dda_boleto_guard() OWNER TO dz23_migrator;');
  });

  it('bloco final falha fechado: RLS, políticas, privilégios, gatilho, função e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3d6_check$', '$f3d6_check$;');
    for (const code of ['DZ23_F3_DDA_RLS_MISSING', 'DZ23_F3_DDA_POLICY_MISSING', 'DZ23_F3_DDA_PRIVILEGE', 'DZ23_F3_DDA_APP_ACCESS_MISSING', 'DZ23_F3_DDA_TRIGGER_MISSING',
      'DZ23_F3_DDA_INDEX_MISSING', 'DZ23_F3_DDA_FUNCTION_UNSAFE', 'DZ23_F3_DDA_FUNCTION_PUBLIC', 'DZ23_F3_DDA_FUNCTION_APP', 'DZ23_F3_DDA_SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(code);
    }
    expect(check).toContain("n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('p.proowner IS DISTINCT FROM v_migrator');
  });

  it('down/: apaga só a tabela e a função da D6, como dz23_migrator', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_DDA_MIGRATION_ROLE");
    expect(down).toContain('DROP TABLE IF EXISTS public.fin_dda_boletos;');
    expect(down).toContain('DROP FUNCTION IF EXISTS dz23_private.fin_dda_boleto_guard();');
    expect(down).not.toMatch(/DROP TABLE IF EXISTS public\.(fin_installments|fin_documents|parties|fin_settlements)/u);
  });
});
