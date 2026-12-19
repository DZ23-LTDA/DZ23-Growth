import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ACCOUNTING_EVENT_TYPES,
  ACCOUNTING_REVERSAL_TYPES,
  ACCOUNTING_TAX_KINDS,
  ACCOUNTING_VALUE_ROLES,
} from '../api/src/accounting-events/index.js';

/*
 * F4-H3: a migração 20261210001300 (texto). O comportamento no Postgres está em f4-evento-contabil-fiscal.integration.test.ts.
 * O banco precisa aceitar exatamente o catálogo do TypeScript (domínio fiscal, papéis, ligações, tributo por linha,
 * estornos fiscais), sem afrouxar nada da F3 e sem nova função SECURITY DEFINER.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261210001300_f4_evento_contabil_fiscal.sql';
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const between = (text: string, start: string, end: string) => {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThanOrEqual(0);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to);
};

describe(`F4-H3: migração ${name}`, () => {
  it('padrão do motor: lock_timeout, só o migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('DZ23_F4_EVENTO_CONTABIL_FISCAL_MIGRATION_ROLE');
    expect(sql).toContain('DZ23_F4_EVENTO_CONTABIL_FISCAL_DEPENDENCY_MISSING');
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/mu);
    // Nenhuma função nova SECURITY DEFINER (o texto só cita a conferência do dono delas).
    expect(sql).not.toMatch(/^\s*(?:LANGUAGE \w+ )?SECURITY DEFINER/mu);
  });

  it('CHECK de domínio aceita fiscal; estabelecimento só no evento fiscal (uuid); nada mais muda na tabela', () => {
    expect(sql).toContain("CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance'::text, 'payments'::text, 'banking'::text, 'fiscal'::text]))");
    expect(sql).toMatch(/accounting_events_establishment_check CHECK \(establishment_id IS NULL OR \(source_domain = 'fiscal'::text AND establishment_id ~ /u);
    expect(sql).not.toMatch(/ADD COLUMN|DROP COLUMN|CREATE TABLE|DROP TABLE|ALTER COLUMN/u);
  });

  it('gatilho: o catálogo do banco é o do TypeScript (papéis, tipos de estorno, tributos), tributo por linha e ambiente fiscal', () => {
    const check = between(sql, 'CREATE OR REPLACE FUNCTION dz23_private.accounting_event_check()', '$check$;');
    expect(check).not.toContain('SECURITY DEFINER');
    expect(check).toContain("SET search_path TO 'pg_catalog'");
    // O catálogo da F4 (sem o que a F5-H1 acrescentou depois: papel `valor_estoque` e o estorno do estoque, conferidos em
    // f5-evento-contabil-estoque-migration.test.ts sobre a 20261213001100).
    const roles = between(check, 'c_roles CONSTANT text[] := ARRAY[', '];');
    for (const role of ACCOUNTING_VALUE_ROLES.filter((item) => item !== 'valor_estoque')) expect(roles).toContain(`'${role}'`);
    const taxKinds = between(check, 'c_tax_kinds CONSTANT text[] := ARRAY[', '];');
    for (const kind of ACCOUNTING_TAX_KINDS) expect(taxKinds).toContain(`'${kind}'`);
    const reversals = between(check, 'c_reversal_types CONSTANT text[] := ARRAY[', '];');
    for (const type of ACCOUNTING_REVERSAL_TYPES.filter((item) => !item.startsWith('inventory.'))) expect(reversals).toContain(`'${type}'`);
    for (const type of ACCOUNTING_EVENT_TYPES.filter((item) => item.startsWith('fiscal.'))) expect(check).toContain(`'${type}'`);
    for (const key of ['fiscalDocumentId', 'accessKey', 'fiscalEnvironment', 'fiscalModel', 'fiscalPurpose', 'calculationId', 'returnedDocumentId',
      'receivedDocumentId', 'taxKind']) expect(check).toContain(`'${key}'`);
    expect(check).toContain("ARRAY['role', 'amountCents', 'basis', 'categoryId', 'costCenterId', 'bankAccountId', 'ledgerEntryId', 'taxKind']");
    // Tudo o que a F3 conferia continua conferido.
    for (const keys of ["ARRAY['domain', 'entity', 'entityId', 'eventId']", "ARRAY['actorId', 'actorKind', 'auditAction']",
      "ARRAY['correlationId', 'causationId', 'idempotencyKey']", "ARRAY['money', 'postings']"]) expect(check).toContain(keys);
    expect(check).toContain("HINT = 'DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE'");
    expect(check).toContain("HINT = 'DZ23_ACCOUNTING_EVENT_REVERSAL_OF_REVERSAL'");
    expect(check).toContain("HINT = 'DZ23_ACCOUNTING_EVENT_FISCAL'");
    expect(check).toContain("pg_catalog.trunc((line ->> 'amountCents')::numeric)");
  });

  it('conferência final: constraints, gatilho INVOKER do migrador sem EXECUTE público e dono de toda SECURITY DEFINER', () => {
    const final = sql.slice(sql.indexOf('DO $f4h3_check$'));
    expect(final).toContain('DZ23_F4_EVENTO_CONTABIL_FISCAL_CONSTRAINT');
    expect(final).toContain('DZ23_F4_EVENTO_CONTABIL_FISCAL_FUNCTION_UNSAFE');
    expect(final).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(final).toContain('DZ23_F4_EVENTO_CONTABIL_FISCAL_DEFINER_OWNER');
  });

  it('down: só como migrador; recusa com evento fiscal ou de retenção gravado; volta o corpo da 001797 (texto igual) e os CHECKs da 001770', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toMatch(/PERFORM 1 FROM public\.accounting_events[\s\S]*IF FOUND THEN\s+RAISE EXCEPTION 'DZ23_F4_EVENTO_CONTABIL_FISCAL_DOWN_HAS_EVENTS'/u);
    const fix8 = between(read(resolve(scripts, '20261203001797_f3_fix8_evento_contabil_e_guarda.sql')), 'CREATE OR REPLACE FUNCTION dz23_private.accounting_event_check()', '$check$;');
    expect(down).toContain(fix8);
    expect(down).toContain("CONSTRAINT accounting_events_domain_check CHECK (source_domain = ANY (ARRAY['finance'::text, 'payments'::text, 'banking'::text]))");
    expect(down).toContain('CONSTRAINT accounting_events_establishment_check CHECK (establishment_id IS NULL)');
  });
});
