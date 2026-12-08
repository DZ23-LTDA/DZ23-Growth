import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-E5: a migração 20261203001200 (texto). O comportamento no Postgres está em
 * payment-webhooks.integration.test.ts (banco descartável dz23_f3_e5).
 *   - fin_unapplied_payments (pagamento sem título): bloco padrão da F3 (RLS forçado, políticas por
 *     empresa, FK compostas, privilégio mínimo sem DELETE, UPDATE só na resolução), dinheiro em centavos,
 *     motivo e situação por CHECK, gatilho que só deixa pendente → resolvido;
 *   - fin_pix_webhook_hooks: token do caminho do webhook do Pix só como SHA-256 (um ativo por empresa);
 *   - fin_charges.provider_payment_ref: o PaymentIntent do Stripe (estorno sem chargeId), gravado uma vez;
 *   - funções SECURITY DEFINER find_charge_owner, find_charge_owner_by_id e find_pix_webhook_owner (só
 *     tenant_id/company_id), dono dz23_migrator, EXECUTE só para dz23_app;
 *   - bloco final confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001200_f3_pagamentos_sem_titulo.sql';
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

const FUNCTIONS = [
  'dz23_private.find_charge_owner(text, text)',
  'dz23_private.find_charge_owner_by_id(text, uuid)',
  'dz23_private.find_pix_webhook_owner(text)',
];

