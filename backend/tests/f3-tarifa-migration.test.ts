import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FINANCE_ORIGINS, FISCAL_FINANCE_ORIGINS, PURCHASE_FINANCE_ORIGINS } from '../shared/src/finance.js';

/*
 * F3-TARIFA: a migração 20261203001802 e o down (texto). O comportamento no Postgres (tarifa gravada pelo aviso, único
 * por provedor + id do pagamento, down que recusa com dado) está em f3-tarifa.integration.test.ts; o ciclo up → down → up
 * em migration-cycle.integration.test.ts.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001802_f3_tarifa_do_provedor.sql';
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
const withoutComments = (text: string) => text.replace(/--[^\n]*/gu, '');
const exists = (path: string) => {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
};
const list = (values: readonly string[]) => `ARRAY[${values.map((value) => `'${value}'::text`).join(', ')}]`;
/** A lista de origens ANTES da F3-TARIFA (texto da 20261203000300_f3_titulos_e_razao.sql). */
const ORIGINS_BEFORE = ['manual', 'venda', 'contrato', 'pdv', 'comissao', 'conciliacao', 'dda', 'importacao', 'migracao', 'renegociacao', 'recorrencia', 'agente'];

describe(`F3-TARIFA: migração ${name}`, () => {
  const path = resolve(scripts, name);
  const downPath = resolve(scripts, 'down', name);

  it('existe, com o down, no padrão do motor (lock_timeout, só o migrador, dependências, search_path vazio, sem BEGIN/COMMIT)', () => {
    expect(exists(path), 'migração 001802').toBe(true);
    expect(exists(downPath), 'down da 001802').toBe(true);
    const sql = withoutComments(read(path));
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('DZ23_F3_TARIFA_MIGRATION_ROLE');
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_documents') IS NULL");
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/mu);
    // Não cria função, tabela, gatilho nem privilégio: só troca a restrição da origem e cria o único da tarifa.
    expect(sql).not.toMatch(/CREATE (OR REPLACE )?FUNCTION|CREATE TABLE|CREATE TRIGGER|GRANT |REVOKE /u);
  });

  it('origem "cobranca" no CHECK do título = FINANCE_ORIGINS do TypeScript, na mesma ordem; com referência obrigatória', () => {
    // F4-H4: a 001370 acrescentou 'nota_fiscal' e 'nota_recebida' no fim (f4-liquidacao-e-retencoes-migration.test.ts confere a lista inteira lá).
    // F5-C4: a 20261213000800 acrescentou 'compra' no fim (f5-compra-a-pagar-migration.test.ts confere a lista inteira lá).
    const origins = FINANCE_ORIGINS.filter((origin) => !(FISCAL_FINANCE_ORIGINS as readonly string[]).includes(origin) && !(PURCHASE_FINANCE_ORIGINS as readonly string[]).includes(origin));
    expect(origins).toEqual([...ORIGINS_BEFORE, 'cobranca']);
    const sql = withoutComments(read(path));
    expect(sql).toContain('ALTER TABLE public.fin_documents DROP CONSTRAINT fin_documents_origin_check;');
    expect(sql).toContain(`ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (${list(origins)}))`);
    expect(sql).toContain("ADD CONSTRAINT fin_documents_provider_fee_ref_check CHECK ((origin <> 'cobranca'::text) OR (origin_ref IS NOT NULL))");
  });

  it('único por (empresa, provedor + id do pagamento): índice parcial só da origem "cobranca"; falha fechada se não ficou como devia', () => {
    const sql = withoutComments(read(path));
    expect(sql).toContain("CREATE UNIQUE INDEX fin_documents_provider_fee_key ON public.fin_documents USING btree (tenant_id, company_id, origin_ref) WHERE (origin = 'cobranca'::text);");
    expect(sql).toContain('DZ23_F3_TARIFA_UP_CHECK');
    expect(sql).toMatch(/pg_get_constraintdef[\s\S]+fin_documents_origin_check[\s\S]+'cobranca'/u);
  });

  it('down: fora de transação recusa; só o migrador; recusa com título de origem "cobranca" (à prova de RLS); volta o CHECK exato da 000300', () => {
    const down = withoutComments(read(downPath));
    expect(down).toContain('pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp()');
    expect(down).toContain('DZ23_F3_TARIFA_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(down.indexOf('DZ23_F3_TARIFA_DOWN_NOT_IN_TRANSACTION')).toBeLessThan(down.indexOf('LOCK TABLE'));
    expect(down).toContain('LOCK TABLE public.fin_documents IN ACCESS EXCLUSIVE MODE;');
    expect(down).toContain('ALTER TABLE public.fin_documents NO FORCE ROW LEVEL SECURITY;');
    expect(down).toContain("PERFORM pg_catalog.set_config('row_security', 'off', true);");
    expect(down).toContain('DZ23_F3_TARIFA_DOWN_HAS_ROWS');
    expect(down).toContain("WHERE d.origin = 'cobranca'");
    expect(down).toContain('ALTER TABLE public.fin_documents FORCE ROW LEVEL SECURITY;');
    expect(down).toContain('DROP INDEX public.fin_documents_provider_fee_key;');
    expect(down).toContain('ALTER TABLE public.fin_documents DROP CONSTRAINT fin_documents_provider_fee_ref_check;');
    const original = read(resolve(scripts, '20261203000300_f3_titulos_e_razao.sql'));
    expect(original).toContain(`CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (${list(ORIGINS_BEFORE)}))`);
    expect(down).toContain(`ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (${list(ORIGINS_BEFORE)}));`);
  });
});
