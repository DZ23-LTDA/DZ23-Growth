import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-B3 (estático): migração 20261213000520_f5_alertas_validade.sql — alertas de vencimento de lote (fonte do sino, padrão
 * F4). Só cria: tabela só-inserção (gatilho reaproveitado da B1), um alerta por (lote, faixa), FK composta para o lote, RLS
 * ENABLE + FORCE por empresa, GRANT mínimo (SELECT, INSERT) ao dz23_app e o bloco final de conferência. O down/ recusa fora
 * de transação e com alerta gravado, antes de mudar qualquer coisa.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261213000520_f5_alertas_validade.sql', scripts));
const down = read(new URL('down/20261213000520_f5_alertas_validade.sql', scripts));

describe('F5-B3: migração 20261213000520 (alertas de validade de lote)', () => {
  it('existe com o par down/ e o bloco padrão (lock_timeout, papel dz23_migrator, search_path vazio e de volta ao padrão)', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('um alerta por (lote, faixa): chave única, FK composta para o lote (com o produto), faixa 0–365 e saldo > 0', () => {
    expect(up).toContain('CREATE TABLE public.inventory_lot_expiry_alerts (');
    expect(up).toContain('CONSTRAINT inventory_lot_expiry_alerts_once_key UNIQUE (tenant_id, company_id, lot_id, threshold_days)');
    expect(up).toMatch(/inventory_lot_expiry_alerts_lot_fkey FOREIGN KEY \(tenant_id, company_id, lot_id, product_id\)\s+REFERENCES public\.inventory_lots \(tenant_id, company_id, id, product_id\)/u);
    expect(up).toContain('CHECK (threshold_days BETWEEN 0 AND 365)');
    expect(up).toContain('CHECK (on_hand > (0)::numeric)');
    expect(up).toContain('on_hand numeric(15,3) NOT NULL');
    // O id vem do TS (determinístico): sem DEFAULT de id aleatório.
    expect(up).toMatch(/\n {4}id uuid NOT NULL,\n/u);
  });

  it('só-inserção: o gatilho da B1 recusa UPDATE, DELETE e TRUNCATE (de todos, inclusive o dono)', () => {
    expect(up).toContain('CREATE TRIGGER trg_inventory_lot_expiry_alerts_append_only BEFORE UPDATE OR DELETE ON public.inventory_lot_expiry_alerts');
    expect(up).toContain('CREATE TRIGGER trg_inventory_lot_expiry_alerts_no_truncate BEFORE TRUNCATE ON public.inventory_lot_expiry_alerts');
    expect(up.match(/EXECUTE FUNCTION dz23_private\.inventory_reject_mutation\(\)/gu)).toHaveLength(2);
    expect(up).not.toMatch(/CREATE (OR REPLACE )?FUNCTION/u);
  });

  it('RLS ENABLE + FORCE por empresa, REVOKE ALL e GRANT SELECT, INSERT ao dz23_app (sem UPDATE/DELETE)', () => {
    expect(up).toContain('ALTER TABLE public.inventory_lot_expiry_alerts ENABLE ROW LEVEL SECURITY;');
    expect(up).toContain('ALTER TABLE public.inventory_lot_expiry_alerts FORCE ROW LEVEL SECURITY;');
    expect(up.match(/current_setting\('dz23\.tenant_id'::text, true\)\) AND \(company_id = pg_catalog\.current_setting\('dz23\.company_id'::text, true\)/gu)).toHaveLength(2);
    expect(up).toContain('REVOKE ALL ON TABLE public.inventory_lot_expiry_alerts FROM PUBLIC;');
    expect(up).toContain('REVOKE ALL ON TABLE public.inventory_lot_expiry_alerts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(up).toContain('GRANT SELECT, INSERT ON TABLE public.inventory_lot_expiry_alerts TO dz23_app;');
    expect(up).not.toMatch(/GRANT[^;]*(UPDATE|DELETE)[^;]*inventory_lot_expiry_alerts/u);
  });

  it('o bloco final confere RLS, políticas, privilégios, gatilhos, o gatilho reaproveitado e o dono de toda SECURITY DEFINER', () => {
    for (const code of ['RLS_MISSING', 'POLICY', 'PRIVILEGE:%:%', 'PRIVILEGE:%:leitura', 'TRIGGER_MISSING:%', 'FUNCTION_UNSAFE:inventory_reject_mutation', 'SECURITY_DEFINER_OWNER:%']) {
      expect(up).toContain(`RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_${code}'`);
    }
  });

  it('não altera tabela existente nem apaga dado', () => {
    for (const forbidden of [/ALTER TABLE public\.(?!inventory_lot_expiry_alerts)/u, /\bDROP\b/u, /\bDELETE FROM\b/u, /\bUPDATE public\./u]) {
      expect(up).not.toMatch(forbidden);
    }
  });

  it('o down recusa fora de transação e com alerta gravado ANTES do DROP', () => {
    const outside = down.indexOf("RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_DOWN_NOT_IN_TRANSACTION'");
    const withRows = down.indexOf("RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_DOWN_COM_ALERTAS:%'");
    const drop = down.indexOf('DROP TABLE public.inventory_lot_expiry_alerts;');
    expect(outside).toBeGreaterThan(0);
    expect(withRows).toBeGreaterThan(outside);
    expect(drop).toBeGreaterThan(withRows);
    // Junção O3: guarda do FIX-F5-O2 (marcador da transação antes, condição no primeiro DO; sem relógio).
    expect(down).toContain(`${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_ALERTAS_VALIDADE_DOWN_NOT_IN_TRANSACTION'`);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(down.indexOf(F5_DOWN_MARKER)).toBeLessThan(down.indexOf(F5_DOWN_GUARD));
    expect(down).not.toContain('transaction_timestamp');
  });
});
