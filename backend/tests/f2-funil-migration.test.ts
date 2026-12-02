import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CRM_OPPORTUNITY_STATUSES, CRM_STAGE_KINDS } from '../api/src/crm/index.js';

/*
 * F2-C7: migração 20261202001300_f2_funil.sql (funis, etapas, oportunidades e histórico de etapa;
 * FK de sales_documents.opportunity_id). Teste estático; o efeito no banco real (empresa B não lê
 * nem grava linha da A como dz23_app, FK composta, CHECKs, gatilho de busca) fica em
 * crm.integration.test.ts, banco descartável dz23_f2_c7.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202001300_f2_funil.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

const TABLES = ['crm_pipelines', 'crm_stages', 'crm_opportunities', 'crm_stage_history'] as const;
const SCOPE = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

function table(nameOf: string): string {
  return block(sql, `CREATE TABLE public.${nameOf} (`, '\n);');
}

function listIn(source: string, constraint: string, column: string): string[] {
  const match = source.match(new RegExp(`CONSTRAINT ${constraint} CHECK \\(${column} IN \\(([^)]*)\\)\\)`, 'u'));
  expect(match, constraint).not.toBeNull();
  return match![1]!.split(',').map((value) => value.trim().replace(/'/gu, ''));
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_FUNIL_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_FUNIL_DEPENDENCY_MISSING:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|DELETE FROM/u);
  });

  it('colunas padrão (id, escopo, criação, alteração e exclusão lógica); dinheiro em numeric(14,2), percentual em pontos-base', () => {
    for (const nameOf of TABLES) {
      const body = table(nameOf);
      expect(body, nameOf).toMatch(/\n\s+id uuid DEFAULT pg_catalog\.gen_random_uuid\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+tenant_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+company_id text NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_at timestamp with time zone DEFAULT pg_catalog\.now\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+created_by text,/u);
      expect(body, nameOf).toContain(`CONSTRAINT ${nameOf}_pkey PRIMARY KEY (id)`);
      expect(body, nameOf).toContain(`CONSTRAINT ${nameOf}_scope_check CHECK`);
      expect(body, nameOf).not.toMatch(/\b(real|double precision|float\d?|money)\b/u);
    }
    for (const nameOf of ['crm_pipelines', 'crm_stages', 'crm_opportunities']) {
      const body = table(nameOf);
      expect(body, nameOf).toMatch(/\n\s+updated_at timestamp with time zone DEFAULT pg_catalog\.now\(\) NOT NULL,/u);
      expect(body, nameOf).toMatch(/\n\s+updated_by text,/u);
      expect(body, nameOf).toMatch(/\n\s+deleted_at timestamp with time zone,?\n/u);
    }
    const opportunities = table('crm_opportunities');
    expect(opportunities).toContain('value numeric(14,2) DEFAULT 0 NOT NULL');
    expect(opportunities).toContain('search_text text');
    expect(opportunities).toContain('legacy_source text');
    expect(opportunities).toContain('is_demo boolean DEFAULT false NOT NULL');
    expect(opportunities).toContain('party_id uuid,');
    expect(opportunities).toContain('quote_id uuid,');
    expect(table('crm_stages')).toContain('probability_bp integer DEFAULT 0 NOT NULL');
    expect(table('crm_stages')).toContain('CONSTRAINT crm_stages_probability_check CHECK (((probability_bp >= 0) AND (probability_bp <= 10000)))');
  });

  it('domínios iguais aos do TypeScript (tipo da etapa e estado da oportunidade)', () => {
    expect(listIn(table('crm_stages'), 'crm_stages_kind_check', 'kind')).toEqual([...CRM_STAGE_KINDS]);
    expect(listIn(table('crm_opportunities'), 'crm_opportunities_status_check', 'status')).toEqual([...CRM_OPPORTUNITY_STATUSES]);
  });

  it('perdida exige motivo; valor não negativo', () => {
    const opportunities = table('crm_opportunities');
    expect(opportunities).toContain("CONSTRAINT crm_opportunities_lost_check CHECK ((((status = 'perdida'::text) AND (lost_reason IS NOT NULL) AND (pg_catalog.char_length(lost_reason) >= 1)) OR (status <> 'perdida'::text)))");
    expect(opportunities).toContain('CONSTRAINT crm_opportunities_value_check CHECK ((value >= (0)::numeric))');
  });

  it('FK composta: etapa do mesmo funil, pessoa, vendedor e orçamento sempre da mesma empresa', () => {
    expect(table('crm_pipelines')).toContain('CONSTRAINT crm_pipelines_scope_id_key UNIQUE (tenant_id, company_id, id)');
    const stages = table('crm_stages');
    expect(stages).toContain('CONSTRAINT crm_stages_pipeline_id_key UNIQUE (tenant_id, company_id, pipeline_id, id)');
    expect(stages).toContain('CONSTRAINT crm_stages_pipeline_fkey FOREIGN KEY (tenant_id, company_id, pipeline_id) REFERENCES public.crm_pipelines(tenant_id, company_id, id)');
    const opportunities = table('crm_opportunities');
    expect(opportunities).toContain('CONSTRAINT crm_opportunities_scope_id_key UNIQUE (tenant_id, company_id, id)');
    expect(opportunities).toContain('CONSTRAINT crm_opportunities_stage_fkey FOREIGN KEY (tenant_id, company_id, pipeline_id, stage_id) REFERENCES public.crm_stages(tenant_id, company_id, pipeline_id, id)');
    expect(opportunities).toContain('CONSTRAINT crm_opportunities_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(opportunities).toContain('CONSTRAINT crm_opportunities_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id)');
    expect(opportunities).toContain('CONSTRAINT crm_opportunities_quote_fkey FOREIGN KEY (tenant_id, company_id, quote_id) REFERENCES public.sales_documents(tenant_id, company_id, id)');
    expect(table('crm_stage_history')).toContain('CONSTRAINT crm_stage_history_opportunity_fkey FOREIGN KEY (tenant_id, company_id, opportunity_id) REFERENCES public.crm_opportunities(tenant_id, company_id, id)');
  });

  it('documento de venda aponta a oportunidade por FK composta (antes sem FK, C2)', () => {
    expect(sql).toContain('ALTER TABLE public.sales_documents ADD CONSTRAINT sales_documents_opportunity_fkey FOREIGN KEY (tenant_id, company_id, opportunity_id) REFERENCES public.crm_opportunities(tenant_id, company_id, id);');
    expect(sql).toContain('CREATE INDEX idx_sales_documents_opportunity ON public.sales_documents USING btree (tenant_id, company_id, opportunity_id) WHERE (opportunity_id IS NOT NULL);');
    expect(down).toContain('ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_opportunity_fkey;');
    expect(down).toContain('DROP INDEX public.idx_sales_documents_opportunity;');
  });

  it('um funil padrão por empresa; índices por (tenant_id, company_id, ...); busca por trigrama', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX uq_crm_pipelines_default ON public.crm_pipelines USING btree (tenant_id, company_id) WHERE (is_default AND (deleted_at IS NULL));');
    expect(sql).toContain('CREATE INDEX idx_crm_stages_pipeline ON public.crm_stages USING btree (tenant_id, company_id, pipeline_id, "position") WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX idx_crm_opportunities_board ON public.crm_opportunities USING btree (tenant_id, company_id, pipeline_id, stage_id, "position") WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX idx_crm_opportunities_owner ON public.crm_opportunities USING btree (tenant_id, company_id, owner_id) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX idx_crm_opportunities_party ON public.crm_opportunities USING btree (tenant_id, company_id, party_id) WHERE ((party_id IS NOT NULL) AND (deleted_at IS NULL));');
    expect(sql).toContain('CREATE INDEX idx_crm_opportunities_search_text ON public.crm_opportunities USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX idx_crm_stage_history_opportunity ON public.crm_stage_history USING btree (tenant_id, company_id, opportunity_id, created_at);');
  });

  it('busca: search_text mantido por gatilho com dz23_private.search_normalize (título, contato e pessoa)', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.set_crm_opportunity_search_text()', '$$;');
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain('dz23_private.search_normalize(');
    expect(fn).toContain('p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.party_id');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.set_crm_opportunity_search_text() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_crm_opportunities_search_text BEFORE INSERT OR UPDATE ON public.crm_opportunities FOR EACH ROW EXECUTE FUNCTION dz23_private.set_crm_opportunity_search_text();');
  });

  it('histórico só-inserção de verdade: reject_audit_mutation em UPDATE/DELETE (linha) e TRUNCATE (comando)', () => {
    expect(sql).toContain("pg_catalog.to_regprocedure('dz23_private.reject_audit_mutation()') IS NULL");
    expect(sql).toContain('CREATE TRIGGER trg_crm_stage_history_append_only BEFORE DELETE OR UPDATE ON public.crm_stage_history FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();');
    expect(sql).toContain('CREATE TRIGGER trg_crm_stage_history_no_truncate BEFORE TRUNCATE ON public.crm_stage_history FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();');
  });

  it('RLS ligado e forçado; políticas _app_* pela empresa da transação e _migrator; app nunca apaga', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`ALTER TABLE public.${nameOf} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${nameOf} FORCE ROW LEVEL SECURITY;`);
      const select = block(sql, `CREATE POLICY ${nameOf}_app_select ON public.${nameOf}`, ';');
      expect(select).toContain('FOR SELECT TO dz23_app');
      expect(select).toContain(`USING (${SCOPE})`);
      const insert = block(sql, `CREATE POLICY ${nameOf}_app_insert ON public.${nameOf}`, ';');
      expect(insert).toContain(`WITH CHECK (${SCOPE})`);
      expect(sql).toContain(`CREATE POLICY ${nameOf}_migrator ON public.${nameOf} TO dz23_migrator`);
      expect(sql).not.toContain(`${nameOf}_app_delete`);
    }
    for (const nameOf of ['crm_pipelines', 'crm_stages', 'crm_opportunities']) {
      const update = block(sql, `CREATE POLICY ${nameOf}_app_update ON public.${nameOf}`, ';');
      expect(update).toContain(`USING (${SCOPE})`);
      expect(update).toContain(`WITH CHECK (${SCOPE})`);
    }
    expect(sql).not.toContain('crm_stage_history_app_update');
    expect(sql.match(/CREATE POLICY /gu)).toHaveLength(15);
  });

  it('privilégio mínimo: REVOKE geral; app lê e insere; UPDATE por coluna; histórico só-inserção; sem DELETE/TRUNCATE', () => {
    for (const nameOf of TABLES) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${nameOf} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql).toContain(`GRANT SELECT, INSERT ON TABLE public.${nameOf} TO dz23_app;`);
    }
    expect(sql).toContain('GRANT UPDATE (name, "position", updated_at, updated_by, deleted_at) ON TABLE public.crm_pipelines TO dz23_app;');
    expect(sql).toContain('GRANT UPDATE (name, "position", probability_bp, updated_at, updated_by, deleted_at) ON TABLE public.crm_stages TO dz23_app;');
    const opportunities = block(sql, 'GRANT UPDATE (', 'ON TABLE public.crm_opportunities TO dz23_app;');
    expect(opportunities.slice(opportunities.lastIndexOf('GRANT UPDATE ('))).not.toMatch(/\b(tenant_id|company_id|created_at|created_by|is_demo)\b/u);
    expect(sql.match(/^GRANT UPDATE /gmu)).toHaveLength(3);
    expect(sql).not.toMatch(/GRANT [^;]*(DELETE|TRUNCATE)[^;]*TO dz23_app/u);
  });

  it('conferência final falha fechada (RLS, políticas e privilégio)', () => {
    const check = block(sql, 'DO $f2_funil_check$', '$f2_funil_check$;');
    expect(check).toContain('DZ23_F2_FUNIL_RLS_MISSING');
    expect(check).toContain('DZ23_F2_FUNIL_POLICY_MISSING');
    expect(check).toContain('DZ23_F2_FUNIL_PRIVILEGE');
    expect(check).toContain('DZ23_F2_FUNIL_APP_ACCESS_MISSING');
    expect(check).toContain('DZ23_F2_FUNIL_FK_MISSING');
  });

  it('down: só desfaz vazio, tira a FK da venda e apaga dos filhos para o pai, como migrador', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_CRM_NOT_EMPTY:%'");
    const order = [
      'ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_opportunity_fkey;',
      'DROP TABLE public.crm_stage_history;',
      'DROP TABLE public.crm_opportunities;',
      'DROP TABLE public.crm_stages;',
      'DROP TABLE public.crm_pipelines;',
      'DROP FUNCTION dz23_private.set_crm_opportunity_search_text();',
    ].map((statement) => down.indexOf(statement));
    expect(order.every((position) => position > -1)).toBe(true);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
  });
});
