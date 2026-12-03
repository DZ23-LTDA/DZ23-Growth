import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-E1: a migração 20261203000600 (texto). O comportamento no Postgres está em
 * charges.integration.test.ts (banco descartável dz23_f3_e1).
 *   - fin_charges no bloco padrão da F3 (RLS forçado, políticas por empresa, FK compostas, privilégio
 *     mínimo sem DELETE/TRUNCATE, UPDATE só nas colunas de andamento);
 *   - uma cobrança viva (criando/ativa) por parcela; (provider, provider_charge_id) único; chave de
 *     idempotência única por empresa e autor; token público só como SHA-256;
 *   - retrato do pedido imutável e transições de situação conferidas por gatilho;
 *   - função pública SECURITY DEFINER que devolve só a empresa do token, dono dz23_migrator;
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000600_f3_cobrancas.sql';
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

describe(`F3-E1: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependência, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_COBRANCAS_MIGRATION_ROLE");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_installments') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('tabela: colunas padrão, dinheiro em centavos, FK composta da parcela, únicos e RLS forçado por empresa', () => {
    const create = block(sql, 'CREATE TABLE public.fin_charges (', '\n);');
    for (const column of ['tenant_id text NOT NULL', 'company_id text NOT NULL', 'installment_id uuid NOT NULL', 'amount_cents bigint NOT NULL',
      'paid_cents bigint', 'payer jsonb NOT NULL', 'terms jsonb NOT NULL', 'public_token_hash text NOT NULL', 'idempotency_key text NOT NULL',
      'expires_at timestamp with time zone', 'provider_charge_id text', 'outcome_uncertain boolean DEFAULT false NOT NULL',
      'created_by text NOT NULL', 'updated_by text']) {
      expect(create, column).toContain(column);
    }
    expect(create).toContain('CONSTRAINT fin_charges_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(create).toContain('CONSTRAINT fin_charges_provider_charge_key UNIQUE (provider, provider_charge_id)');
    expect(create).toContain('CONSTRAINT fin_charges_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key)');
    expect(create).toContain('CONSTRAINT fin_charges_public_token_hash_key UNIQUE (public_token_hash)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, replaces_charge_id) REFERENCES public.fin_charges(tenant_id, company_id, id)');
    expect(create).toContain("kind = ANY (ARRAY['boleto_pix'::text, 'pix'::text, 'pix_automatico'::text, 'cartao_link'::text])");
    expect(create).toContain("status = ANY (ARRAY['criando'::text, 'ativa'::text, 'paga'::text, 'cancelada'::text, 'expirada'::text, 'falhou'::text])");
    expect(create).toContain('amount_cents BETWEEN 1 AND 9007199254740991');
    expect(create).toContain("kind = 'cartao_link'::text AND max_installments BETWEEN 1 AND 12");
    expect(create).toContain("public_token_hash ~ '^[0-9a-f]{64}$'::text");
    expect(create).not.toMatch(/numeric|double precision|real\b/u);
    expect(sql).toMatch(/CREATE UNIQUE INDEX fin_charges_one_live_per_installment ON public\.fin_charges USING btree \(tenant_id, company_id, installment_id\)\s+WHERE \(status = ANY \(ARRAY\['criando'::text, 'ativa'::text\]\)\);/u);
    expect(sql).toContain('ALTER TABLE public.fin_charges ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.fin_charges FORCE ROW LEVEL SECURITY;');
    for (const policy of ['app_select', 'app_insert', 'app_update', 'migrator']) {
      expect(sql, policy).toContain(`CREATE POLICY fin_charges_${policy} ON public.fin_charges`);
    }
    expect(sql).not.toContain('CREATE POLICY fin_charges_app_delete');
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
  });

  it('privilégio mínimo: SELECT e INSERT; UPDATE só nas colunas de andamento; nada de DELETE', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.fin_charges FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.fin_charges FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.fin_charges TO dz23_app;');
    const update = block(sql, 'GRANT UPDATE (', 'TO dz23_app;');
    for (const column of ['amount_cents', 'payer', 'terms', 'installment_id', 'public_token_hash', 'idempotency_key', 'created_by', 'due_date', 'expires_at']) {
      expect(update, column).not.toMatch(new RegExp(`\\b${column}\\b`, 'u'));
    }
    expect(update).toContain('provider_charge_id');
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
  });

  it('gatilho de guarda: nasce criando, retrato imutável (pagador só pelo migrador), transições e dados do provedor gravados uma vez', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.fin_charge_guard()', '$guard$;');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).not.toContain('SECURITY DEFINER');
    expect(guard).toContain("NEW.status IS DISTINCT FROM 'criando'");
    expect(guard).toContain("NEW.payer IS DISTINCT FROM OLD.payer AND CURRENT_USER <> 'dz23_migrator'");
    expect(guard).toContain("OLD.status = 'criando' AND NEW.status = ANY (ARRAY['ativa', 'falhou', 'paga', 'cancelada', 'expirada'])");
    expect(guard).toContain("OLD.status = 'ativa' AND NEW.status = ANY (ARRAY['paga', 'cancelada', 'expirada'])");
    expect(guard).toContain('OLD.provider_charge_id IS NOT NULL AND NEW.provider_charge_id IS DISTINCT FROM OLD.provider_charge_id');
    expect(guard).toContain("HINT = 'DZ23_CHARGE_IMMUTABLE'");
    expect(guard).toContain("HINT = 'DZ23_CHARGE_STATUS_TRANSITION'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_charge_guard() OWNER TO dz23_migrator;');
    expect(sql).toContain('CREATE TRIGGER trg_fin_charges_guard BEFORE INSERT OR UPDATE ON public.fin_charges FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_charge_guard();');
  });

  it('página pública: função SECURITY DEFINER devolve só a empresa do hash, dono dz23_migrator, EXECUTE só para o app', () => {
    const resolver = block(sql, 'CREATE FUNCTION dz23_private.fin_charge_public_scope(p_token_hash text) RETURNS TABLE(tenant_id text, company_id text)', '$resolve$;');
    expect(resolver).toContain('SECURITY DEFINER');
    expect(resolver).toContain("SET search_path TO 'pg_catalog'");
    expect(resolver).toContain("p_token_hash ~ '^[0-9a-f]{64}$'");
    expect(resolver).toContain('SELECT c.tenant_id, c.company_id');
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_charge_public_scope(text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.fin_charge_public_scope(text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.fin_charge_public_scope(text) TO dz23_app;');
  });

  it('bloco final confere RLS, políticas, privilégios, gatilho, índice, funções e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3e1_check$', '$f3e1_check$;');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'APP_ACCESS_MISSING', 'TRIGGER_MISSING', 'LIVE_INDEX_MISSING',
      'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'FUNCTION_ROLE', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`DZ23_F3_COBRANCAS_${code}`);
    }
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('p.proowner IS DISTINCT FROM v_migrator');
  });

  it('down desfaz na ordem certa, como dz23_migrator', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_COBRANCAS_MIGRATION_ROLE");
    const table = down.indexOf('DROP TABLE public.fin_charges;');
    expect(table).toBeGreaterThan(0);
    expect(down.indexOf('DROP FUNCTION dz23_private.fin_charge_public_scope(text);')).toBeGreaterThan(table);
    expect(down.indexOf('DROP FUNCTION dz23_private.fin_charge_guard();')).toBeGreaterThan(table);
  });
});
