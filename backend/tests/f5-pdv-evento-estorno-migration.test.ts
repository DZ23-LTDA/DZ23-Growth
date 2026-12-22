import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { POS_SHIFT_EVENT_TYPES } from '../api/src/pos/pos.schema.js';

/*
 * F5-D2 / R-F5-10 (estático): todo dinheiro que sai do caixa fica na linha do tempo do turno. A migração
 * 20261213000380_f5_pdv_evento_estorno.sql acrescenta o evento `estorno_venda` (dinheiro devolvido ao cancelar venda, no
 * turno ATUAL do terminal) ao CHECK de pos_shift_events, com valor > 0, o movimento de caixa, a venda e a chave de
 * idempotência obrigatórios. O down/ recusa quando já há evento desse tipo gravado.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
// Junção F5 onda 2: arquivo ausente falha alto (antes virava '' e uma asserção negativa passava por acaso).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261213000380_f5_pdv_evento_estorno.sql', scripts));
const down = read(new URL('down/20261213000380_f5_pdv_evento_estorno.sql', scripts));
const D1_TYPES = ['aberto', 'suprimento', 'sangria', 'fechamento_iniciado', 'fechamento_cancelado', 'fechamento', 'fechamento_forcado', 'reabertura',
  'divergencia_aceita', 'venda_apos_fechamento'];

const typesOf = (sql: string) => [...(/pos_shift_events_type_check CHECK \(\(event_type = ANY \(ARRAY\[([^\]]+)\]/u.exec(sql)?.[1] ?? '').matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1]);

describe('F5-D2 / R-F5-10: migração 20261213000380 (evento do estorno do cancelamento)', () => {
  it('existe com o par down/ e o bloco padrão (lock_timeout, papel dz23_migrator, search_path vazio)', () => {
    expect(up).not.toBe('');
    expect(down).not.toBe('');
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_MIGRATION_ROLE:%'");
      // O motor grava a migração no ledger depois do script: o search_path volta ao padrão no fim.
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('o CHECK de tipos ganha estorno_venda (os da D1 continuam, na mesma ordem) e o código conhece o tipo', () => {
    expect(typesOf(up)).toEqual([...D1_TYPES, 'estorno_venda']);
    expect([...POS_SHIFT_EVENT_TYPES]).toEqual([...D1_TYPES, 'estorno_venda']);
    expect(typesOf(down)).toEqual(D1_TYPES);
  });

  it('estorno_venda exige valor > 0, o movimento de caixa, a venda no payload e a chave de idempotência', () => {
    expect(up).toMatch(/pos_shift_events_amount_check CHECK[^;]*'estorno_venda'::text[^;]*amount_cents > 0/su);
    expect(up).toContain('CONSTRAINT pos_shift_events_refund_check CHECK');
    expect(up).toMatch(/pos_shift_events_refund_check CHECK \(\(event_type <> 'estorno_venda'::text\) OR \(\(cash_movement_id IS NOT NULL\) AND \(idempotency_key IS NOT NULL\) AND \(payload \? 'saleId'::text\)/u);
  });

  it('o down recusa quando há evento estorno_venda gravado (antes de mudar qualquer coisa) e devolve os CHECKs da D1', () => {
    const refuse = down.indexOf("RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_DOWN_COM_EVENTOS:%'");
    expect(refuse).toBeGreaterThan(0);
    expect(refuse).toBeLessThan(down.indexOf('DROP CONSTRAINT pos_shift_events_type_check'));
    expect(down).toContain('DROP CONSTRAINT IF EXISTS pos_shift_events_refund_check');
    expect(down).toMatch(/pos_shift_events_amount_check CHECK \(\(\(event_type = ANY \(ARRAY\['sangria'::text, 'suprimento'::text\]\)\) AND \(amount_cents IS NOT NULL\) AND \(amount_cents > 0\)\)/u);
  });

  it('o bloco final confere os CHECKs (falha fechada) e não toca em RLS, privilégios nem dados', () => {
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_EVENTO_ESTORNO_CHECK:%'");
    for (const forbidden of [/\bGRANT\b/u, /\bREVOKE\b/u, /ROW LEVEL SECURITY/u, /\bUPDATE public\./u, /\bDELETE FROM\b/u]) {
      expect(up).not.toMatch(forbidden);
    }
  });
});
