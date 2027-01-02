import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * R27 DIN-1 (estático): migração 20261228000200_r27_trava_do_mes.sql e o down/. A prova no Postgres real (recusa por qualquer caminho,
 * corrida, isolamento, ciclo) fica em r27-din1-trava-do-mes.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261228000200_r27_trava_do_mes.sql';
const code = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n').split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
};
const FUNCTIONS = ['fin_period_lock_key', 'fin_period_closed_through', 'fin_period_lock_exclusive', 'fin_period_refuse', 'fin_period_movement_guard', 'fin_period_document_guard',
  'fin_period_document_part_guard', 'fin_period_bank_account_guard', 'fin_period_pos_guard', 'fin_period_lock_event_apply', 'fin_late_fact_guard'];

describe('R27 DIN-1: migração 20261228000200 (trava do mês no financeiro)', () => {
  const up = code(new URL(NAME, scriptsDir));
  const down = code(new URL(`down/${NAME}`, scriptsDir));
  const flat = up.replace(/\s+/gu, ' ');

  it('bloco padrão: lock_timeout curto, search_path vazio e guarda do papel antes de mudar', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(up.indexOf('DZ23_R27_TRAVA_DO_MES_MIGRATION_ROLE')).toBeLessThan(up.search(/^CREATE /mu));
  });

  it('não muda linha gravada: nenhum UPDATE, DELETE ou TRUNCATE de tabela e nenhum gatilho desligado', () => {
    expect(up).not.toMatch(/^\s*(?:UPDATE|DELETE|TRUNCATE)\s+(?:FROM\s+)?public\./imu);
    expect(up).not.toMatch(/DISABLE TRIGGER|NO FORCE|ALTER COLUMN/u);
  });

  it('todo lançamento com data passa pela trava', () => {
    for (const [table, when, fn] of [['fin_ledger_entries', 'INSERT', "fin_period_movement_guard('entry_date')"], ['fin_settlements', 'INSERT', "fin_period_movement_guard('paid_on')"],
      ['fin_transfers', 'INSERT', "fin_period_movement_guard('transfer_date')"], ['fin_documents', 'INSERT OR UPDATE OR DELETE', 'fin_period_document_guard()'],
      ['fin_allocations', 'INSERT OR UPDATE OR DELETE', 'fin_period_document_part_guard()'], ['fin_installments', 'DELETE', 'fin_period_document_part_guard()'],
      ['fin_bank_accounts', 'INSERT OR UPDATE OR DELETE', 'fin_period_bank_account_guard()'], ['pos_finance_ledger_entries', 'INSERT OR UPDATE OR DELETE', 'fin_period_pos_guard()']] as const) {
      expect(flat, table).toContain(`CREATE TRIGGER trg_${table}_period BEFORE ${when} ON public.${table} FOR EACH ROW EXECUTE FUNCTION dz23_private.${fn};`);
    }
  });

  it('quem grava pega a trava compartilhada antes de ler; quem fecha pega a exclusiva', () => {
    const body = (name: string) => up.slice(up.indexOf(`CREATE FUNCTION dz23_private.${name}(`)).split('$$')[1]!;
    const reader = body('fin_period_closed_through');
    expect(reader.indexOf('pg_advisory_xact_lock_shared')).toBeGreaterThan(0);
    expect(reader.indexOf('pg_advisory_xact_lock_shared')).toBeLessThan(reader.indexOf('SELECT l.closed_through'));
    expect(body('fin_period_lock_exclusive')).toContain('pg_catalog.pg_advisory_xact_lock(');
    const apply = body('fin_period_lock_event_apply');
    expect(apply.indexOf('fin_period_lock_exclusive')).toBeLessThan(apply.indexOf('SELECT l.closed_through'));
  });

  it('reabrir exige motivo; histórico só de inserção; o app não grava em fin_period_locks', () => {
    expect(up).toContain("CHECK ((action = 'fechar' OR reason IS NOT NULL)");
    expect(up).toContain('CREATE TRIGGER trg_fin_period_lock_events_append_only BEFORE DELETE OR UPDATE ON public.fin_period_lock_events');
    expect(up.match(/^GRANT .+$/gmu)).toEqual([
      'GRANT INSERT ON TABLE public.fin_period_lock_events TO dz23_app;',
      'GRANT INSERT ON TABLE public.fin_late_facts TO dz23_app;',
      'GRANT UPDATE (status, resolved_by, resolved_at, resolution_note) ON TABLE public.fin_late_facts TO dz23_app;',
    ]);
  });

  it('valores em centavos inteiros (bigint) e chaves por inquilino e empresa', () => {
    expect(up).toContain('amount_cents bigint NOT NULL');
    expect(up).not.toMatch(/\b(?:numeric|real|double precision|money)\b/u);
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id)');
    for (const unique of up.match(/UNIQUE \([^)]*\)/gu) ?? []) expect(unique).toMatch(/^UNIQUE \(tenant_id, company_id, /u);
  });

  it('funções: search_path fixo, uma só SECURITY DEFINER (a que muda a trava)', () => {
    expect([...up.matchAll(/CREATE FUNCTION dz23_private\.(\w+)\(/gu)].map((match) => match[1])).toEqual(FUNCTIONS);
    expect(up.match(/SET search_path TO 'pg_catalog'/gu)).toHaveLength(FUNCTIONS.length);
    expect(up.match(/SECURITY DEFINER/gu)).toHaveLength(1);
    expect(up.slice(up.indexOf('CREATE FUNCTION dz23_private.fin_period_lock_event_apply'), up.indexOf('SECURITY DEFINER'))).not.toContain('$$');
  });

  it('o bloco final falha fechado', () => {
    const check = up.slice(up.indexOf('DO $r27din1_check$'));
    for (const piece of ['relforcerowsecurity', 'pg_policy', 'has_table_privilege', 'has_column_privilege', 'tgenabled', 'proconfig', 'prosecdef', 'acl.grantee = 0', "RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_CHECK:%'"]) {
      expect(check, piece).toContain(piece);
    }
  });

  it('down: guarda da transação e dos dados antes do primeiro DROP; nada de CASCADE', () => {
    const order = ['DZ23_R27_TRAVA_DO_MES_DOWN_NOT_IN_TRANSACTION', 'DZ23_R27_TRAVA_DO_MES_DOWN_COM_DADOS', 'DROP '].map((piece) => down.indexOf(piece));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(down).not.toMatch(/\bCASCADE\b|\bDELETE FROM\b|\bUPDATE public\./iu);
  });
});