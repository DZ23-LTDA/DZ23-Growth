import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * FIX-O11A (REQ-F5-011, caminho inverso): migração 20261213001600_f5_conta_da_nota_x_recebimento_manual.sql (teste estático; o
 * efeito no banco — gatilho por SQL direto do app, "outra compra", ciclo up → down → up — fica em
 * f5-o11a-conta-inversa.integration.test.ts, banco descartável dz23_o11a).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const withoutComments = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio; não apaga nem muda dado; nenhuma tabela nem GRANT novo', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    const code = withoutComments(sql);
    expect(code).not.toMatch(/DELETE FROM|UPDATE public\.|TRUNCATE public|DROP |(CREATE|ALTER) ROLE|BYPASSRLS|CREATE TABLE|GRANT /u);
  });

  it('dados existentes: conta os casos antigos e avisa ANTES de travar (não revalida o que já está gravado)', () => {
    const existing = sql.indexOf('DO $o11a_existing$');
    expect(existing).toBeGreaterThan(-1);
    expect(existing).toBeLessThan(sql.indexOf('CREATE FUNCTION dz23_private.purchase_receipt_open_note_payable_guard'));
    expect(sql).toContain("RAISE NOTICE 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_CASOS_ANTIGOS:%'");
  });

  it('função de guarda: SECURITY INVOKER, search_path pg_catalog, dono migrador, sem PUBLIC; gatilho antes das guardas antigas', () => {
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.purchase_receipt_open_note_payable_guard\(\) RETURNS trigger\n\s+LANGUAGE plpgsql\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain('ALTER FUNCTION dz23_private.purchase_receipt_open_note_payable_guard() OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.purchase_receipt_open_note_payable_guard() FROM PUBLIC;');
    expect(withoutComments(sql)).not.toContain('SECURITY DEFINER');
    expect(sql).toContain('CREATE TRIGGER trg_purchase_receipts_a_open_note_payable BEFORE UPDATE OF payable_document_id ON public.purchase_receipts');
    expect(withoutComments(sql)).not.toMatch(/NEW\.(tenant|company)_key/u);
    expect(sql).toContain("RAISE EXCEPTION 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE' USING ERRCODE = '23514'");
  });

  it('a regra do banco é a do app: conta da F4 (nota_recebida), nota sem entrada, 90 dias, não dispensada para este recebimento', () => {
    const guard = sql.slice(sql.indexOf('CREATE FUNCTION dz23_private.purchase_receipt_open_note_payable_guard'), sql.indexOf('ALTER FUNCTION dz23_private.purchase_receipt_open_note_payable_guard'));
    for (const piece of ["NEW.source <> 'manual'", "c.origin = 'compra'", "f.origin = 'nota_recebida'", "interval '90 days'", 'purchase_note_receipt_dismissals', 'purchase_xml_entries',
      'x.receipt_id = NEW.id']) {
      expect(guard, piece).toContain(piece);
    }
    const app = read(new URL('../api/src/purchases/payables/open-manual-receipts.ts', import.meta.url));
    const reverse = app.slice(app.indexOf('async openNotesFor(tx: DatabaseTransaction'));
    for (const piece of ["f.origin = 'nota_recebida'", "interval '90 days'", 'purchase_note_receipt_dismissals', 'purchase_xml_entries', 'FOR UPDATE OF d']) {
      expect(reverse, piece).toContain(piece);
    }
  });

  it('a conferência final falha fechada (gatilho, função segura, sem PUBLIC, RLS da tabela das decisões)', () => {
    const check = sql.slice(sql.indexOf('DO $o11a_check$'));
    for (const code of ['TRIGGER_MISSING', 'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'RLS_MISSING']) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_${code}`);
    }
  });

  it('down/: guarda de papel e de transação no MESMO bloco DO, antes de qualquer mudança; um só bloco DO', () => {
    const code = withoutComments(down);
    const guard = `${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION'`;
    expect(code).toContain(guard);
    expect(code.indexOf(F5_DOWN_MARKER)).toBeLessThan(code.indexOf(guard));
    expect(code.indexOf("RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_MIGRATION_ROLE")).toBeLessThan(code.indexOf(guard));
    for (const change of ['DROP TRIGGER', 'DROP FUNCTION']) expect(code.indexOf(change), change).toBeGreaterThan(code.indexOf(guard));
    expect(code.match(/^DO \$/gmu)).toHaveLength(1);
  });
});
