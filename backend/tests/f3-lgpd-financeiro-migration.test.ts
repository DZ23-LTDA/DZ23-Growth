import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FINANCE_RETENTION_SOURCES } from '../api/src/privacy/subject-requests/index.js';

/*
 * F3-H1: a migração 20261203001700 (texto). O comportamento no Postgres está em
 * privacy-finance.integration.test.ts (banco descartável dz23_f3_h1).
 *   - retention_until (date, nulo) em fin_documents, fin_charges e fin_pix_mandates (fin_bank_transactions já tem, D1);
 *   - a guarda da LGPD (privacy_retention_records) aceita as fontes do financeiro;
 *   - dz23_private.f3_anonymize_party_finance(tenant, empresa, pessoa, protocolo) RETURNS jsonb: SECURITY DEFINER,
 *     dono dz23_migrator, search_path fixo, EXECUTE só para dz23_app; só age na empresa da transação, em pessoa já
 *     anonimizada com o nome do protocolo e com o pedido de anonimização em aberto (PERFORM … IF NOT FOUND);
 *   - a exceção às guardas (só-inserção do razão; cobrança, extrato e Pix Automático imutáveis) vale só dentro da
 *     função: os gatilhos de guarda ganham a condição (dono + chave local da transação) e um gatilho novo confere
 *     que só as colunas da LGPD mudam; a função compartilhada fin_reject_mutation NÃO muda;
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001700_f3_lgpd_financeiro.sql';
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

const MAIN = 'dz23_private.f3_anonymize_party_finance(text, text, uuid, text)';
const GUARD = 'dz23_private.f3_privacy_finance_redaction_guard()';
const IDENTIFIES = 'dz23_private.f3_privacy_text_identifies(text, text, text)';

/** Gatilho de guarda que ganha a condição da exceção (tabela, gatilho, função). */
const GUARDED = [
  ['fin_ledger_entries', 'trg_fin_ledger_entries_append_only', 'dz23_private.fin_reject_mutation()', 'BEFORE DELETE OR UPDATE'],
  ['fin_charges', 'trg_fin_charges_guard', 'dz23_private.fin_charge_guard()', 'BEFORE INSERT OR UPDATE'],
  ['fin_bank_transactions', 'trg_fin_bank_transactions_guard', 'dz23_private.fin_bank_transaction_guard()', 'BEFORE INSERT OR UPDATE'],
  ['fin_pix_mandates', 'trg_fin_pix_mandates_guard', 'dz23_private.fin_pix_mandate_guard()', 'BEFORE INSERT OR UPDATE'],
] as const;

const WHEN = "WHEN ((CURRENT_USER <> 'dz23_migrator'::name) OR (pg_catalog.current_setting('dz23.privacy_finance_redaction'::text, true) IS DISTINCT FROM 'on'::text))";

