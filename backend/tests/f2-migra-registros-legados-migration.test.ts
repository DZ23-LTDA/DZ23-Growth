import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CRM_DEFAULT_PIPELINE_NAME, CRM_DEFAULT_STAGES } from '../api/src/crm/crm.types.js';

/*
 * F2-E3: migração 20261202001800_f2_migra_registros_legados.sql (cópia dos registros antigos de
 * workspace_records para o domínio novo, com o MESMO id, sem apagar). Teste estático; o efeito no
 * banco real (contagens, idempotência, aviso de documento inválido, contrato em rascunho, nenhuma
 * venda nem conta a receber, empresa B intocada, dz23_app sem EXECUTE) fica em
 * f2-migra-registros-legados.integration.test.ts, banco dz23_f2_e3.
 *
 * O plano reservava 001600; como a 001700 (H3) já foi aplicada, o coordenador mandou usar 001800
 * (o motor aplica em ordem e não aceita migração nova anterior à última aplicada).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001800_f2_migra_registros_legados.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

const SYNC = 'dz23_private.f2_sync_legacy_records(text, text)';
const HELPERS = [
  'dz23_private.f2_e3_text(jsonb, integer)',
  'dz23_private.f2_e3_decimal(jsonb)',
  'dz23_private.f2_e3_money(jsonb)',
  'dz23_private.f2_e3_date(jsonb)',
  'dz23_private.f2_e3_uuid(text)',
  'dz23_private.f2_e3_seed_uuid(text)',
  'dz23_private.f2_e3_crm_id(text, text, text, text)',
  'dz23_private.f2_e3_cpf(text)',
  'dz23_private.f2_e3_cnpj(text)',
  'dz23_private.f2_e3_mark(text, text, text, uuid, text)',
  'dz23_private.f2_e3_next_number(text, text, text)',
  'dz23_private.f2_e3_bump_sequence(text, text, text)',
  'dz23_private.f2_e3_category(text, text, text)',
  'dz23_private.f2_e3_sync_contacts(text, text)',
  'dz23_private.f2_e3_sync_products(text, text)',
  'dz23_private.f2_e3_sync_commission_rules(text, text)',
  'dz23_private.f2_e3_sync_deals(text, text)',
  'dz23_private.f2_e3_sync_quotes(text, text)',
  'dz23_private.f2_e3_sync_contracts(text, text)',
];

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

function functionBody(signatureStart: string): string {
  return block(sql, `CREATE FUNCTION ${signatureStart}`, '\n$');
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_DEPENDENCY_MISSING:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    // Não cria tabela, não mexe em papel, não apaga dado e não dá privilégio de tabela a ninguém.
    expect(sql).not.toMatch(/CREATE TABLE|(CREATE|ALTER|DROP) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE|DELETE FROM/u);
    expect(sql).not.toMatch(/GRANT [^;]* ON TABLE/u);
    // Só a tabela antiga ganha (e devolve) o gatilho de atividade desligado durante a cópia.
    expect(sql).not.toMatch(/ALTER TABLE public\.(?!workspace_records (DISABLE|ENABLE) TRIGGER trg_workspace_activity;)/u);
  });

  it('a função de sincronização: SECURITY DEFINER, search_path fixo, escopo obrigatório, trava por empresa e as 6 fontes', () => {
    const body = functionBody('dz23_private.f2_sync_legacy_records(p_tenant_id text, p_company_id text) RETURNS jsonb');
    expect(body).toContain('SECURITY DEFINER');
    expect(body).toContain("SET search_path TO 'pg_catalog'");
    expect(body).toContain("RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_SCOPE_REQUIRED'");
    expect(body).toContain('pg_catalog.pg_advisory_xact_lock(');
    for (const resource of ['contacts', 'products', 'pos-commission-rules', 'deals', 'pos-quotes', 'contracts']) {
      expect(body, resource).toContain(`'${resource}'`);
    }
    expect(body).toContain("'notMigrated'");
    expect(body).toContain("'warnings'");
    expect(body).toContain("'counts'");
  });

  it('EXECUTE só para o migrador: nada para PUBLIC, dz23_app nem os outros papéis de execução', () => {
    expect(sql).toContain(`REVOKE ALL ON FUNCTION ${SYNC} FROM PUBLIC;`);
    expect(sql).toContain(`REVOKE ALL ON FUNCTION ${SYNC} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    expect(sql).toContain(`GRANT EXECUTE ON FUNCTION ${SYNC} TO dz23_migrator;`);
    expect(sql).not.toMatch(/GRANT [^;]*TO [^;]*(PUBLIC|dz23_app|dz23_scheduler|dz23_rotation_verifier|dz23_omnichannel_worker)/u);
    for (const helper of HELPERS) {
      expect(sql, helper).toContain(`REVOKE ALL ON FUNCTION ${helper} FROM PUBLIC;`);
    }
    // A conferência final falha fechada se sobrar EXECUTE público ou para o app.
    const check = block(sql, 'DO $f2_migra_legados_check$', '$f2_migra_legados_check$;');
    expect(check).toContain("pg_catalog.has_function_privilege('dz23_app'");
    expect(check).toContain('acl.grantee = 0');
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_FUNCTION_EXPOSED:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_ACTIVITY_TRIGGER_OFF'");
  });

  it('idempotente: INSERT ... ON CONFLICT (id) DO UPDATE só quando legacy_source = workspace e ninguém mexeu depois', () => {
    for (const [fn, table] of [
      ['dz23_private.f2_e3_sync_contacts(', 'public.parties'],
      ['dz23_private.f2_e3_sync_products(', 'public.catalog_items'],
      ['dz23_private.f2_e3_sync_commission_rules(', 'public.commission_rules'],
      ['dz23_private.f2_e3_sync_deals(', 'public.crm_opportunities'],
    ] as const) {
      const body = functionBody(fn);
      expect(body, fn).toContain(`INSERT INTO ${table} AS`);
      expect(body, fn).toContain('ON CONFLICT (id) DO UPDATE SET');
      expect(body, fn).toMatch(/\.legacy_source = 'workspace' AND \w+\.updated_by = v_actor/u);
      expect(body, fn).toContain('IS DISTINCT FROM');
      expect(body, fn).toContain("'workspace'");
    }
    // Orçamento e contrato são gravados uma vez só (o documento travado não muda); repetir não duplica.
    for (const fn of ['dz23_private.f2_e3_sync_quotes(', 'dz23_private.f2_e3_sync_contracts(']) {
      const body = functionBody(fn);
      expect(body, fn).toMatch(/INTO v_existing FROM public\.sales_(documents|contracts) \w+ WHERE \w+\.id = r\.id;\n\s+IF FOUND THEN/u);
    }
    expect(sql).toContain("v_actor constant text := 'system:migracao-f2-e3';");
  });

  it('marca o registro antigo com data.__migratedTo e nunca o apaga', () => {
    const mark = functionBody('dz23_private.f2_e3_mark(');
    expect(mark).toContain("'__migratedTo'");
    expect(mark).toContain('UPDATE public.workspace_records');
    expect(mark).toContain('IS DISTINCT FROM');
    expect(sql).not.toMatch(/deleted_at = (pg_catalog\.)?now\(\)/u);
  });

  it('contrato sempre rascunho, orçamento do PDV com origem pdv, nada de venda, conta a receber, comissão ou cobrança', () => {
    const contracts = functionBody('dz23_private.f2_e3_sync_contracts(');
    expect(contracts).toContain("'rascunho'");
    expect(contracts).not.toMatch(/'ativo'|'suspenso'|'encerrado'/u);
    const quotes = functionBody('dz23_private.f2_e3_sync_quotes(');
    expect(quotes).toContain("'orcamento'");
    expect(quotes).toContain("'pdv'");
    expect(quotes).not.toMatch(/'venda'|'pedido'/u);
    expect(sql).not.toMatch(/INSERT INTO public\.(sales_receivable_links|commission_entries|commission_payouts|sales_contract_billings|sales_document_installments|finance)/u);
    expect(sql).not.toMatch(/resource = 'finance'/u);
    // Estoque fica na F5: o campo stock do produto não é lido.
    expect(functionBody('dz23_private.f2_e3_sync_products(')).not.toContain("'stock'");
  });

  it('funil padrão com os mesmos ids e etapas do app (crmIdempotentId da C7)', () => {
    const deals = functionBody('dz23_private.f2_e3_sync_deals(');
    expect(deals).toContain(`'${CRM_DEFAULT_PIPELINE_NAME}'`);
    for (const stage of CRM_DEFAULT_STAGES) {
      expect(deals, stage.name).toContain(`'${stage.name}'`);
    }
    for (const column of ['new', 'qualified', 'proposal', 'won', 'lost']) expect(deals, column).toContain(`'${column}'`);
    const crmId = functionBody('dz23_private.f2_e3_crm_id(');
    expect(crmId).toContain("'f2-c7:crm'");
    expect(crmId).toContain("'system:crm'");
    expect(crmId).toContain('pg_catalog.sha256(');
  });

  it('roda para todas as empresas com registros antigos, com o gatilho de atividade desligado só durante a cópia', () => {
    const run = block(sql, 'ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;', 'ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;');
    expect(run).toContain('SELECT DISTINCT w.tenant_id, w.company_id FROM public.workspace_records w');
    expect(run).toContain('dz23_private.f2_sync_legacy_records(scope.tenant_id, scope.company_id)');
  });

  it('down/: apaga só linhas legacy_source = workspace, recusa se o migrado já está em uso e tira a marca', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F2_MIGRA_LEGADOS_DOWN_EM_USO'");
    for (const table of ['parties', 'catalog_items', 'crm_opportunities', 'sales_documents', 'sales_contracts', 'commission_rules', 'salespeople']) {
      expect(down, table).toMatch(new RegExp(`DELETE FROM public\\.${table} \\w+ WHERE \\w+\\.legacy_source = 'workspace'`, 'u'));
    }
    // Nenhum DELETE sem filtro de origem (ou do que a própria migração criou).
    const deletes = down.match(/DELETE FROM [^;]+;/gu) ?? [];
    expect(deletes.length).toBeGreaterThan(0);
    for (const statement of deletes) {
      expect(statement, statement).toMatch(/legacy_source = 'workspace'|created_by = 'system:migracao-f2-e3'/u);
    }
    expect(down).toContain("data = w.data - '__migratedTo'");
    expect(down).toContain('DROP FUNCTION dz23_private.f2_sync_legacy_records(text, text);');
    expect(down).not.toMatch(/DELETE FROM public\.workspace_records/u);
  });
});
