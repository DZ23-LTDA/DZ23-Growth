import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F5-B2 — migração 20261213000370_f5_razao_subtransacao.sql (texto). O comportamento no Postgres (savepoint liberado e
 * desfeito, carimbo da transação de topo, variação do depósito, ciclo up → down → up) está em
 * f5-razao-subtransacao.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000370_f5_razao_subtransacao.sql';
// Junção F5 onda 2: arquivo ausente falha alto (antes virava '' e uma asserção negativa passava por acaso).
const read = (url: URL) => {
  if (!existsSync(url)) throw new Error(`arquivo da migração ausente: ${url.pathname}`);
  return readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const b1 = read(new URL('20261213000200_f5_razao_de_estoque_v2.sql', scriptsDir));
const code = (sql: string) => sql.replace(/--[^\n]*/gu, '');

function body(sql: string, signature: string, tag: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${signature}`) >= 0 ? sql.indexOf(`CREATE OR REPLACE FUNCTION ${signature}`) : sql.indexOf(`CREATE FUNCTION ${signature}`);
  if (start < 0) return '';
  const open = sql.indexOf(tag, start);
  return sql.slice(start, sql.indexOf(tag, open + tag.length) + tag.length);
}

describe('F5-B2: migração 000370 (razão × ponto de salvamento)', () => {
  it('existe com o down/ e segue o molde (papel, trava curta, search_path, sem transação própria); ordena depois da 000360 e antes da 000400', () => {
    expect(up).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261213000360_f5_guarda_ordem_servico.sql' && name < '20261213000400').toBe(true);
    for (const sql of [up, down]) {
      expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
      expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_MIGRATION_ROLE:%'");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
      expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    }
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_DEPENDENCY_MISSING:%'");
  });

  it('coluna sem valor padrão (não reescreve a tabela), carimbada SEMPRE pelo gatilho BEFORE INSERT com a transação de topo', () => {
    expect(code(up)).toContain('ALTER TABLE public.inventory_stock_movements ADD COLUMN ledger_xact_id xid8;');
    expect(code(up)).not.toMatch(/ledger_xact_id xid8[^;]*DEFAULT/iu);
    expect(code(up)).toContain('NEW.ledger_xact_id := pg_catalog.pg_current_xact_id();');
    expect(code(up)).toMatch(/CREATE TRIGGER trg_inventory_stock_movements_ledger_xact BEFORE INSERT ON public\.inventory_stock_movements\s+FOR EACH ROW EXECUTE FUNCTION dz23_private\.inventory_movement_stamp_xact\(\);/u);
    expect(code(up)).toContain('ALTER FUNCTION dz23_private.inventory_movement_stamp_xact() OWNER TO dz23_migrator;');
    expect(code(up)).toContain('REVOKE ALL ON FUNCTION dz23_private.inventory_movement_stamp_xact() FROM PUBLIC;');
  });

  it('os dois gatilhos adiados conferem pela transação de topo (nunca mais pelo xmin) e o do depósito confere a variação', () => {
    const company = body(code(up), 'dz23_private.enforce_inventory_item_stock_ledger()', '$$');
    const location = body(code(up), 'dz23_private.enforce_inventory_location_balance_ledger()', '$balance_ledger$');
    for (const fn of [company, location]) {
      expect(fn).not.toBe('');
      expect(fn).not.toContain('xmin');
      expect(fn).toContain('ledger_xact_id = pg_catalog.pg_current_xact_id()');
      expect(fn).toContain("SET search_path TO 'pg_catalog'");
    }
    expect(location).toContain('v_delta := NEW.on_hand - v_previous;');
    expect(location).toContain('AND movement.quantity = v_delta');
    // O resto do gatilho da empresa é o da B1 (mesmas regras de quantidade, valor e saldo zero).
    const fromB1 = body(code(b1), 'dz23_private.enforce_inventory_item_stock_ledger()', '$$').replace(/m\.xmin = pg_catalog\.pg_current_xact_id\(\)::text::xid/gu, 'm.ledger_xact_id = pg_catalog.pg_current_xact_id()');
    expect(company.replace(/\s+/gu, ' ')).toBe(fromB1.replace(/\s+/gu, ' '));
  });

  it('a conferência final falha fechada (coluna, gatilho, funções, dono de SECURITY DEFINER) e o down volta o corpo da B1 letra por letra', () => {
    for (const marker of ['DZ23_F5_RAZAO_SUBTRANSACAO_COLUMN', 'DZ23_F5_RAZAO_SUBTRANSACAO_TRIGGER', 'DZ23_F5_RAZAO_SUBTRANSACAO_FUNCTION', 'DZ23_F5_RAZAO_SUBTRANSACAO_SECURITY_DEFINER_OWNER']) {
      expect(up).toContain(marker);
    }
    const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim();
    expect(normalize(body(code(down), 'dz23_private.enforce_inventory_item_stock_ledger()', '$$'))).toBe(normalize(body(code(b1), 'dz23_private.enforce_inventory_item_stock_ledger()', '$$')));
    expect(normalize(body(code(down), 'dz23_private.enforce_inventory_location_balance_ledger()', '$balance_ledger$')))
      .toBe(normalize(body(code(b1), 'dz23_private.enforce_inventory_location_balance_ledger()', '$balance_ledger$').replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')));
    expect(code(down)).toContain('DROP TRIGGER trg_inventory_stock_movements_ledger_xact ON public.inventory_stock_movements;');
    expect(code(down)).toContain('ALTER TABLE public.inventory_stock_movements DROP COLUMN ledger_xact_id;');
    expect(down).toContain('DZ23_F5_RAZAO_SUBTRANSACAO_DOWN');
  });
});
