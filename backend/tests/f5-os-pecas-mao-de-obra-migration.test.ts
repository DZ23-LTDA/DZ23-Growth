import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { LABOR_STATUSES, PART_MOVEMENT_KINDS, SERVICE_ORDER_LABOR_OVERLAP_CONSTRAINT } from '../api/src/service-orders/index.js';
import { splitSqlStatements } from './helpers/f5-down-transacao.js';

/*
 * F5-E3: conferência estática da migração 20261213000850_f5_os_pecas_mao_de_obra.sql (+ down/). A prova no banco real fica
 * em f5-os-pecas-mao-de-obra.integration.test.ts (exclusão, corridas, RLS, só-inserção, ciclo up → down → up).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261213000850_f5_os_pecas_mao_de_obra.sql', scriptsDir));
const down = read(new URL('down/20261213000850_f5_os_pecas_mao_de_obra.sql', scriptsDir));
const TABLES = ['service_order_part_movements', 'service_order_labor_entries'];
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F5-E3: migração de peças e mão de obra da OS', () => {
  it('bloco padrão da F5: lock_timeout, papel dz23_migrator, search_path vazio e as dependências (razão v2, OS, agenda, btree_gist)', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
      expect(sql).toContain('DZ23_F5_OS_EXECUCAO_MIGRATION_ROLE');
    }
    for (const dependency of ['public.service_orders', 'public.service_order_items', 'public.inventory_stock_movements', 'public.catalog_items', 'public.appointments', 'btree_gist']) {
      expect(up, dependency).toContain(dependency);
    }
  });

  it('ligação peça ↔ movimento: sem FK para o razão, FK composta para o item DA MESMA OS, um vínculo por movimento, só-inserção', () => {
    const body = code(up);
    expect(body).toContain('ADD CONSTRAINT service_order_items_order_id_key UNIQUE (tenant_id, company_id, service_order_id, id)');
    // Nenhuma FK para o razão (só-inserção; o TRUNCATE dele é recusado pelo gatilho da B1 e o down/ da 000200 não fica preso).
    expect(body).not.toMatch(/REFERENCES public\.inventory_stock_movements/u);
    expect(body).toContain('FOREIGN KEY (tenant_id, company_id, service_order_id, item_id)\n      REFERENCES public.service_order_items (tenant_id, company_id, service_order_id, id)');
    expect(body).toContain('CONSTRAINT service_order_part_movements_movement_key UNIQUE (tenant_id, company_id, movement_id)');
    expect(body).toContain(`kind = ANY (ARRAY[${PART_MOVEMENT_KINDS.map((kind) => `'${kind}'::text`).join(', ')}])`);
    expect(body).toContain('qty numeric(15,3) NOT NULL');
    expect(body).toContain('value_cents bigint NOT NULL');
    expect(body).toMatch(/CREATE TRIGGER trg_service_order_part_movements_append_only BEFORE UPDATE OR DELETE ON public\.service_order_part_movements/u);
    expect(body).toMatch(/CREATE TRIGGER trg_service_order_part_movements_no_truncate BEFORE TRUNCATE ON public\.service_order_part_movements/u);
  });

  it('apontamento: total pela NBR 5891 em inteiros, exclusão do mesmo técnico ([início, ∞) quando em andamento), estados e OS em execução', () => {
    const body = code(up);
    expect(body).toContain(`CONSTRAINT ${SERVICE_ORDER_LABOR_OVERLAP_CONSTRAINT} EXCLUDE USING gist (`);
    expect(body).toMatch(/technician_member_id WITH =,\s*pg_catalog\.tstzrange\(started_at, COALESCE\(ended_at, 'infinity'::timestamp with time zone\), '\[\)'::text\) WITH &&\)\s*WHERE \(\(status <> 'cancelado'::text\)\)/u);
    expect(body).toContain(`status = ANY (ARRAY[${LABOR_STATUSES.map((status) => `'${status}'::text`).join(', ')}])`);
    expect(body).toContain('(((minutes)::bigint * hourly_rate_cents) / 60)');
    expect(body).toContain('pg_catalog.mod((minutes)::bigint * hourly_rate_cents, (60)::bigint) > 30');
    // Desempate NBR 5891 (H-04): resto exatamente 30 só sobe quando o quociente é ímpar (empate → par).
    expect(body).toContain('pg_catalog.mod((minutes)::bigint * hourly_rate_cents, (60)::bigint) = 30');
    expect(body).toContain('pg_catalog.mod(((minutes)::bigint * hourly_rate_cents) / 60, (2)::bigint) = 1');
    expect(body).toContain('minutes BETWEEN 1 AND 1440');
    expect(body).not.toMatch(/round\(|::float|double precision|real\b/u);
    const guard = /CREATE FUNCTION dz23_private\.f5_service_order_labor_guard\(\)[\s\S]+?\$labor\$;/u.exec(up)?.[0] ?? '';
    expect(guard).toContain("v_status IS DISTINCT FROM 'em_execucao'");
    expect(guard).toContain("HINT = 'DZ23_SERVICE_ORDER_LABOR_NOT_IN_EXECUTION'");
    expect(guard).toContain("IF TG_OP = 'DELETE' THEN");
    expect(guard).toContain('NEW.version IS DISTINCT FROM OLD.version + 1');
    expect(guard).toContain("(OLD.status = 'em_andamento' AND NEW.status = ANY (ARRAY['lancado', 'cancelado']))");
  });

  it('a chave de repetição da OS aceita as operações da execução (e o down volta a lista da E1)', () => {
    for (const operation of ['schedule', 'labor_start', 'labor_stop', 'labor_manual', 'labor_cancel', 'part_return']) expect(up).toContain(`'${operation}'::text`);
    expect(down).toContain("CHECK (operation = ANY (ARRAY['open'::text, 'transition'::text, 'cancel'::text, 'accept'::text, 'photo'::text, 'checklist'::text]))");
  });

  it('RLS ENABLE + FORCE, políticas por empresa, REVOKE ALL e GRANT mínimo (sem DELETE; UPDATE só nas colunas de estado do apontamento)', () => {
    const body = code(up);
    for (const table of TABLES) {
      expect(body).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(body).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(body).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(body).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
      expect(body).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app`);
    }
    expect(body).not.toMatch(/GRANT [A-Z, ]*DELETE/u);
    expect(body).toContain('GRANT UPDATE (status, ended_at, minutes, total_cents, item_id, cancel_reason, approved_by, approved_at, version, updated_at, updated_by)');
    expect(body).not.toContain('SECURITY DEFINER');
    expect(body).toContain('DO $f5e3_check$');
  });

  it('down: guarda (papel e transação) e TODAS as mudanças no MESMO bloco DO; recusa com dado; nada fora do bloco muda o esquema', () => {
    const statements = splitSqlStatements(down).map((statement) => code(statement).trim()).filter((statement) => statement !== '');
    const changing = statements.filter((statement) => /\b(DROP|ALTER|CREATE|DELETE|UPDATE|INSERT)\b/u.test(statement));
    expect(changing).toHaveLength(1);
    expect(changing[0]).toMatch(/^DO \$f5e3_down\$/u);
    const block = changing[0]!;
    expect(block.indexOf('DZ23_F5_OS_EXECUCAO_DOWN_NOT_IN_TRANSACTION')).toBeLessThan(block.indexOf('DROP TABLE'));
    expect(block).toContain('DZ23_F5_OS_EXECUCAO_DOWN_HAS_ROWS');
    for (const table of TABLES) expect(block).toContain(`DROP TABLE public.${table};`);
    expect(block).toContain('DROP CONSTRAINT service_order_items_order_id_key');
  });
});
