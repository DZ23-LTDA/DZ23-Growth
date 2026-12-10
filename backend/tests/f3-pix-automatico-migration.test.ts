import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PAYMENT_METHODS } from '../shared/src/sales.js';
import { PIX_MANDATE_FREQUENCIES, PIX_MANDATE_NOTICE_CODES, PIX_MANDATE_STATUSES } from '../api/src/payments/mandates/index.js';

/*
 * F3-E6: a migração 20261203001300 (texto). O comportamento no Postgres está em
 * pix-mandates.integration.test.ts (banco descartável dz23_f3_e6).
 *   - forma de pagamento 'pix_automatico' nos CHECKs de contratos e de parcelas da venda (iguais a PAYMENT_METHODS);
 *   - fin_pix_mandates no bloco padrão da F3 (RLS forçado, políticas por empresa, FK compostas, privilégio mínimo
 *     sem DELETE, UPDATE só nas colunas de andamento); um mandato vivo por contrato; (provedor, id do provedor) único;
 *   - fin_pix_mandate_notices só inserção (um aviso por parcela e motivo);
 *   - dz23_private.find_mandate_owner (SECURITY DEFINER) devolve só a empresa do mandato, dono dz23_migrator;
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001300_f3_pix_automatico.sql';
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

const list = (values: readonly string[]) => `ARRAY[${values.map((value) => `'${value}'::text`).join(', ')}]`;

describe(`F3-E6: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_MIGRATION_ROLE");
    for (const table of ['fin_charges', 'sales_contracts', 'sales_document_installments', 'fin_installments']) {
      expect(sql, table).toContain(`pg_catalog.to_regclass('public.${table}') IS NULL`);
    }
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it("'pix_automatico' entra nos CHECKs de forma de pagamento de contratos e parcelas da venda, iguais a PAYMENT_METHODS", () => {
    expect(PAYMENT_METHODS).toContain('pix_automatico');
    const methods = PAYMENT_METHODS.map((method) => `'${method}'`).join(', ');
    expect(sql).toContain('ALTER TABLE public.sales_contracts DROP CONSTRAINT sales_contracts_payment_method_check;');
    expect(sql).toContain(`ALTER TABLE public.sales_contracts ADD CONSTRAINT sales_contracts_payment_method_check CHECK (payment_method IN (${methods})) NOT VALID;`);
    expect(sql).toContain('ALTER TABLE public.sales_contracts VALIDATE CONSTRAINT sales_contracts_payment_method_check;');
    expect(sql).toContain('ALTER TABLE public.sales_document_installments DROP CONSTRAINT sales_document_installments_method_check;');
    expect(sql).toContain(`ALTER TABLE public.sales_document_installments ADD CONSTRAINT sales_document_installments_method_check CHECK (method IN (${methods})) NOT VALID;`);
    expect(sql).toContain('ALTER TABLE public.sales_document_installments VALIDATE CONSTRAINT sales_document_installments_method_check;');
  });

  it('fin_pix_mandates: colunas padrão, centavos, FK compostas, únicos, um vivo por contrato e RLS forçado por empresa', () => {
    const create = block(sql, 'CREATE TABLE public.fin_pix_mandates (', '\n);');
    for (const column of ['tenant_id text NOT NULL', 'company_id text NOT NULL', 'contract_id uuid NOT NULL', 'party_id uuid NOT NULL',
      'provider_mandate_id text', 'fixed_amount_cents bigint', 'max_amount_cents bigint', 'authorization_payload text',
      'idempotency_key text NOT NULL', 'created_by text NOT NULL', 'updated_by text', 'start_date date NOT NULL', 'end_date date']) {
      expect(create, column).toContain(column);
    }
    expect(create).toContain('CONSTRAINT fin_pix_mandates_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(create).toContain('CONSTRAINT fin_pix_mandates_provider_mandate_key UNIQUE (provider, provider_mandate_id)');
    expect(create).toContain('CONSTRAINT fin_pix_mandates_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts(tenant_id, company_id, id)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(create).toContain(`status = ANY (${list(PIX_MANDATE_STATUSES)})`);
    expect(create).toContain(`frequency = ANY (${list(PIX_MANDATE_FREQUENCIES)})`);
    expect(create).toContain('max_amount_cents BETWEEN 1 AND 9007199254740991');
    expect(create).not.toMatch(/numeric|double precision|real\b/u);
    expect(sql).toMatch(/CREATE UNIQUE INDEX fin_pix_mandates_one_live_per_contract ON public\.fin_pix_mandates USING btree \(tenant_id, company_id, contract_id\)\s+WHERE \(status = ANY \(ARRAY\['criando'::text, 'aguardando_autorizacao'::text, 'ativa'::text\]\)\);/u);
    for (const table of ['fin_pix_mandates', 'fin_pix_mandate_notices']) {
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`CREATE POLICY ${table}_app_select ON public.${table}`);
      expect(sql).toContain(`CREATE POLICY ${table}_app_insert ON public.${table}`);
      expect(sql).toContain(`CREATE POLICY ${table}_migrator ON public.${table}`);
      expect(sql).not.toContain(`CREATE POLICY ${table}_app_delete`);
    }
    expect(sql).toContain('CREATE POLICY fin_pix_mandates_app_update ON public.fin_pix_mandates');
    expect(sql).not.toContain('CREATE POLICY fin_pix_mandate_notices_app_update');
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
  });

  it('avisos: só inserção, um por parcela e motivo, FK compostas do mandato e da parcela', () => {
    const create = block(sql, 'CREATE TABLE public.fin_pix_mandate_notices (', '\n);');
    expect(create).toContain('CONSTRAINT fin_pix_mandate_notices_installment_code_key UNIQUE (tenant_id, company_id, installment_id, code)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, mandate_id) REFERENCES public.fin_pix_mandates(tenant_id, company_id, id)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id)');
    expect(create).toContain(`code = ANY (${list(PIX_MANDATE_NOTICE_CODES)})`);
    expect(create).not.toContain('updated_at');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.fin_pix_mandate_notices TO dz23_app;');
    expect(sql).toContain('CREATE TRIGGER trg_fin_pix_mandate_notices_append_only BEFORE UPDATE OR DELETE ON public.fin_pix_mandate_notices');
  });

  it('privilégio mínimo: SELECT e INSERT; UPDATE só nas colunas de andamento; nada de DELETE', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.fin_pix_mandates FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.fin_pix_mandates FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.fin_pix_mandates TO dz23_app;');
    const update = block(sql, 'GRANT UPDATE (', 'TO dz23_app;');
    for (const column of ['contract_id', 'party_id', 'frequency', 'start_date', 'end_date', 'fixed_amount_cents', 'max_amount_cents', 'idempotency_key', 'created_by', 'provider']) {
      expect(update, column).not.toMatch(new RegExp(`\\b${column}\\b`, 'u'));
    }
    expect(update).toContain('provider_mandate_id');
    expect(update).toContain('status');
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
  });

  it('gatilho de guarda: nasce criando, pedido imutável, id do provedor gravado uma vez e transições conferidas', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.fin_pix_mandate_guard()', '$guard$;');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).not.toContain('SECURITY DEFINER');
    expect(guard).toContain("NEW.status IS DISTINCT FROM 'criando'");
    expect(guard).toContain("OLD.status = 'criando' AND NEW.status = ANY (ARRAY['aguardando_autorizacao', 'falhou'])");
    expect(guard).toContain("OLD.status = 'aguardando_autorizacao' AND NEW.status = ANY (ARRAY['ativa', 'recusada', 'cancelada', 'expirada'])");
    expect(guard).toContain("OLD.status = 'ativa' AND NEW.status = ANY (ARRAY['cancelada', 'expirada'])");
    expect(guard).toContain('OLD.provider_mandate_id IS NOT NULL AND NEW.provider_mandate_id IS DISTINCT FROM OLD.provider_mandate_id');
    expect(guard).toContain("HINT = 'DZ23_PIX_MANDATE_IMMUTABLE'");
    expect(guard).toContain("HINT = 'DZ23_PIX_MANDATE_STATUS_TRANSITION'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_pix_mandate_guard() OWNER TO dz23_migrator;');
    expect(sql).toContain('CREATE TRIGGER trg_fin_pix_mandates_guard BEFORE INSERT OR UPDATE ON public.fin_pix_mandates FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_pix_mandate_guard();');
  });

  it('dono do mandato (webhook): SECURITY DEFINER devolve só a empresa, dono dz23_migrator, EXECUTE só para o app', () => {
    const resolver = block(sql, 'CREATE FUNCTION dz23_private.find_mandate_owner(p_provider text, p_provider_mandate_id text) RETURNS TABLE(tenant_id text, company_id text)', '$owner$;');
    expect(resolver).toContain('SECURITY DEFINER');
    expect(resolver).toContain("SET search_path TO 'pg_catalog'");
    expect(resolver).toContain('SELECT m.tenant_id, m.company_id');
    expect(sql).toContain('ALTER FUNCTION dz23_private.find_mandate_owner(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.find_mandate_owner(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.find_mandate_owner(text, text) TO dz23_app;');
  });

  it('bloco final confere RLS, políticas, privilégios, gatilhos, índice, CHECKs, funções e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3e6_check$', '$f3e6_check$;');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'APP_ACCESS_MISSING', 'TRIGGER_MISSING', 'LIVE_INDEX_MISSING',
      'PAYMENT_METHOD_CHECK', 'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'FUNCTION_ROLE', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`DZ23_F3_PIX_AUTOMATICO_${code}`);
    }
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('p.proowner IS DISTINCT FROM v_migrator');
  });

  it('down desfaz na ordem certa e volta os CHECKs (recusa se já houver pix_automatico gravado)', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_MIGRATION_ROLE");
    const notices = down.indexOf('DROP TABLE public.fin_pix_mandate_notices;');
    const mandates = down.indexOf('DROP TABLE public.fin_pix_mandates;');
    expect(notices).toBeGreaterThan(0);
    expect(mandates).toBeGreaterThan(notices);
    expect(down.indexOf('DROP FUNCTION dz23_private.find_mandate_owner(text, text);')).toBeGreaterThan(mandates);
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_DOWN_IN_USE");
    expect(down).toContain("CHECK (payment_method IN ('boleto', 'pix', 'cartao_credito', 'cartao_debito', 'dinheiro', 'transferencia', 'a_combinar', 'outro'))");
  });
});
