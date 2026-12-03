import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-B8: a migração 20261203001050 (texto). O comportamento no Postgres está em
 * finance-recurrences.integration.test.ts (banco descartável dz23_f3_b8).
 *   - fin_recurrences (a regra da recorrência) e fin_recurrence_runs (uma linha por ocorrência gerada, só
 *     inserção) no bloco padrão da F3: RLS forçado, políticas por empresa, FK compostas, privilégio mínimo;
 *   - o vínculo da ocorrência com o título é FK composta ADIADA (a ocorrência é gravada antes do título, na
 *     mesma transação: falhou o título, some a ocorrência);
 *   - a lista de empresas do worker (dz23_private.finance_worker_companies) é da 000500: NÃO é recriada aqui;
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação;
 *   - down/: apaga as duas tabelas e o gatilho, sem tocar na lista de empresas do worker.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001050_f3_recorrencias.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const APP_SCOPE = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

describe(`F3-B8: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_MIGRATION_ROLE");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('depende do razão (000300) e da lista de empresas do worker (000500), sem recriar a lista', () => {
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_documents') IS NULL");
    expect(sql).toContain("pg_catalog.to_regprocedure('dz23_private.finance_worker_companies()') IS NULL");
    expect(sql).toContain("pg_catalog.to_regprocedure('dz23_private.fin_reject_mutation()') IS NULL");
    expect(sql).not.toMatch(/CREATE (OR REPLACE )?FUNCTION dz23_private\.finance_worker_companies/u);
    expect(sql).not.toMatch(/(GRANT|REVOKE)[^;]*finance_worker_companies/u);
  });

  it('fin_recurrences: colunas padrão, regras da recorrência e FK composta da pessoa', () => {
    const create = block(sql, 'CREATE TABLE public.fin_recurrences (', '\n);');
    for (const column of ['id uuid DEFAULT gen_random_uuid() NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'direction text NOT NULL',
      'party_id uuid,', 'description text NOT NULL', 'template jsonb NOT NULL', 'frequency text NOT NULL', 'day_of_month integer,', 'start_date date NOT NULL',
      'end_mode text NOT NULL', 'end_date date,', 'end_count integer,', 'generated_count integer DEFAULT 0 NOT NULL', 'skipped_count integer DEFAULT 0 NOT NULL',
      'next_date date,', 'generate_days_before integer DEFAULT 5 NOT NULL', "status text DEFAULT 'ativa'::text NOT NULL", 'owner_id text NOT NULL',
      'idempotency_key text NOT NULL', 'created_at timestamp with time zone DEFAULT now() NOT NULL', 'updated_at timestamp with time zone DEFAULT now() NOT NULL',
      'created_by text NOT NULL', 'updated_by text']) {
      expect(create, column).toContain(column);
    }
    expect(create).toContain('CONSTRAINT fin_recurrences_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(create).toContain('CONSTRAINT fin_recurrences_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key)');
    expect(create).toContain('CONSTRAINT fin_recurrences_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(create).toContain("frequency = ANY (ARRAY['mensal'::text, 'semanal'::text, 'quinzenal'::text, 'anual'::text])");
    expect(create).toContain("end_mode = ANY (ARRAY['sem_fim'::text, 'ate_data'::text, 'n_vezes'::text])");
    expect(create).toContain("status = ANY (ARRAY['ativa'::text, 'pausada'::text, 'encerrada'::text])");
    expect(create).toContain("direction = ANY (ARRAY['receber'::text, 'pagar'::text])");
    // Dia do mês só (e sempre) no mensal e no anual; fim coerente; encerrada ⇔ sem próxima data.
    expect(create).toContain('CONSTRAINT fin_recurrences_day_check CHECK');
    expect(create).toContain('CONSTRAINT fin_recurrences_end_check CHECK');
    expect(create).toContain("CONSTRAINT fin_recurrences_next_check CHECK ((status = 'encerrada'::text) = (next_date IS NULL))");
    expect(create).toContain('generate_days_before BETWEEN 0 AND 60');
  });

  it('fin_recurrence_runs: uma linha por ocorrência, FK compostas (a do título ADIADA) e só inserção', () => {
    const create = block(sql, 'CREATE TABLE public.fin_recurrence_runs (', '\n);');
    expect(create).toContain('CONSTRAINT fin_recurrence_runs_pkey PRIMARY KEY (recurrence_id, occurrence)');
    expect(create).toContain('CONSTRAINT fin_recurrence_runs_recurrence_fkey FOREIGN KEY (tenant_id, company_id, recurrence_id) REFERENCES public.fin_recurrences(tenant_id, company_id, id)');
    expect(create).toContain('CONSTRAINT fin_recurrence_runs_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id) DEFERRABLE INITIALLY DEFERRED');
    expect(create).toContain('CONSTRAINT fin_recurrence_runs_document_key UNIQUE (tenant_id, company_id, document_id)');
    expect(create).toContain("pg_catalog.to_char(due_date, 'YYYY-MM'::text)");
    expect(create).not.toContain('updated_at');
    expect(sql).toContain('CREATE TRIGGER trg_fin_recurrence_runs_append_only BEFORE UPDATE OR DELETE ON public.fin_recurrence_runs FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();');
    expect(sql).toContain('CREATE TRIGGER trg_fin_recurrence_runs_no_truncate BEFORE TRUNCATE ON public.fin_recurrence_runs FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();');
  });

  it('RLS forçado, políticas pela empresa da transação e privilégio mínimo para o app', () => {
    for (const table of ['fin_recurrences', 'fin_recurrence_runs']) {
      expect(sql, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app\n  USING (${APP_SCOPE});`);
      expect(sql, table).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app\n  WITH CHECK (${APP_SCOPE});`);
      expect(sql, table).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator`);
      expect(sql, table).not.toContain(`CREATE POLICY ${table}_app_delete`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql, table).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    expect(sql).toContain('CREATE POLICY fin_recurrences_app_update ON public.fin_recurrences FOR UPDATE TO dz23_app');
    expect(sql).not.toContain('CREATE POLICY fin_recurrence_runs_app_update');
    // UPDATE só nas colunas que a API e o worker mudam: nunca id, empresa, direção, frequência, início, chave ou criação.
    const update = /GRANT UPDATE \(([^)]+)\) ON TABLE public\.fin_recurrences TO dz23_app;/u.exec(sql);
    expect(update).not.toBeNull();
    const columns = update![1]!.split(',').map((column) => column.trim()).sort();
    expect(columns).toEqual(['day_of_month', 'description', 'end_count', 'end_date', 'end_mode', 'generate_days_before', 'generated_count', 'next_date',
      'party_id', 'skipped_count', 'status', 'template', 'updated_by'].sort());
    expect(sql).not.toMatch(/GRANT [^;]*(UPDATE|DELETE)[^;]*fin_recurrence_runs/u);
    expect(sql).not.toMatch(/GRANT [^;]* TO [^;]*dz23_scheduler/u);
  });

  it('gatilho de guarda: chaves imutáveis, contadores só sobem, encerrada é final e referências do modelo na mesma empresa', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.fin_recurrence_guard() RETURNS trigger', '$guard$;');
    expect(guard).toContain("SET search_path TO 'pg_catalog'");
    expect(guard).not.toContain('SECURITY DEFINER');
    for (const field of ['id', 'tenant_id', 'company_id', 'direction', 'frequency', 'start_date', 'owner_id', 'idempotency_key', 'created_at', 'created_by']) {
      expect(guard, field).toContain(`NEW.${field} IS DISTINCT FROM OLD.${field}`);
    }
    expect(guard).toContain('NEW.generated_count < OLD.generated_count');
    expect(guard).toContain('NEW.skipped_count < OLD.skipped_count');
    expect(guard).toContain("OLD.status = 'encerrada'");
    expect(guard).toContain('public.fin_categories');
    expect(guard).toContain('public.fin_cost_centers');
    expect(guard).toContain('public.fin_bank_accounts');
    expect(guard).toContain('NEW.updated_at := pg_catalog.now();');
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_recurrence_guard() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.fin_recurrence_guard() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_fin_recurrences_guard BEFORE INSERT OR UPDATE ON public.fin_recurrences FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_recurrence_guard();');
    // Sem trava "falha se houver linha" (IF EXISTS (SELECT 1 FROM tabela)) fora do padrão com LOCK (guarda da F0).
    expect(sql).not.toMatch(/^\s*IF (?:NOT )?EXISTS \(SELECT 1 FROM (?:public|dz23_[a-z_]+)\.[a-z_]+/mu);
  });

  it('bloco final confere RLS, políticas, privilégios, gatilhos, funções e o dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3b8_check$', '$f3b8_check$;');
    for (const code of ['DZ23_F3_RECORRENCIAS_RLS_MISSING', 'DZ23_F3_RECORRENCIAS_POLICY_MISSING', 'DZ23_F3_RECORRENCIAS_PRIVILEGE',
      'DZ23_F3_RECORRENCIAS_TRIGGER_MISSING', 'DZ23_F3_RECORRENCIAS_FUNCTION_UNSAFE', 'DZ23_F3_RECORRENCIAS_FUNCTION_PUBLIC',
      'DZ23_F3_RECORRENCIAS_SECURITY_DEFINER_OWNER', 'DZ23_F3_RECORRENCIAS_WORKER_COMPANIES']) {
      expect(check, code).toContain(code);
    }
    expect(check).toContain("n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('p.proowner IS DISTINCT FROM v_migrator');
  });

  it('down/: apaga as duas tabelas e o gatilho, sem tocar na lista de empresas do worker', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DROP TABLE public.fin_recurrence_runs;');
    expect(down).toContain('DROP TABLE public.fin_recurrences;');
    expect(down).toContain('DROP FUNCTION dz23_private.fin_recurrence_guard();');
    expect(down.indexOf('DROP TABLE public.fin_recurrence_runs;')).toBeLessThan(down.indexOf('DROP TABLE public.fin_recurrences;'));
    expect(down).not.toMatch(/(DROP|ALTER|REVOKE|GRANT|CREATE)[^;\n]*finance_worker_companies/u);
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/imu);
  });
});