describe(`F3-E5: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_MIGRATION_ROLE");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_charges') IS NULL");
    expect(sql).toContain("pg_catalog.to_regclass('public.provider_webhook_events') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('pagamento sem título: colunas padrão, centavos, FK compostas, motivos e situação por CHECK, RLS forçado', () => {
    const create = block(sql, 'CREATE TABLE public.fin_unapplied_payments (', '\n);');
    for (const column of ['id uuid NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'charge_id uuid NOT NULL', 'installment_id uuid NOT NULL',
      'provider text NOT NULL', 'provider_charge_id text NOT NULL', 'amount_cents bigint NOT NULL', 'paid_at timestamp with time zone NOT NULL',
      'paid_on date NOT NULL', 'reason text NOT NULL', "status text DEFAULT 'pendente'::text NOT NULL", 'resolution text', 'resolved_by text',
      'resolved_at timestamp with time zone', 'created_by text NOT NULL', 'updated_by text']) {
      expect(create, column).toContain(column);
    }
    expect(create).toContain('CONSTRAINT fin_unapplied_payments_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(create).toContain('CONSTRAINT fin_unapplied_payments_payment_key UNIQUE (tenant_id, company_id, provider, provider_charge_id, reason)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, charge_id) REFERENCES public.fin_charges(tenant_id, company_id, id)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, resolution_installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id)');
    expect(create).toContain('FOREIGN KEY (tenant_id, company_id, resolution_settlement_id) REFERENCES public.fin_settlements(tenant_id, company_id, id)');
    expect(create).toContain("reason = ANY (ARRAY['titulo_pago'::text, 'titulo_cancelado'::text, 'titulo_renegociado'::text, 'valor_maior'::text, 'cobranca_encerrada'::text, 'estorno_no_provedor'::text])");
    expect(create).toContain("status = ANY (ARRAY['pendente'::text, 'resolvido'::text])");
    expect(create).toContain("resolution = ANY (ARRAY['aplicar_em_outra_parcela'::text, 'devolvido_ao_cliente'::text, 'credito_do_cliente'::text])");
    expect(create).toContain('amount_cents BETWEEN 1 AND 9007199254740991');
    expect(create).not.toMatch(/numeric|double precision|real\b/u);
    expect(sql).toContain('ALTER TABLE public.fin_unapplied_payments ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.fin_unapplied_payments FORCE ROW LEVEL SECURITY;');
    for (const policy of ['app_select', 'app_insert', 'app_update', 'migrator']) {
      expect(sql, policy).toContain(`CREATE POLICY fin_unapplied_payments_${policy} ON public.fin_unapplied_payments`);
    }
    expect(sql).not.toContain('CREATE POLICY fin_unapplied_payments_app_delete');
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
  });

  it('privilégio mínimo: sem DELETE; UPDATE só nas colunas da resolução; guarda só deixa pendente → resolvido', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.fin_unapplied_payments FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.fin_unapplied_payments FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.fin_unapplied_payments TO dz23_app;');
    expect(sql).toContain('GRANT UPDATE (status, resolution, resolution_installment_id, resolution_settlement_id, resolution_note, resolved_by, resolved_at, updated_by) ON TABLE public.fin_unapplied_payments TO dz23_app;');
    const guard = block(sql, 'CREATE FUNCTION dz23_private.fin_unapplied_payment_guard()', '$guard$;');
    expect(guard).toContain("TG_OP = 'DELETE'");
    expect(guard).toContain("OLD.status <> 'pendente'");
    expect(guard).toContain('FIN_UNAPPLIED_PAYMENT_IMMUTABLE');
    expect(sql).toContain('CREATE TRIGGER trg_fin_unapplied_payments_guard BEFORE UPDATE OR DELETE ON public.fin_unapplied_payments');
  });

  it('token do webhook do Pix só como SHA-256, um ativo por empresa; PaymentIntent do Stripe gravado uma vez', () => {
    const hooks = block(sql, 'CREATE TABLE public.fin_pix_webhook_hooks (', '\n);');
    expect(hooks).toContain('token_sha256 text NOT NULL');
    expect(hooks).toContain("token_sha256 ~ '^[0-9a-f]{64}$'::text");
    expect(hooks).toContain('CONSTRAINT fin_pix_webhook_hooks_token_key UNIQUE (token_sha256)');
    expect(hooks).not.toMatch(/\btoken text\b/u);
    expect(sql).toMatch(/CREATE UNIQUE INDEX fin_pix_webhook_hooks_one_active ON public\.fin_pix_webhook_hooks USING btree \(tenant_id, company_id\)\s+WHERE \(\(activated_at IS NOT NULL\) AND \(revoked_at IS NULL\)\);/u);
    expect(sql).toContain('ALTER TABLE public.fin_pix_webhook_hooks FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.fin_charges ADD COLUMN provider_payment_ref text;');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_charges_provider_payment_ref_key ON public.fin_charges USING btree (provider, provider_payment_ref) WHERE (provider_payment_ref IS NOT NULL);');
    expect(sql).toContain('GRANT UPDATE (provider_payment_ref) ON TABLE public.fin_charges TO dz23_app;');
    expect(block(sql, 'CREATE FUNCTION dz23_private.fin_charge_payment_ref_guard()', '$guard$;')).toContain('FIN_CHARGE_PAYMENT_REF_IMMUTABLE');
  });

  it('funções de dono: SECURITY DEFINER, dono dz23_migrator, search_path fixo, só tenant/company, EXECUTE só para dz23_app', () => {
    for (const signature of FUNCTIONS) {
      const [qualified] = signature.split('(');
      const fn = block(sql, `CREATE FUNCTION ${qualified}(`, '$owner$;');
      expect(fn, signature).toContain('RETURNS TABLE(tenant_id text, company_id text)');
      expect(fn, signature).toContain('SECURITY DEFINER');
      expect(fn, signature).toContain('SET search_path TO \'pg_catalog\'');
      expect(sql, signature).toContain(`ALTER FUNCTION ${signature} OWNER TO dz23_migrator;`);
      expect(sql, signature).toContain(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`);
      expect(sql, signature).toContain(`GRANT EXECUTE ON FUNCTION ${signature} TO dz23_app;`);
    }
  });

  it('bloco final confere RLS, políticas, privilégios, gatilhos, funções e o dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3e5_check$', '$f3e5_check$;');
    for (const code of ['DZ23_F3_PAGAMENTOS_SEM_TITULO_RLS_MISSING', 'DZ23_F3_PAGAMENTOS_SEM_TITULO_POLICY_MISSING', 'DZ23_F3_PAGAMENTOS_SEM_TITULO_PRIVILEGE',
      'DZ23_F3_PAGAMENTOS_SEM_TITULO_TRIGGER_MISSING', 'DZ23_F3_PAGAMENTOS_SEM_TITULO_FUNCTION_UNSAFE', 'DZ23_F3_PAGAMENTOS_SEM_TITULO_FUNCTION_PUBLIC',
      'DZ23_F3_PAGAMENTOS_SEM_TITULO_FUNCTION_ROLE', 'DZ23_F3_PAGAMENTOS_SEM_TITULO_SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(code);
    }
    expect(check).toContain("p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    for (const signature of FUNCTIONS) expect(check, signature).toContain(`'${signature}'`);
  });

  it('down desfaz na ordem certa e só como migrador', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DROP TABLE public.fin_unapplied_payments;');
    expect(down).toContain('DROP TABLE public.fin_pix_webhook_hooks;');
    expect(down).toContain('ALTER TABLE public.fin_charges DROP COLUMN provider_payment_ref;');
    for (const signature of FUNCTIONS) expect(down, signature).toContain(`DROP FUNCTION ${signature};`);
    expect(down.indexOf('DROP TABLE public.fin_unapplied_payments;')).toBeLessThan(down.indexOf('DROP FUNCTION dz23_private.fin_unapplied_payment_guard();'));
    // F3-FIX4 (5.3): recusa com pendente ANTES de qualquer DROP.
    expect(down).toMatch(/WHERE u\.status = 'pendente'[\s\S]*RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_PENDING/u);
    expect(down.indexOf('DZ23_F3_PAGAMENTOS_SEM_TITULO_PENDING')).toBeLessThan(down.indexOf('DROP '));
  });
});
