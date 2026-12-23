import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { SALES_CANCELLED_STATUSES, SALES_ORIGINS } from '../shared/src/sales.js';

/*
 * F5-E4: conferência estática da migração 20261213001050_f5_venda_origem_os.sql (+ down/). A prova no banco real fica em
 * f5-venda-origem-os.integration.test.ts (OS → venda → título → prévia fiscal; uma venda viva por OS; RLS; ciclo
 * up → down → up; down recusa com dado).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213001050_f5_venda_origem_os.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F5-E4: migração da venda de origem ordem_servico', () => {
  it('bloco padrão da F5: lock_timeout, papel dz23_migrator, search_path vazio, dependências e o fim com search_path padrão', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
      expect(sql).toContain('DZ23_F5_VENDA_ORIGEM_OS_MIGRATION_ROLE');
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    }
    for (const dependency of ['public.sales_documents', 'public.service_orders', 'public.service_order_requests']) expect(up, dependency).toContain(dependency);
    expect(code(up)).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE|DELETE FROM|UPDATE public\./u);
  });

  it('o CHECK de origem é a lista do TypeScript (SALES_ORIGINS, com ordem_servico), validado depois (NOT VALID + VALIDATE)', () => {
    const body = code(up);
    expect(SALES_ORIGINS).toContain('ordem_servico');
    expect(body).toContain('ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_origin_check;');
    const match = /ADD CONSTRAINT sales_documents_origin_check\s+CHECK \(origin IN \(([^)]*)\)\) NOT VALID;/u.exec(body);
    expect(match).not.toBeNull();
    expect(match![1]!.split(',').map((value) => value.trim().replace(/'/gu, ''))).toEqual(SALES_ORIGINS.filter((origin) => origin !== 'marketplace')); // F7-B4: 'marketplace' entrou em 20270101000500
    expect(body).toContain('ALTER TABLE public.sales_documents VALIDATE CONSTRAINT sales_documents_origin_check;');
  });

  it('service_order_id: FK composta para a OS da MESMA empresa, par origem ⇔ OS só em venda, uma venda viva por OS', () => {
    const body = code(up);
    expect(body).toContain('ALTER TABLE public.sales_documents ADD COLUMN service_order_id uuid;');
    expect(body).toContain('ADD CONSTRAINT sales_documents_service_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id)\n  REFERENCES public.service_orders (tenant_id, company_id, id) NOT VALID;');
    expect(body).toContain('VALIDATE CONSTRAINT sales_documents_service_order_fkey;');
    expect(body).toContain("CHECK (((origin = 'ordem_servico'::text) = (service_order_id IS NOT NULL)) AND ((service_order_id IS NULL) OR (kind = 'venda'::text))) NOT VALID;");
    expect(body).toContain('VALIDATE CONSTRAINT sales_documents_service_order_check;');
    const cancelled = SALES_CANCELLED_STATUSES.map((status) => `'${status}'::text`).join(', ');
    expect(body).toContain(`CREATE UNIQUE INDEX uq_sales_documents_service_order ON public.sales_documents USING btree (tenant_id, company_id, service_order_id)\n  WHERE ((service_order_id IS NOT NULL) AND (status <> ALL (ARRAY[${cancelled}])));`);
  });

  it('nenhum GRANT de UPDATE na coluna nova (a ligação com a OS não muda); a conferência final recusa se o dz23_app puder', () => {
    const body = code(up);
    expect(body).not.toMatch(/GRANT UPDATE[^;]*service_order_id/u);
    expect(body).toContain("pg_catalog.has_column_privilege('dz23_app', 'public.sales_documents', 'service_order_id', 'UPDATE')");
    expect(body).toContain("NOT pg_catalog.has_column_privilege('dz23_app', 'public.sales_documents', 'service_order_id', 'SELECT')");
    expect(body).toContain("NOT pg_catalog.has_column_privilege('dz23_app', 'public.sales_documents', 'service_order_id', 'INSERT')");
    expect(body).toContain('relrowsecurity AND c.relforcerowsecurity');
  });

  it("a chave de repetição da OS aceita 'bill' (faturar) além das operações da E1 e da E3; o down volta a lista da E3", () => {
    const list = "'open'::text, 'transition'::text, 'cancel'::text, 'accept'::text, 'photo'::text, 'checklist'::text,\n                                'schedule'::text, 'labor_start'::text, 'labor_stop'::text, 'labor_manual'::text, 'labor_cancel'::text,\n                                'part_return'::text";
    expect(code(up)).toContain(`CHECK (operation = ANY (ARRAY[${list}, 'bill'::text]))`);
    expect(code(down)).toContain(`CHECK (operation = ANY (ARRAY[${list}]))`);
  });

  it('down/: guarda e mudanças num bloco DO único, marca da transação, recusa com venda de OS ou chave de faturar; volta a origem da F2', () => {
    expect(down).toContain("SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);");
    expect(down).toContain('DZ23_F5_VENDA_ORIGEM_OS_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F5_VENDA_ORIGEM_OS_DOWN_HAS_ROWS');
    expect(down).toMatch(/WHERE d\.service_order_id IS NOT NULL OR d\.origin = 'ordem_servico'/u);
    expect(down).toMatch(/r\.operation = 'bill'/u);
    expect((down.match(/^DO \$/gmu) ?? []).length).toBe(1);
    const block = /DO \$f5e4_down\$[\s\S]+\$f5e4_down\$;/u.exec(down)?.[0] ?? '';
    for (const statement of ['DROP INDEX public.uq_sales_documents_service_order;', 'DROP COLUMN service_order_id;', "CHECK (origin IN ('manual', 'pdv', 'contrato', 'funil', 'importacao'))"]) {
      expect(block, statement).toContain(statement);
    }
  });
});
