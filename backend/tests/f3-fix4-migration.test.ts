import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-FIX4: a migração 20261203001750 (texto). O comportamento no Postgres está nas integrações
 * payment-webhooks (5.1), payment-batches (7.2), privacy-finance (H1) e dunning (E7), no banco descartável
 * dz23_f3_fix4.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));

describe(`F3-FIX4: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_FIX4_MIGRATION_ROLE");
    expect(sql).toContain('DZ23_F3_FIX4_DEPENDENCY_MISSING');
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/mu);
  });

  it('(5.1) reconsulta: FK composta para a cobrança, RLS forçado, 4 políticas, sem DELETE, UPDATE só no andamento', () => {
    expect(sql).toContain('CONSTRAINT fin_charge_payment_rechecks_pkey PRIMARY KEY (tenant_id, company_id, charge_id)');
    expect(sql).toContain('FOREIGN KEY (tenant_id, company_id, charge_id) REFERENCES public.fin_charges(tenant_id, company_id, id)');
    expect(sql).toContain('ALTER TABLE public.fin_charge_payment_rechecks FORCE ROW LEVEL SECURITY;');
    for (const policy of ['app_select', 'app_insert', 'app_update', 'migrator']) expect(sql).toContain(`CREATE POLICY fin_charge_payment_rechecks_${policy}`);
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.fin_charge_payment_rechecks TO dz23_app;');
    expect(sql).toMatch(/GRANT UPDATE \(first_notice_at, next_check_at, attempts, last_provider_status, resolved_at, resolution, updated_at, updated_by\)\s+ON TABLE public\.fin_charge_payment_rechecks TO dz23_app;/u);
    expect(sql).not.toMatch(/GRANT[^;]*DELETE[^;]*fin_charge_payment_rechecks/u);
  });

  it('(7.2) baixa manual barrada pelo banco com item vivo de lote em andamento (hint para o 409 do app)', () => {
    expect(sql).toMatch(/CREATE TRIGGER trg_fin_settlements_payment_batch_guard BEFORE INSERT ON public\.fin_settlements FOR EACH ROW\s+WHEN \(\(NEW\.kind = 'baixa'::text\) AND \(NEW\.source = 'manual'::text\)\)/u);
    expect(sql).toContain("i.active AND i.status = ANY (ARRAY['pendente', 'enviando', 'agendado', 'verificar'])");
    expect(sql).toContain("b.status = ANY (ARRAY['rascunho', 'aguardando_aprovacao', 'aprovado', 'enviado', 'interrompido'])");
    expect(sql).toContain("HINT = 'DZ23_INSTALLMENT_IN_PAYMENT_BATCH'");
  });

  it('(H1) DDA na LGPD: função SECURITY DEFINER no padrão da 001700, guarda de 5 anos, exceção só para o dono com a chave', () => {
    expect(sql).toContain('ALTER TABLE public.fin_dda_boletos ADD COLUMN retention_until date;');
    expect(sql).toContain("'fin_dda_boleto')) NOT VALID;");
    expect(sql).toContain('VALIDATE CONSTRAINT privacy_retention_records_source_check');
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.f3_anonymize_party_dda\(p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text, p_document text\) RETURNS integer\s+LANGUAGE plpgsql SECURITY DEFINER\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text) TO dz23_app;');
    expect(sql).toContain("RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED'");
    expect(sql).toContain("RAISE EXCEPTION 'PRIVACY_REQUEST_NOT_OPEN'");
    expect(sql).toContain('EXTRACT(year FROM GREATEST(b.due_date, (b.decided_at)::date))::integer + 5, 12, 31');
    expect(sql).toMatch(/CREATE TRIGGER trg_fin_dda_boletos_guard BEFORE INSERT OR UPDATE ON public\.fin_dda_boletos FOR EACH ROW\s+WHEN \(\(CURRENT_USER <> 'dz23_migrator'::name\) OR/u);
    expect(sql).toContain('EXECUTE FUNCTION dz23_private.f3_privacy_dda_redaction_guard();');
  });

  it('(E7) entrega da régua: colunas só em mensagem enviada, guarda só para a frente, escopo pela função SECURITY DEFINER', () => {
    expect(sql).toContain("AND ((status = 'enviada'::text) OR (delivery_status IS NULL AND delivered_at IS NULL))");
    expect(sql).toContain('CREATE OR REPLACE FUNCTION dz23_private.fin_dunning_message_guard() RETURNS trigger');
    expect(sql).toContain("HINT = 'DZ23_DUNNING_DELIVERY_BACKWARD'");
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.fin_dunning_message_scope\(p_channel text, p_provider_message_id text\) RETURNS TABLE\(tenant_id text, company_id text\)\s+LANGUAGE plpgsql STABLE SECURITY DEFINER/u);
    expect(sql).toContain('GRANT UPDATE (delivery_status, delivered_at) ON TABLE public.fin_dunning_messages TO dz23_app;');
  });

  it('bloco final confere RLS, políticas, privilégios, gatilhos, funções e o dono de toda SECURITY DEFINER', () => {
    const check = sql.slice(sql.indexOf('DO $f3fix4_check$'));
    for (const code of ['DZ23_F3_FIX4_RLS_MISSING', 'DZ23_F3_FIX4_POLICY_MISSING', 'DZ23_F3_FIX4_PRIVILEGE', 'DZ23_F3_FIX4_TRIGGERS_INVALID', 'DZ23_F3_FIX4_FUNCTION_UNSAFE',
      'DZ23_F3_FIX4_FUNCTION_PUBLIC', 'DZ23_F3_FIX4_FUNCTION_EXPOSED', 'DZ23_F3_FIX4_DEFINER_OWNER']) expect(check).toContain(code);
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
  });

  it('down: só como migrador; recusa com reconsulta aberta, guarda do DDA ou entrega gravada (PERFORM … IF FOUND); volta a guarda da 001600', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    for (const guard of ['FROM public.fin_charge_payment_rechecks WHERE resolved_at IS NULL', "FROM public.privacy_retention_records WHERE source = 'fin_dda_boleto'",
      'FROM public.fin_dda_boletos WHERE retention_until IS NOT NULL', 'FROM public.fin_dunning_messages WHERE delivery_status IS NOT NULL']) {
      expect(down).toContain(`PERFORM 1 ${guard}`);
    }
    expect(down.indexOf('DZ23_F3_FIX4_DOWN_HAS_ROWS')).toBeLessThan(down.indexOf('DROP '));
    expect(down).toContain('CREATE OR REPLACE FUNCTION dz23_private.fin_dunning_message_guard() RETURNS trigger');
    expect(down).not.toContain('DUNNING_DELIVERY_BACKWARD');
    for (const drop of ['DROP TABLE public.fin_charge_payment_rechecks;', 'DROP FUNCTION dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text);',
      'DROP FUNCTION dz23_private.fin_dunning_message_scope(text, text);', 'DROP TRIGGER trg_fin_settlements_payment_batch_guard ON public.fin_settlements;',
      'ALTER TABLE public.fin_dda_boletos DROP COLUMN retention_until;']) expect(down).toContain(drop);
    expect(down).toMatch(/CREATE TRIGGER trg_fin_dda_boletos_guard BEFORE INSERT OR UPDATE ON public\.fin_dda_boletos FOR EACH ROW EXECUTE FUNCTION dz23_private\.fin_dda_boleto_guard\(\);/u);
  });
});
