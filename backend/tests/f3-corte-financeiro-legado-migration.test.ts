import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F3-C5: migração 20261203001900_f3_corte_financeiro_legado.sql (corte do financeiro antigo de
 * workspace_records) e o down dela. Teste estático; o efeito no banco real (gatilho recusa gravação do
 * dz23_app, sincronização final idempotente, referência inexistente da venda vira nula e vai ao relatório,
 * FKs compostas, vínculo obrigatório, down sem/com relatório) fica em
 * f3-corte-financeiro-legado.integration.test.ts (banco dz23_f3_c5); o ciclo up → down → up em
 * migration-cycle.integration.test.ts.
 *
 * O plano reservava 001800; como a 001800 (F3-GUARDA) já foi aplicada, o coordenador mandou usar 001900.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261203001900_f3_corte_financeiro_legado.sql';
const read = (url: URL) => (existsSync(url) ? readFileSync(url, 'utf8').replace(/\r\n/gu, '\n') : '');
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const sql = code(read(new URL(NAME, scripts)));
const down = code(read(new URL(`down/${NAME}`, scripts)));
const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim();

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe(`F3-C5: migração ${NAME}`, () => {
  it('existe com o down/, no padrão do motor (lock_timeout, só o migrador, search_path vazio, sem BEGIN/COMMIT)', () => {
    expect(existsSync(new URL(NAME, scripts))).toBe(true);
    expect(existsSync(new URL(`down/${NAME}`, scripts))).toBe(true);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('DZ23_F3_CORTE_FINANCEIRO_LEGADO_MIGRATION_ROLE');
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/mu);
    // Não roda duas vezes (as referências já seriam uuid).
    expect(sql).toContain('DZ23_F3_CORTE_FINANCEIRO_LEGADO_ALREADY_APPLIED');
  });

  it('roda a sincronização da C3 uma última vez para toda empresa, grava o relatório da C3 e derruba tudo se houver erro de banco', () => {
    const sync = block(sql, 'ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;', 'ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;');
    expect(sync).toContain("w.resource IN ('finance', 'finance-categories', 'finance-cost-centers')");
    expect(sync).toContain('v_result := dz23_private.f3_sync_legacy_finance(scope.tenant_id, scope.company_id);');
    expect(sync).toContain('v_errors := dz23_private.f3_c3_write_report(scope.tenant_id, scope.company_id, v_result);');
    expect(sync).toContain('DZ23_F3_CORTE_FINANCEIRO_LEGADO_SYNC_DB_ERRORS');
    const immediate = sync.indexOf('SET CONSTRAINTS public.trg_product_stock_ledger IMMEDIATE;');
    expect(immediate).toBeGreaterThan(sync.indexOf('f3_sync_legacy_finance(scope'));
    expect(block(sql, 'DO $f3c5_check$', '$f3c5_check$;')).toContain('SET CONSTRAINTS public.trg_product_stock_ledger DEFERRED;');
  });

  it('gatilho recusa INSERT, UPDATE e DELETE dos três recursos antigos (WORKSPACE_RESOURCE_MOVED, 42501), menos para o migrador e a remoção lógica de demonstração', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.f3_c5_refuse_legacy_finance()', '$refuse$;');
    expect(fn).toContain("v_legacy CONSTANT text[] := ARRAY['finance', 'finance-categories', 'finance-cost-centers'];");
    expect(fn).toContain("ERRCODE = '42501'");
    expect(fn).toContain("MESSAGE = 'WORKSPACE_RESOURCE_MOVED'");
    expect(fn).toContain("IF CURRENT_USER = 'dz23_migrator'");
    // Trocar o recurso de/para um antigo também é pego (OLD e NEW).
    expect(fn).toContain('ELSIF TG_OP = \'UPDATE\' AND OLD.resource = ANY (v_legacy) THEN');
    expect(fn).toContain("(OLD.data -> '__demo') = 'true'::jsonb");
    for (const hint of ['/api/finance/titles', '/api/finance/categories', '/api/finance/cost-centers']) expect(fn).toContain(hint);
    expect(fn).not.toMatch(/SECURITY DEFINER/u);
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.f3_c5_refuse_legacy_finance() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_c5_refuse_legacy_finance() FROM PUBLIC;');
    expect(normalize(sql)).toContain('CREATE TRIGGER trg_workspace_records_cut_legacy_finance BEFORE INSERT OR UPDATE OR DELETE ON public.workspace_records FOR EACH ROW EXECUTE FUNCTION dz23_private.f3_c5_refuse_legacy_finance();');
  });

  it('venda e contrato: referências viram uuid e ganham FK composta NOT VALID → limpeza dos órfãos → VALIDATE, nesta ordem', () => {
    for (const table of ['sales_documents', 'sales_contracts']) {
      for (const [field, target] of [['finance_category_id', 'fin_categories'], ['cost_center_id', 'fin_cost_centers'], ['bank_account_id', 'fin_bank_accounts']] as const) {
        const name = `${table}_${field.replace(/_id$/u, '')}_fkey`;
        const add = normalize(sql).indexOf(`ADD CONSTRAINT ${name} FOREIGN KEY (tenant_id, company_id, ${field}) REFERENCES public.${target} (tenant_id, company_id, id) NOT VALID`);
        const validate = sql.indexOf(`ALTER TABLE public.${table} VALIDATE CONSTRAINT ${name};`);
        const cleanup = sql.indexOf(`UPDATE public.${table} AS`);
        expect(add, name).toBeGreaterThan(-1);
        expect(cleanup, `${table}: limpeza`).toBeGreaterThan(-1);
        expect(validate, name).toBeGreaterThan(cleanup);
        expect(normalize(sql).indexOf(`ALTER COLUMN ${field} TYPE uuid`)).toBeGreaterThan(-1);
      }
      // A limpeza é manutenção: gatilhos de usuário desligados só nela.
      const cleanupBlock = block(sql, `ALTER TABLE public.${table} DISABLE TRIGGER USER;`, `ALTER TABLE public.${table} ENABLE TRIGGER USER;`);
      expect(cleanupBlock).toContain(`UPDATE public.${table} AS`);
    }
    // Os ids que não servem são guardados com o valor antigo ANTES de mudar o tipo (vão ao relatório).
    expect(sql.indexOf('INSERT INTO f3c5_orphans')).toBeLessThan(sql.indexOf('ALTER COLUMN finance_category_id TYPE uuid'));
    expect(sql).toContain('ON COMMIT DROP');
  });

  it('as restrições de texto das referências são recriadas sem elas (o resto igual)', () => {
    const documents = normalize(block(sql, 'ADD CONSTRAINT sales_documents_reference_check CHECK (', ');'));
    expect(documents).not.toMatch(/finance_category_id|cost_center_id|bank_account_id/u);
    expect(documents).toContain('pg_catalog.char_length(owner_id) >= 1');
    expect(documents).toContain('approved_discount_by IS NULL');
    const contracts = normalize(block(sql, 'ADD CONSTRAINT sales_contracts_text_check CHECK (', ');'));
    expect(contracts).not.toMatch(/finance_category_id|cost_center_id|bank_account_id/u);
    expect(contracts).toContain("pg_catalog.char_length(COALESCE(notes, ''::text)) <= 10000");
  });

  it('vínculo com o razão obrigatório (NOT VALID; validado se não sobrar vínculo antigo sem parcela)', () => {
    expect(normalize(sql)).toContain('ADD CONSTRAINT sales_receivable_links_fin_installment_required CHECK (fin_installment_id IS NOT NULL) NOT VALID;');
    expect(normalize(sql)).toContain('ADD CONSTRAINT commission_payouts_fin_installment_required CHECK (fin_installment_id IS NOT NULL) NOT VALID;');
    const links = block(sql, 'DO $f3c5_links$', '$f3c5_links$;');
    expect(links).toContain('ALTER TABLE public.sales_receivable_links VALIDATE CONSTRAINT sales_receivable_links_fin_installment_required;');
    expect(links).toContain('ALTER TABLE public.commission_payouts VALIDATE CONSTRAINT commission_payouts_fin_installment_required;');
  });

  it('relatório em legacy_migration_reports (migration 20261203001900) e trilha finance.legacy.cut na mesma transação', () => {
    const report = block(sql, 'DO $f3c5_report$', '$f3c5_report$;');
    expect(report).toContain("'20261203001900'");
    expect(report).toContain('ON CONFLICT (tenant_id, company_id, migration) DO UPDATE');
    expect(report).toContain("'finance.legacy.cut'");
    expect(report).toContain("'code', 'aviso'");
    for (const resource of ["'sales_receivable_links'", "'commission_payouts'", "'sales_documents'"]) expect(report).toContain(resource);
  });

  it('conferência final falha fechada: gatilhos, função segura, uuid, FKs validadas, RLS forçado e dono de toda função SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3c5_check$', '$f3c5_check$;');
    for (const code of ['TRIGGER_MISSING', 'TRIGGER_OFF', 'FUNCTION_UNSAFE', 'FUNCTION_EXPOSED', 'COLUMN_TYPE', 'FK_MISSING', 'CONSTRAINT_MISSING', 'RLS_MISSING', 'SECURITY_DEFINER_OWNER']) {
      expect(check).toContain(`DZ23_F3_CORTE_FINANCEIRO_LEGADO_${code}`);
    }
    expect(check).toContain('c.convalidated');
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('relforcerowsecurity');
  });

  it('down: recusa fora de transação e com relatório do corte (à prova de RLS); tira gatilho, FKs e obrigatoriedade; volta texto com as restrições EXATAS', () => {
    const top = down.replace(/\$([A-Za-z_][A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/gu, () => 'CORPO').split(';').map((part) => part.trim()).filter(Boolean);
    for (const statement of top) expect(statement, statement).toMatch(/^(SET LOCAL|SELECT pg_catalog\.set_config|DO CORPO)/u);
    const apply = /DO \$(\w+_down_apply)\$([\s\S]*?)\$\1\$/u.exec(down);
    expect(apply![2]).toMatch(/^\s*BEGIN\s+IF pg_catalog\.transaction_timestamp\(\) = pg_catalog\.statement_timestamp\(\) THEN/u);
    expect(down).toContain('DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F3_CORTE_FINANCEIRO_LEGADO_DOWN_HAS_ROWS:legacy_migration_reports');
    expect(down).toContain('ALTER TABLE public.legacy_migration_reports NO FORCE ROW LEVEL SECURITY;');
    expect(down).toContain("PERFORM pg_catalog.set_config('row_security', 'off', true);");
    expect(down).toContain('ALTER TABLE public.legacy_migration_reports FORCE ROW LEVEL SECURITY;');
    expect(down.indexOf('DOWN_HAS_ROWS')).toBeLessThan(down.indexOf('DROP TRIGGER trg_workspace_records_cut_legacy_finance'));
    for (const name of ['sales_documents_finance_category_fkey', 'sales_documents_cost_center_fkey', 'sales_documents_bank_account_fkey',
      'sales_contracts_finance_category_fkey', 'sales_contracts_cost_center_fkey', 'sales_contracts_bank_account_fkey',
      'sales_receivable_links_fin_installment_required', 'commission_payouts_fin_installment_required']) {
      expect(down).toContain(`DROP CONSTRAINT ${name}`);
    }
    expect(down).toContain('DROP FUNCTION dz23_private.f3_c5_refuse_legacy_finance();');
    // As restrições voltam com o texto EXATO das migrações que as criaram.
    const original = (file: string, name: string) => {
      const text = read(new URL(file, scripts));
      const line = text.split('\n').find((item) => item.trim().startsWith(`CONSTRAINT ${name} CHECK`))!;
      return line.trim().replace(/^CONSTRAINT \S+ /u, '').replace(/,$/u, '');
    };
    expect(normalize(down)).toContain(normalize(`ADD CONSTRAINT sales_documents_reference_check ${original('20261202000700_f2_documentos_de_venda.sql', 'sales_documents_reference_check')}`));
    expect(normalize(down)).toContain(normalize(`ADD CONSTRAINT sales_contracts_text_check ${original('20261202000800_f2_contratos_recorrentes.sql', 'sales_contracts_text_check')}`));
    expect(read(new URL(`down/${NAME}`, scripts))).toContain(`--   \\i down/${NAME}\n--   COMMIT;`);
  });
});