describe(`F3-H1: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_MIGRATION_ROLE");
    for (const table of ['fin_documents', 'fin_charges', 'fin_bank_transactions', 'fin_pix_mandates', 'fin_ledger_entries', 'privacy_retention_records',
      'privacy_subject_requests', 'data_import_rows', 'fin_reconciliation_rules', 'fin_unapplied_payments']) {
      expect(sql, table).toContain(`'public.${table}'`);
    }
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE|DISABLE TRIGGER/u);
    // A função compartilhada do só-inserção não muda (usada por várias tabelas).
    expect(sql).not.toMatch(/(CREATE OR REPLACE|ALTER) FUNCTION dz23_private\.fin_reject_mutation/u);
  });

  it('retention_until (date, nulo) nos títulos, cobranças e Pix Automático; o app não ganha UPDATE nela', () => {
    for (const table of ['fin_documents', 'fin_charges', 'fin_pix_mandates']) {
      expect(sql, table).toContain(`ALTER TABLE public.${table} ADD COLUMN retention_until date;`);
      expect(sql, table).toContain(`pg_catalog.has_column_privilege('dz23_app', 'public.${table}', 'retention_until', 'UPDATE')`);
    }
    expect(sql).not.toContain('ALTER TABLE public.fin_bank_transactions ADD COLUMN');
    expect(sql).not.toMatch(/GRANT [^;]*retention_until/u);
  });

  it('a guarda da LGPD aceita as fontes do financeiro (NOT VALID + VALIDATE, a lista antiga continua)', () => {
    expect(FINANCE_RETENTION_SOURCES).toEqual(['fin_document', 'fin_bank_transaction', 'fin_pix_mandate']);
    const sources = ['sales_document', 'receivable', 'sales_contract', ...FINANCE_RETENTION_SOURCES].map((source) => `'${source}'`).join(', ');
    expect(sql).toContain('ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_source_check;');
    expect(sql).toContain(`ALTER TABLE public.privacy_retention_records ADD CONSTRAINT privacy_retention_records_source_check CHECK (source IN (${sources})) NOT VALID;`);
    expect(sql).toContain('ALTER TABLE public.privacy_retention_records VALIDATE CONSTRAINT privacy_retention_records_source_check;');
  });

  it('função principal: SECURITY DEFINER, dono dz23_migrator, search_path fixo, só dz23_app executa', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f3_anonymize_party_finance(', '$anonymize$;');
    expect(fn).toContain('p_tenant_id text, p_company_id text, p_party_id uuid, p_protocol text) RETURNS jsonb');
    expect(fn).toMatch(/LANGUAGE plpgsql SECURITY DEFINER\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain(`ALTER FUNCTION ${MAIN} OWNER TO dz23_migrator;`);
    expect(sql).toContain(`REVOKE ALL ON FUNCTION ${MAIN} FROM PUBLIC;`);
    expect(sql).toContain(`GRANT EXECUTE ON FUNCTION ${MAIN} TO dz23_app;`);
    expect(sql).not.toMatch(/GRANT EXECUTE ON FUNCTION dz23_private\.f3_anonymize_party_finance[^;]*(dz23_scheduler|dz23_omnichannel_worker|dz23_rotation_verifier|PUBLIC)/u);
  });

  it('função principal: empresa da transação, pessoa anonimizada com o nome do protocolo e pedido de anonimização em aberto', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f3_anonymize_party_finance(', '$anonymize$;');
    expect(fn).toContain("p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)");
    expect(fn).toContain("p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true)");
    expect(fn).toContain("RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH'");
    expect(fn).toContain("p_protocol !~ '^LGPD-[0-9]{4}-[0-9]{6}$'");
    expect(fn).toMatch(/PERFORM 1 FROM public\.parties p[\s\S]*?p\.anonymized_at IS NOT NULL AND p\.name = v_label;\s+IF NOT FOUND THEN\s+RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED'/u);
    expect(fn).toMatch(/FROM public\.privacy_subject_requests r[\s\S]*?r\.protocol = p_protocol[\s\S]*?r\.type = ANY \(ARRAY\['anonimizacao', 'eliminacao'\]\)[\s\S]*?r\.status = ANY \(ARRAY\['aberto', 'em_andamento'\]\)[\s\S]*?IF NOT FOUND THEN\s+RAISE EXCEPTION 'PRIVACY_REQUEST_NOT_OPEN'/u);
    // Defesa em profundidade: pendência no financeiro recusa mesmo se o serviço não conferiu.
    expect(fn).toContain("RAISE EXCEPTION 'PARTY_HAS_OPEN_FINANCE'");
    for (const status of ["ARRAY['aberta', 'parcial']", "ARRAY['criando', 'ativa']", "ARRAY['criando', 'aguardando_autorizacao', 'ativa']"]) {
      expect(fn, status).toContain(status);
    }
    expect(fn).toContain("u.status = 'pendente'");
  });

  it('função principal: o que muda (rótulo, pagador, retention_until, regras, importação, régua) e devolve só contagens', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f3_anonymize_party_finance(', '$anonymize$;');
    expect(fn).toContain("v_label := 'Titular anonimizado ' || p_protocol;");
    expect(fn).toMatch(/UPDATE public\.fin_documents d\s+SET description = CASE WHEN dz23_private\.f3_privacy_text_identifies\(d\.description, v_pattern, v_document\) THEN v_label ELSE d\.description END/u);
    expect(fn).toContain("pg_catalog.jsonb_build_object('anonymized', true, 'protocol', p_protocol, 'name', v_label");
    expect(fn).toMatch(/UPDATE public\.fin_bank_transactions t\s+SET counterparty_name = CASE WHEN t\.counterparty_name IS NULL THEN NULL ELSE v_label END,\s+counterparty_document = NULL/u);
    expect(fn).toMatch(/UPDATE public\.fin_reconciliation_rules[\s\S]*?match_text = 'titular anonimizado', active = false/u);
    expect(fn).toMatch(/UPDATE public\.data_import_rows r\s+SET raw = '\[\]'::jsonb, normalized = NULL, errors = '\[\]'::jsonb/u);
    expect(fn).toContain("b.target = 'finance-titles'");
    expect(fn).toContain("(r.normalized ->> 'partyId') = p_party_id::text");
    // Régua (E7): preferências apagadas — só se a tabela existir (as mensagens não guardam destinatário nem texto).
    expect(fn).toContain("pg_catalog.to_regclass('public.fin_party_dunning_prefs')");
    expect(fn).toContain("EXECUTE 'DELETE FROM public.fin_party_dunning_prefs WHERE tenant_id = $1 AND company_id = $2 AND party_id = $3'");
    // Chave local ligada só em volta das gravações e desligada no fim.
    expect(fn).toContain("PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', 'on', true);");
    expect(fn).toContain("PERFORM pg_catalog.set_config('dz23.privacy_finance_redaction', '', true);");
    expect(fn).toMatch(/RETURN pg_catalog\.jsonb_build_object\('documents'/u);
    // Nada de apagar título, baixa, razão, cobrança, extrato ou mandato.
    expect(fn).not.toMatch(/DELETE FROM public\.fin_(documents|installments|settlements|ledger_entries|charges|bank_transactions|pix_mandates)/u);
  });

  it('exceção às guardas: os gatilhos ganham a condição (dono + chave) e o gatilho novo confere as colunas da LGPD', () => {
    for (const [table, trigger, fn, timing] of GUARDED) {
      expect(sql, trigger).toContain(`DROP TRIGGER ${trigger} ON public.${table};`);
      expect(sql, trigger).toContain(`CREATE TRIGGER ${trigger} ${timing} ON public.${table} FOR EACH ROW\n  ${WHEN}\n  EXECUTE FUNCTION ${fn};`);
      expect(sql, table).toMatch(new RegExp(`CREATE TRIGGER trg_${table}_privacy_redaction BEFORE (INSERT OR )?(DELETE OR )?UPDATE ON public\\.${table} FOR EACH ROW EXECUTE FUNCTION dz23_private\\.f3_privacy_finance_redaction_guard\\(`, 'u'));
    }
    const guard = block(sql, 'CREATE FUNCTION dz23_private.f3_privacy_finance_redaction_guard()', '$guard$;');
    expect(guard).not.toMatch(/SECURITY DEFINER/u);
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).toContain("RAISE EXCEPTION 'DZ23_PRIVACY_FINANCE_REDACTION_INVALID'");
    expect(guard).toContain('TG_ARGV');
    // Extrato: a busca é recalculada (o gatilho de guarda original não roda dentro da exceção).
    expect(guard).toContain("NEW.search_text := dz23_private.search_normalize(pg_catalog.concat_ws(' ', NEW.description, NEW.counterparty_name));");
    // Razão: só o rótulo do titular anonimizado.
    expect(guard).toContain("'^Titular anonimizado LGPD-[0-9]{4}-[0-9]{6}$'");
  });

  it('bloco final confere RLS, colunas, gatilhos, funções (dono, search_path, ACL) e o dono de TODA SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3h1_check$', '$f3h1_check$;');
    for (const text of [MAIN, GUARD, IDENTIFIES, 'relforcerowsecurity', 'p.proowner', "'search_path=pg_catalog'", 'aclexplode',
      "p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')", 'DZ23_F3_LGPD_FINANCEIRO_DEFINER_OWNER', 'tgqual']) {
      expect(check, text).toContain(text);
    }
    for (const role of ['dz23_scheduler', 'dz23_omnichannel_worker', 'dz23_rotation_verifier']) expect(check, role).toContain(role);
  });

  it('down: desfaz na ordem certa, devolve os gatilhos sem a condição e recusa se já houver guarda do financeiro', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_DOWN_HAS_ROWS'");
    expect(down).toContain(`DROP FUNCTION ${MAIN};`);
    expect(down).toContain(`DROP FUNCTION ${GUARD};`);
    expect(down).toContain(`DROP FUNCTION ${IDENTIFIES};`);
    for (const [table, trigger, fn, timing] of GUARDED) {
      expect(down, trigger).toContain(`DROP TRIGGER trg_${table}_privacy_redaction ON public.${table};`);
      expect(down, trigger).toContain(`CREATE TRIGGER ${trigger} ${timing} ON public.${table} FOR EACH ROW EXECUTE FUNCTION ${fn};`);
    }
    for (const table of ['fin_documents', 'fin_charges', 'fin_pix_mandates']) expect(down, table).toContain(`ALTER TABLE public.${table} DROP COLUMN retention_until;`);
    expect(down).not.toContain('ALTER TABLE public.fin_bank_transactions DROP COLUMN');
    expect(down).toContain("CHECK (source IN ('sales_document', 'receivable', 'sales_contract'))");
  });
});
