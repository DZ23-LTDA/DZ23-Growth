import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  ACCOUNTING_EVENT_TYPES,
  ACCOUNTING_REVERSAL_TARGETS,
  ACCOUNTING_REVERSAL_TYPES,
  ACCOUNTING_TAX_KINDS,
  ACCOUNTING_VALUE_ROLES,
  INVENTORY_ACCOUNTING_EVENT_TYPES,
} from '../api/src/accounting-events/index.js';

/*
 * F5-H1: migração 20261213001100_f5_evento_contabil_estoque.sql (teste estático; o efeito no banco fica em
 * f5-evento-contabil-estoque.integration.test.ts, banco descartável dz23_f5_h1). ADR-0007 §2.13; ADR-0003:
 *   1. accounting_events_domain_check aceita `inventory`;
 *   2. o gatilho dz23_private.accounting_event_check() passa a aceitar o catálogo do estoque (tipos, papel `valor_estoque`,
 *      ligações `movementIds`/`returnOf`/`costDifferenceCents`, campos da linha produto/depósito/lote/movimento) sem afrouxar
 *      nada da F3/F4, e o estorno do estoque com os alvos;
 *   3. o índice "um estorno por evento" vale para todo domínio menos o `inventory` (o razão garante um estorno por movimento);
 *   4. bloco padrão F5 e o down/ com a guarda e TODAS as mudanças no MESMO DO.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213001100_f5_evento_contabil_estoque.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const between = (text: string, start: string, end: string) => {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThanOrEqual(0);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to);
};

describe('F5-H1: migração do evento contábil do estoque (estático)', () => {
  it('ordena depois da E4 (001050) e antes da L1 (001200); bloco padrão F5: papel, dependências, lock_timeout, search_path vazio', () => {
    expect(name > '20261213001050').toBe(true);
    expect(name < '20261213001200').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_MIGRATION_ROLE:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DEPENDENCY_MISSING'");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/^\s*(BEGIN|COMMIT);/mu);
    expect(code).not.toMatch(/\bCONCURRENTLY\b/u);
    expect(code).not.toMatch(/^\s*(?:LANGUAGE \w+ )?SECURITY DEFINER/mu);
    expect(code).not.toMatch(/\bGRANT\b/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('CHECK de domínio aceita inventory; o estabelecimento continua só no fiscal; nada de coluna ou tabela nova', () => {
    expect(code).toContain("CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance'::text, 'payments'::text, 'banking'::text, 'fiscal'::text, 'inventory'::text])) NOT VALID;");
    expect(code).toContain('ALTER TABLE public.accounting_events VALIDATE CONSTRAINT accounting_events_domain_check;');
    expect(code).not.toContain('accounting_events_establishment_check CHECK');
    expect(code).not.toMatch(/ADD COLUMN|DROP COLUMN|CREATE TABLE|DROP TABLE|ALTER COLUMN/u);
  });

  it('gatilho: o catálogo do banco é o do TypeScript (papéis, estornos e alvos, tipos do estoque, ligações e campos da linha)', () => {
    const check = between(code, 'CREATE OR REPLACE FUNCTION dz23_private.accounting_event_check()', '$check$;');
    expect(check).not.toContain('SECURITY DEFINER');
    expect(check).toContain("SET search_path TO 'pg_catalog'");
    const roles = between(check, 'c_roles CONSTANT text[] := ARRAY[', '];');
    for (const role of ACCOUNTING_VALUE_ROLES) expect(roles).toContain(`'${role}'`);
    const taxKinds = between(check, 'c_tax_kinds CONSTANT text[] := ARRAY[', '];');
    for (const kind of ACCOUNTING_TAX_KINDS) expect(taxKinds).toContain(`'${kind}'`);
    const reversals = between(check, 'c_reversal_types CONSTANT text[] := ARRAY[', '];');
    for (const type of ACCOUNTING_REVERSAL_TYPES) expect(reversals).toContain(`'${type}'`);
    const inventoryTypes = between(check, 'c_inventory_types CONSTANT text[] := ARRAY[', '];');
    for (const type of INVENTORY_ACCOUNTING_EVENT_TYPES) expect(inventoryTypes).toContain(`'${type}'`);
    for (const type of ACCOUNTING_EVENT_TYPES.filter((item) => item.startsWith('fiscal.'))) expect(check).toContain(`'${type}'`);
    const targets = between(check, "WHEN 'inventory.movement.reversed' THEN ARRAY[", ']');
    for (const type of ACCOUNTING_REVERSAL_TARGETS['inventory.movement.reversed']!) expect(targets).toContain(`'${type}'`);
    for (const key of ['movementIds', 'returnOf', 'costDifferenceCents']) expect(check).toContain(`'${key}'`);
    expect(check).toContain("ARRAY['role', 'amountCents', 'basis', 'categoryId', 'costCenterId', 'bankAccountId', 'ledgerEntryId', 'taxKind', 'productId', 'locationId', 'lotId', 'movementId']");
    // Tudo o que a F3 e a F4 conferiam continua conferido.
    for (const keys of ["ARRAY['domain', 'entity', 'entityId', 'eventId']", "ARRAY['actorId', 'actorKind', 'auditAction']",
      "ARRAY['correlationId', 'causationId', 'idempotencyKey']", "ARRAY['money', 'postings']"]) expect(check).toContain(keys);
    for (const hint of ['DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE', 'DZ23_ACCOUNTING_EVENT_REVERSAL_OF_REVERSAL', 'DZ23_ACCOUNTING_EVENT_FISCAL', 'DZ23_ACCOUNTING_EVENT_INVENTORY']) {
      expect(check).toContain(`HINT = '${hint}'`);
    }
    expect(check).toContain("pg_catalog.trunc((line ->> 'amountCents')::numeric)");
    expect(check).toContain("'inventory.purchase_return.posted'");
  });

  it('o corpo da F4-H3 está inteiro dentro do novo (só acréscimos): mesmas conferências de envelope, chaves e soma', () => {
    const f4 = between(read(new URL('20261210001300_f4_evento_contabil_fiscal.sql', scriptsDir)), 'CREATE OR REPLACE FUNCTION dz23_private.accounting_event_check()', '$check$;');
    const check = between(code, 'CREATE OR REPLACE FUNCTION dz23_private.accounting_event_check()', '$check$;');
    for (const piece of [
      "RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_INVALID',\n      DETAIL = 'As colunas do evento contábil não batem com o payload.';",
      'DETAIL = \'payload_sha256 não é o SHA-256 do texto canônico do payload.\';',
      'DETAIL = \'Total do evento diferente da soma das linhas.\';',
      "RAISE EXCEPTION 'ACCOUNTING_EVENT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_ACCOUNTING_EVENT_REVERSAL_OF_REVERSAL',",
      'NEW.recorded_at := pg_catalog.now();',
    ]) {
      expect(f4, piece).toContain(piece);
      expect(check, piece).toContain(piece);
    }
  });

  it('índice de um estorno por evento: o mesmo nome, único, para todo domínio menos o inventory; construído antes de largar o antigo', () => {
    expect(code).toContain("CREATE UNIQUE INDEX accounting_events_one_reversal_key_f5 ON public.accounting_events USING btree (tenant_id, company_id, reversal_of) WHERE ((reversal_of IS NOT NULL) AND (source_domain <> 'inventory'::text));");
    const create = code.indexOf('CREATE UNIQUE INDEX accounting_events_one_reversal_key_f5');
    const drop = code.indexOf('DROP INDEX public.accounting_events_one_reversal_key;');
    const rename = code.indexOf('ALTER INDEX public.accounting_events_one_reversal_key_f5 RENAME TO accounting_events_one_reversal_key;');
    expect(create).toBeGreaterThan(0);
    expect(drop).toBeGreaterThan(create);
    expect(rename).toBeGreaterThan(drop);
  });

  it('conferência final: CHECK validado, gatilho ligado, função INVOKER do migrador sem EXECUTE público, índice, RLS e dono das SECURITY DEFINER', () => {
    const final = code.slice(code.indexOf('DO $f5h1_check$'));
    for (const piece of ['DZ23_F5_EVENTO_CONTABIL_ESTOQUE_CONSTRAINT', 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_TRIGGER_MISSING', 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_FUNCTION_UNSAFE',
      'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_INDEX', 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_RLS', 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DEFINER_OWNER',
      "WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')", 'relrowsecurity AND class_row.relforcerowsecurity', "'search_path=pg_catalog' = ANY (p.proconfig)"]) {
      expect(final, piece).toContain(piece);
    }
  });

  it('down/: marcador da transação, papel e transação conferidos ANTES de tudo, recusa com evento do estoque e todas as mudanças no MESMO DO', () => {
    expect(downCode).toContain("SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);");
    const body = downCode.slice(downCode.indexOf('DO $f5h1_down$'), downCode.lastIndexOf('$f5h1_down$;'));
    const role = body.indexOf("IF CURRENT_USER <> 'dz23_migrator'");
    const transaction = body.indexOf('IF pg_catalog.txid_current_if_assigned() IS NULL');
    const refuse = body.indexOf("RAISE EXCEPTION 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DOWN_HAS_EVENTS:%'");
    const firstChange = body.indexOf('ALTER TABLE public.accounting_events DROP CONSTRAINT');
    expect(role).toBeGreaterThan(0);
    expect(transaction).toBeGreaterThan(role);
    expect(refuse).toBeGreaterThan(transaction);
    expect(firstChange).toBeGreaterThan(refuse);
    expect(body).toContain("source_domain = 'inventory'");
    // Volta exatamente ao que a F4-H3 deixou: o CHECK sem inventory, o corpo do gatilho da 001300 (texto igual) e o índice da 001770.
    expect(body).toContain("CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance'::text, 'payments'::text, 'banking'::text, 'fiscal'::text]))");
    const f4 = between(read(new URL('20261210001300_f4_evento_contabil_fiscal.sql', scriptsDir)), 'CREATE OR REPLACE FUNCTION dz23_private.accounting_event_check()', '$check$;');
    // Comparado com o texto inteiro do arquivo (o corpo tem linhas de comentário, que o `downCode` tira).
    const rawBody = down.slice(down.indexOf('DO $f5h1_down$'), down.lastIndexOf('$f5h1_down$;'));
    expect(rawBody).toContain(f4);
    expect(body).toContain('CREATE UNIQUE INDEX accounting_events_one_reversal_key_f4 ON public.accounting_events USING btree (tenant_id, company_id, reversal_of) WHERE (reversal_of IS NOT NULL)');
    expect(body).toContain('ALTER INDEX public.accounting_events_one_reversal_key_f4 RENAME TO accounting_events_one_reversal_key');
    expect(downCode.slice(downCode.lastIndexOf('$f5h1_down$;') + '$f5h1_down$;'.length).trim()).toBe('SET LOCAL search_path TO DEFAULT;');
  });
});
