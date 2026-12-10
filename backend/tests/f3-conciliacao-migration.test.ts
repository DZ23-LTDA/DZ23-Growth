import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-D4: a migração 20261203001100 (texto). O comportamento no Postgres está em
 * reconciliation.integration.test.ts (banco descartável dz23_f3_d4).
 *   - fin_reconciliations, fin_reconciliation_items, fin_reconciliation_undos (só inserção) e
 *     fin_reconciliation_rules (muda só nas colunas listadas, sem DELETE), no bloco padrão da F3;
 *   - "uma conciliação ativa por linha" (ativa = sem desfazimento), a mesma baixa em uma conciliação ativa só
 *     e a irmã (duplicate_of) nunca conciliada com baixa junto — conferidos no INSERT com trava por linha;
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001100_f3_conciliacao.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const TABLES = ['fin_reconciliations', 'fin_reconciliation_items', 'fin_reconciliation_undos', 'fin_reconciliation_rules'] as const;
const APPEND_ONLY = ['fin_reconciliations', 'fin_reconciliation_items', 'fin_reconciliation_undos'] as const;

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

describe(`F3-D4: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_DEPENDENCY_MISSING");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_bank_transactions') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE|SECURITY DEFINER/u);
  });

  it('cada tabela: tenant/empresa, UNIQUE (tenant_id, company_id, …), RLS forçado, políticas por empresa e privilégio mínimo sem DELETE', () => {
    for (const table of TABLES) {
      const create = block(sql, `CREATE TABLE public.${table} (`, '\n);');
      expect(create, table).toContain('tenant_id text NOT NULL');
      expect(create, table).toContain('company_id text NOT NULL');
      expect(sql, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const policy of ['app_select', 'app_insert', 'migrator']) {
        expect(sql, `${table}_${policy}`).toContain(`CREATE POLICY ${table}_${policy} ON public.${table}`);
      }
      expect(sql, table).not.toContain(`CREATE POLICY ${table}_app_delete`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql, table).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    for (const table of ['fin_reconciliations', 'fin_reconciliation_rules']) {
      expect(block(sql, `CREATE TABLE public.${table} (`, '\n);')).toContain(`CONSTRAINT ${table}_tenant_company_id_key UNIQUE (tenant_id, company_id, id)`);
    }
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
  });

  it('FK compostas tenant/empresa: linha do extrato, baixa, transferência, título, regra, conta, pessoa, categoria e centro', () => {
    const reconciliations = block(sql, 'CREATE TABLE public.fin_reconciliations (', '\n);');
    expect(reconciliations).toContain('FOREIGN KEY (tenant_id, company_id, bank_transaction_id) REFERENCES public.fin_bank_transactions(tenant_id, company_id, id)');
    expect(sql).toContain('FOREIGN KEY (tenant_id, company_id, rule_id) REFERENCES public.fin_reconciliation_rules(tenant_id, company_id, id)');
    const items = block(sql, 'CREATE TABLE public.fin_reconciliation_items (', '\n);');
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, reconciliation_id) REFERENCES public.fin_reconciliations(tenant_id, company_id, id)');
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, settlement_id) REFERENCES public.fin_settlements(tenant_id, company_id, id)');
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, transfer_id) REFERENCES public.fin_transfers(tenant_id, company_id, id)');
    expect(items).toContain('FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id)');
    const undos = block(sql, 'CREATE TABLE public.fin_reconciliation_undos (', '\n);');
    expect(undos).toContain('FOREIGN KEY (tenant_id, company_id, reconciliation_id) REFERENCES public.fin_reconciliations(tenant_id, company_id, id)');
    const rules = block(sql, 'CREATE TABLE public.fin_reconciliation_rules (', '\n);');
    for (const [column, target] of [['bank_account_id', 'fin_bank_accounts'], ['party_id', 'parties'], ['category_id', 'fin_categories'], ['cost_center_id', 'fin_cost_centers']]) {
      expect(rules, column).toContain(`FOREIGN KEY (tenant_id, company_id, ${column}) REFERENCES public.${target}(tenant_id, company_id, id)`);
    }
  });

  it('conciliação: tipos, confiança 0..100, ignorada exige motivo, chave de idempotência única; regra: ação, faixa e texto normalizado', () => {
    const reconciliations = block(sql, 'CREATE TABLE public.fin_reconciliations (', '\n);');
    expect(reconciliations).toContain("kind = ANY (ARRAY['baixa_nova'::text, 'baixa_existente'::text, 'titulo_novo'::text, 'transferencia'::text, 'ignorada'::text])");
    expect(reconciliations).toContain('confidence BETWEEN 0 AND 100');
    expect(reconciliations).toMatch(/kind <> 'ignorada'::text\) OR \(note IS NOT NULL/u);
    expect(sql).toContain('CREATE UNIQUE INDEX fin_reconciliations_idempotency_key ON public.fin_reconciliations USING btree (tenant_id, company_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);');
    const undos = block(sql, 'CREATE TABLE public.fin_reconciliation_undos (', '\n);');
    expect(undos).toContain('PRIMARY KEY (reconciliation_id)');
    expect(undos).toContain('pg_catalog.char_length(pg_catalog.btrim(reason)) BETWEEN 5 AND 500');
    const rules = block(sql, 'CREATE TABLE public.fin_reconciliation_rules (', '\n);');
    expect(rules).toContain("action = ANY (ARRAY['sugerir'::text, 'conciliar_automatico'::text])");
    expect(rules).toContain("direction = ANY (ARRAY['receber'::text, 'pagar'::text])");
    expect(rules).toContain('amount_min_cents <= amount_max_cents');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_reconciliation_rules_active_text_key');
  });

  it('só inserção nas três tabelas da trilha (gatilho que vale até para o dono) e regra sem DELETE, UPDATE só nas colunas listadas', () => {
    for (const table of APPEND_ONLY) {
      expect(sql, table).toContain(`CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON public.${table} FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();`);
      expect(sql, table).toContain(`CREATE TRIGGER trg_${table}_no_truncate BEFORE TRUNCATE ON public.${table} FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();`);
      expect(sql, table).not.toMatch(new RegExp(`GRANT UPDATE[^;]*${table} TO`, 'u'));
      expect(sql, table).not.toContain(`CREATE POLICY ${table}_app_update`);
    }
    expect(sql).toContain('CREATE POLICY fin_reconciliation_rules_app_update ON public.fin_reconciliation_rules FOR UPDATE TO dz23_app');
    expect(sql).toContain('GRANT UPDATE (match_text, bank_account_id, amount_min_cents, amount_max_cents, party_id, category_id, cost_center_id, action, hits, active, updated_at, updated_by) ON TABLE public.fin_reconciliation_rules TO dz23_app;');
    expect(sql).toContain('CREATE TRIGGER trg_fin_reconciliation_rules_guard BEFORE INSERT OR UPDATE ON public.fin_reconciliation_rules');
  });

  it('guardas no INSERT: uma conciliação ativa por linha, a baixa numa só, irmã nunca baixada junto — com trava por linha', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.fin_reconciliation_guard()', '$guard$;');
    expect(guard).toContain('pg_advisory_xact_lock');
    expect(guard).toContain('RECONCILIATION_ALREADY_RECONCILED');
    expect(guard).toContain('RECONCILIATION_DUPLICATE_RECONCILED');
    expect(guard).toContain('duplicate_of');
    expect(sql).toContain('CREATE TRIGGER trg_fin_reconciliations_guard BEFORE INSERT ON public.fin_reconciliations');
    const item = block(sql, 'CREATE FUNCTION dz23_private.fin_reconciliation_item_guard()', '$guard$;');
    expect(item).toContain('pg_advisory_xact_lock');
    expect(item).toContain('RECONCILIATION_SETTLEMENT_UNAVAILABLE');
    expect(sql).toContain('CREATE TRIGGER trg_fin_reconciliation_items_guard BEFORE INSERT ON public.fin_reconciliation_items');
    for (const fn of ['fin_reconciliation_guard()', 'fin_reconciliation_item_guard()', 'fin_reconciliation_rule_guard()']) {
      expect(sql, fn).toContain(`ALTER FUNCTION dz23_private.${fn} OWNER TO dz23_migrator;`);
      expect(sql, fn).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn} FROM PUBLIC;`);
    }
  });

  it('bloco final falha fechado: RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3d4_check$', '$f3d4_check$;');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'APP_ACCESS_MISSING', 'TRIGGER_MISSING', 'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`DZ23_F3_CONCILIACAO_${code}`);
    }
    expect(check).toContain("p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
  });

  it('down: desfaz na ordem certa, só como migrador, e avisa que apaga a trilha', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_MIGRATION_ROLE");
    const order = ['DROP TABLE public.fin_reconciliation_undos;', 'DROP TABLE public.fin_reconciliation_items;', 'ALTER TABLE public.fin_reconciliation_rules DROP CONSTRAINT',
      'DROP TABLE public.fin_reconciliations;', 'DROP TABLE public.fin_reconciliation_rules;', 'DROP FUNCTION dz23_private.fin_reconciliation_guard();'];
    let last = -1;
    for (const step of order) {
      const at = down.indexOf(step);
      expect(at, step).toBeGreaterThan(last);
      last = at;
    }
    expect(down).toMatch(/ATENÇÃO/u);
  });
});
