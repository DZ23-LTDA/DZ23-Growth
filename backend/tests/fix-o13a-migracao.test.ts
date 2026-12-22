import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * FIX-O13A (R2-M-01): migração 20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql (teste estático; o efeito no banco —
 * recusa do confirm sem a conferência do app, UPDATE direto do app, "outra compra", ciclo up → down → up — fica em
 * fix-o13a-nota-xml-antes-do-recebimento.integration.test.ts, banco descartável dz23_o13a).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const withoutComments = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const FUNCTION = 'dz23_private.purchase_receipt_note_entered_by_xml_guard';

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
    const existing = sql.indexOf('DO $o13a_existing$');
    expect(existing).toBeGreaterThan(-1);
    expect(existing).toBeLessThan(sql.indexOf(`CREATE FUNCTION ${FUNCTION}`));
    expect(sql).toContain("RAISE NOTICE 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_CASOS_ANTIGOS:%'");
  });

  it('função de guarda: SECURITY INVOKER, search_path pg_catalog, dono migrador, sem PUBLIC; gatilho na confirmação, antes das guardas antigas', () => {
    expect(sql).toMatch(/CREATE FUNCTION dz23_private\.purchase_receipt_note_entered_by_xml_guard\(\) RETURNS trigger\n\s+LANGUAGE plpgsql\n\s+SET search_path TO 'pg_catalog'/u);
    expect(sql).toContain(`ALTER FUNCTION ${FUNCTION}() OWNER TO dz23_migrator;`);
    expect(sql).toContain(`REVOKE ALL ON FUNCTION ${FUNCTION}() FROM PUBLIC;`);
    expect(withoutComments(sql)).not.toContain('SECURITY DEFINER');
    expect(sql).toContain('CREATE TRIGGER trg_purchase_receipts_a_note_entered_by_xml BEFORE UPDATE OF status ON public.purchase_receipts');
    // Ordem alfabética: antes da guarda geral da tabela. JUNÇÃO O14 (T-O13-02): os DOIS nomes são lidos do SQL (esta migração e
    // a 000500, que criou a guarda geral), não literais do teste — renomear o gatilho no SQL derruba a conferência.
    const triggerOn = (text: string, timing: string) => [...withoutComments(text).matchAll(new RegExp(`CREATE TRIGGER (\\w+) ${timing}[^;]*?ON public\\.purchase_receipts`, 'gu'))].map((match) => match[1]!);
    const [newGuard] = triggerOn(sql, 'BEFORE UPDATE OF status');
    const [generalGuard] = triggerOn(read(new URL('20261213000500_f5_recebimentos.sql', scriptsDir)), 'BEFORE INSERT OR UPDATE');
    expect(newGuard).toBeDefined();
    expect(generalGuard).toBe('trg_purchase_receipts_guard');
    expect(newGuard! < generalGuard!, `${newGuard} precisa vir antes de ${generalGuard}`).toBe(true);
    expect(withoutComments(sql)).not.toMatch(/NEW\.(tenant|company)_key/u);
    expect(sql).toContain("RAISE EXCEPTION 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED' USING ERRCODE = '23514'");
  });

  it('a regra do banco é a do app: entrada por XML (entrada_xml) depois da abertura do recebimento, mesmo fornecedor, 90 dias, pedido, não dispensada', () => {
    const guard = sql.slice(sql.indexOf(`CREATE FUNCTION ${FUNCTION}`), sql.indexOf(`ALTER FUNCTION ${FUNCTION}`));
    for (const piece of ["NEW.source <> 'manual'", "NEW.status <> 'confirmado'", "OLD.status = 'confirmado'", 'NEW.received_fiscal_document_id IS NOT NULL',
      "e.kind = 'entrada_xml'", '(NEW.purchase_order_id IS NULL OR e.purchase_order_id IS NULL)', 'xr.created_at > NEW.created_at', "interval '90 days'", 'purchase_note_receipt_dismissals',
      'x.receipt_id = NEW.id']) {
      expect(guard, piece).toContain(piece);
    }
    const app = read(new URL('../api/src/purchases/payables/open-manual-receipts.ts', import.meta.url));
    const entered = app.slice(app.indexOf('async enteredNotesFor(tx: DatabaseTransaction'));
    for (const piece of ["e.kind = 'entrada_xml'", "interval '90 days'", 'purchase_note_receipt_dismissals', 'AND e.purchase_order_id IS NULL', 'xr.created_at > ', 'FOR UPDATE OF d', 'ORDER BY d.id']) {
      expect(entered, piece).toContain(piece);
    }
  });

  it('a conferência final falha fechada (gatilho, função segura, sem PUBLIC, RLS ENABLE + FORCE nas tabelas que a regra lê)', () => {
    const check = sql.slice(sql.indexOf('DO $o13a_check$'));
    for (const code of ['TRIGGER_MISSING', 'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'RLS_MISSING']) {
      expect(check, code).toContain(`RAISE EXCEPTION 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_${code}`);
    }
    for (const table of ['public.purchase_receipts', 'public.purchase_xml_entries', 'public.purchase_note_receipt_dismissals']) expect(check, table).toContain(`'${table}'`);
    expect(check).toContain('c.relrowsecurity AND c.relforcerowsecurity');
  });

  it('down/: guarda de papel e de transação no MESMO bloco DO, antes de qualquer mudança; um só bloco DO', () => {
    const code = withoutComments(down);
    const guard = `${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION'`;
    expect(code).toContain(guard);
    expect(code.indexOf(F5_DOWN_MARKER)).toBeLessThan(code.indexOf(guard));
    expect(code.indexOf("RAISE EXCEPTION 'DZ23_F5_NOTA_XML_X_RECEBIMENTO_MIGRATION_ROLE")).toBeLessThan(code.indexOf(guard));
    for (const change of ['DROP TRIGGER', 'DROP FUNCTION']) expect(code.indexOf(change), change).toBeGreaterThan(code.indexOf(guard));
    expect(code.match(/^DO \$/gmu)).toHaveLength(1);
  });
});
