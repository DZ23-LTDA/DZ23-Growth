import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F3-FIX16: a migração 20261203001902 (pagamento agendado trava a parcela; trilha do cancelamento do item; estorno de
 * baixa conciliada recusado) e o down dela (texto). O comportamento no Postgres está em f3-fix16.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261203001902_f3_fix16_pagamento_agendado.sql';
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F3-FIX16: migração 001902', () => {
  it('existe com o down/, no padrão do motor (lock_timeout, só o migrador, search_path vazio, sem BEGIN/COMMIT, sem mexer em linha)', () => {
    expect(existsSync(new URL(NAME, scripts))).toBe(true);
    expect(existsSync(new URL(`down/${NAME}`, scripts))).toBe(true);
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/mu);
    expect(sql).not.toMatch(/^\s*(UPDATE|DELETE|INSERT)\b/imu);
    expect(sql).not.toMatch(/SECURITY DEFINER/u);
  });

  it('as guardas: baixa (menos a do próprio lote), parcela (cancelar/renegociar/vencimento), título e estorno de baixa conciliada', () => {
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain("CREATE TRIGGER trg_fin_settlements_payment_agendado_guard BEFORE INSERT ON public.fin_settlements FOR EACH ROW\n  WHEN ((NEW.kind = 'baixa'::text))");
    expect(sql).toContain('CREATE TRIGGER trg_fin_installments_scheduled_payment_guard BEFORE UPDATE OF status, due_date ON public.fin_installments FOR EACH ROW');
    expect(sql).toContain('CREATE TRIGGER trg_fin_documents_scheduled_payment_guard BEFORE UPDATE OF status ON public.fin_documents FOR EACH ROW');
    expect(sql).toContain("CREATE TRIGGER trg_fin_settlements_reversal_reconciled_guard BEFORE INSERT ON public.fin_settlements FOR EACH ROW\n  WHEN ((NEW.kind = 'estorno'::text))");
    // Roda antes da guarda da baixa manual (001750): os gatilhos BEFORE do mesmo evento rodam por nome.
    expect('trg_fin_settlements_payment_agendado_guard' < 'trg_fin_settlements_payment_batch_guard').toBe(true);
    expect(sql).toContain("IF NEW.source = 'lote' AND v_provider_payment_id IS NOT NULL AND NEW.source_ref IS NOT DISTINCT FROM v_provider_payment_id THEN");
    expect(sql).toContain("'Esta parcela está num pagamento agendado no lote nº %s. Cancele o pagamento agendado antes.'");
    expect(sql).toContain("DETAIL = 'Esta baixa está conciliada com o extrato. Desfaça a conciliação antes de estornar.'");
    for (const fn of ['f3_settlement_scheduled_payment_guard', 'f3_installment_scheduled_payment_guard', 'f3_document_scheduled_payment_guard', 'f3_settlement_reversal_reconciled_guard']) {
      expect(sql).toContain(`ALTER FUNCTION dz23_private.${fn}() OWNER TO dz23_migrator;`);
      expect(sql).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn}() FROM PUBLIC;`);
    }
  });

  it('item do lote: trilha do cancelamento (as três juntas, só no cancelado) e agendado → cancelado só com ela', () => {
    const sql = code(read(new URL(NAME, scripts)));
    expect(sql).toContain('ADD COLUMN cancelled_at timestamp with time zone,');
    expect(sql).toContain('fin_payment_batch_items_cancel_trail_check');
    expect(sql).toContain('GRANT UPDATE (cancelled_at, cancelled_by, cancel_reason) ON TABLE public.fin_payment_batch_items TO dz23_app;');
    expect(sql).toContain("OR (OLD.status = 'agendado' AND NEW.status = 'cancelado' AND v_trail)");
  });

  it('down: recusa fora de transação, sem o migrador e com trilha gravada; tudo num DO; volta a guarda da 001400', () => {
    const down = read(new URL(`down/${NAME}`, scripts));
    expect(down).toContain('DZ23_F3_FIX16_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F3_FIX16_DOWN_MIGRATION_ROLE');
    expect(down).toContain('DZ23_F3_FIX16_DOWN_HAS_ROWS');
    for (const trigger of ['trg_fin_settlements_payment_agendado_guard', 'trg_fin_installments_scheduled_payment_guard', 'trg_fin_documents_scheduled_payment_guard',
      'trg_fin_settlements_reversal_reconciled_guard']) expect(down).toContain(`DROP TRIGGER ${trigger}`);
    expect(down).toContain('DROP COLUMN cancelled_at, DROP COLUMN cancelled_by, DROP COLUMN cancel_reason');
    // O corpo restaurado é o da 001400 (sem a trilha).
    const original = /CREATE FUNCTION dz23_private\.fin_payment_batch_item_guard\(\)[\s\S]*?\$guard\$;/u.exec(read(new URL('20261203001400_f3_lotes_e_alcadas.sql', scripts)))![0];
    expect(down).toContain(original.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION'));
  });
});
