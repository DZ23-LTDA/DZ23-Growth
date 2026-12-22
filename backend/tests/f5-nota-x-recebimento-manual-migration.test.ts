import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * FIX-O10B (M-03): migração 20261213001500_f5_nota_x_recebimento_manual.sql (teste estático; o efeito no banco — gatilhos, RLS,
 * só-inserção, ciclo up → down → up — fica em f5-nota-x-recebimento-manual.integration.test.ts, banco descartável dz23_o10b).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213001500_f5_nota_x_recebimento_manual.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const withoutComments = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio; não apaga nem muda dado', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    const code = withoutComments(sql);
    expect(code).not.toMatch(/DELETE FROM|UPDATE public\.|TRUNCATE public|DROP |(CREATE|ALTER) ROLE|BYPASSRLS/u);
  });

  it('dados existentes: conta os casos antigos e avisa antes de travar (não revalida o que já está gravado)', () => {
    const existing = sql.indexOf('DO $o10b_existing$');
    expect(existing).toBeGreaterThan(-1);
    expect(existing).toBeLessThan(sql.indexOf('CREATE TABLE public.purchase_note_receipt_dismissals'));
    expect(sql).toContain("RAISE NOTICE 'DZ23_F5_NOTA_X_RECEBIMENTO_CASOS_ANTIGOS:%'");
  });

  it('tabela nova: RLS ENABLE + FORCE, políticas por empresa, privilégio mínimo (só SELECT e INSERT do app), só inserção', () => {
    expect(sql).toContain('ALTER TABLE public.purchase_note_receipt_dismissals ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.purchase_note_receipt_dismissals FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.purchase_note_receipt_dismissals FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.purchase_note_receipt_dismissals TO dz23_app;');
    expect(sql).toMatch(/CREATE TRIGGER trg_purchase_note_receipt_dismissals_append_only BEFORE UPDATE OR DELETE/u);
    expect(sql).toContain('CONSTRAINT purchase_note_receipt_dismissals_pair_key UNIQUE (tenant_id, company_id, received_fiscal_document_id, receipt_id)');
  });

  it('funções de guarda: SECURITY INVOKER, search_path pg_catalog, dono migrador, sem PUBLIC; gatilhos antes das guardas antigas', () => {
    for (const fn of ['purchase_note_open_manual_receipt_guard', 'purchase_note_receipt_dismissal_append_only']) {
      expect(sql).toMatch(new RegExp(`CREATE FUNCTION dz23_private\\.${fn}\\(\\) RETURNS trigger\\n\\s+LANGUAGE plpgsql\\n\\s+SET search_path TO 'pg_catalog'`, 'u'));
      expect(sql).toContain(`ALTER FUNCTION dz23_private.${fn}() OWNER TO dz23_migrator;`);
      expect(sql).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn}() FROM PUBLIC;`);
    }
    expect(withoutComments(sql)).not.toContain('SECURITY DEFINER');
    expect(sql).toContain('CREATE TRIGGER trg_purchase_xml_entries_a_open_manual_receipt BEFORE INSERT ON public.purchase_xml_entries');
    expect(sql).toContain('CREATE TRIGGER trg_fiscal_received_documents_a_open_manual_receipt BEFORE UPDATE OF payable_document_id ON public.fiscal_received_documents');
    // Gatilho BEFORE: coluna gerada (tenant_key) ainda não existe em NEW.
    expect(withoutComments(sql)).not.toMatch(/NEW\.(tenant|company)_key/u);
    expect(sql).toContain("RAISE EXCEPTION 'PURCHASE_NOTE_OPEN_MANUAL_RECEIPT' USING ERRCODE = '23514'");
  });

  it('a regra do banco é a do app: 90 dias antes ou depois da emissão, manual confirmado sem nota, não dispensado, nota sem entrada', () => {
    const guard = sql.slice(sql.indexOf('CREATE FUNCTION dz23_private.purchase_note_open_manual_receipt_guard'), sql.indexOf('ALTER FUNCTION dz23_private.purchase_note_open_manual_receipt_guard'));
    for (const piece of ["r.source = 'manual'", "r.status = 'confirmado'", 'r.received_fiscal_document_id IS NULL', "interval '90 days'", 'purchase_note_receipt_dismissals', 'purchase_xml_entries']) {
      expect(guard, piece).toContain(piece);
    }
    const app = read(new URL('../api/src/purchases/payables/open-manual-receipts.ts', import.meta.url));
    for (const piece of ["r.source = 'manual'", "r.status = 'confirmado'", 'r.received_fiscal_document_id IS NULL', "interval '90 days'", 'purchase_note_receipt_dismissals', 'purchase_xml_entries']) {
      expect(app, piece).toContain(piece);
    }
  });

  it('a conferência final falha fechada (RLS, políticas, privilégios, gatilhos, funções)', () => {
    const check = sql.slice(sql.indexOf('DO $o10b_check$'));
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'TRIGGER_MISSING', 'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC']) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_${code}`);
    }
  });

  it('down/: guarda de papel e de transação no MESMO bloco DO, antes de qualquer mudança; recusa com decisão gravada', () => {
    const code = withoutComments(down);
    const guard = `${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION'`;
    expect(code).toContain(guard);
    expect(code.indexOf(F5_DOWN_MARKER)).toBeLessThan(code.indexOf(guard));
    expect(code.indexOf("RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_MIGRATION_ROLE")).toBeLessThan(code.indexOf(guard));
    expect(code.indexOf("RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_DOWN_HAS_ROWS")).toBeGreaterThan(code.indexOf(guard));
    for (const change of ['DROP TRIGGER', 'DROP TABLE', 'DROP FUNCTION']) expect(code.indexOf(change), change).toBeGreaterThan(code.indexOf('DOWN_HAS_ROWS'));
    // Um só bloco DO com todas as mudanças.
    expect(code.match(/^DO \$/gmu)).toHaveLength(1);
  });
});
