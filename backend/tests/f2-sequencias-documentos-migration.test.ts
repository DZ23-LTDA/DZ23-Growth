import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DOCUMENT_SEQUENCE_KINDS } from '../api/src/sequences/index.js';

/*
 * F2-A3: migração 20261202000200_f2_sequencias_documentos.sql (numeração sem buraco). Teste
 * estático; o efeito no banco real (concorrência, rollback sem buraco, empresa B sem acesso à
 * sequência da A) fica em document-sequence.integration.test.ts, banco descartável dz23_f2_a3.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000200_f2_sequencias_documentos.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public/u);
  });

  it('tabela document_sequences: chave (tenant_id, company_id, kind), 4 tipos e next_value > 0', () => {
    const table = block(sql, 'CREATE TABLE public.document_sequences (', '\n);');
    expect(table).toMatch(/\n\s+tenant_id text NOT NULL,/u);
    expect(table).toMatch(/\n\s+company_id text NOT NULL,/u);
    expect(table).toMatch(/\n\s+kind text NOT NULL,/u);
    expect(table).toMatch(/\n\s+next_value bigint DEFAULT 1 NOT NULL,/u);
    expect(table).toMatch(/\n\s+updated_at timestamp with time zone DEFAULT now\(\) NOT NULL,/u);
    expect(table).toContain('CONSTRAINT document_sequences_pkey PRIMARY KEY (tenant_id, company_id, kind)');
    expect(table).toContain('CONSTRAINT document_sequences_next_value_check CHECK (next_value > 0)');
    const kinds = table.match(/CONSTRAINT document_sequences_kind_check CHECK \(kind IN \(([^)]*)\)\)/u);
    expect(kinds?.[1]?.split(',').map((kind) => kind.trim().replace(/'/gu, ''))).toEqual([...DOCUMENT_SEQUENCE_KINDS]);
    expect(table).toContain('CONSTRAINT document_sequences_scope_check CHECK');
  });

  it('RLS ligado e forçado; app lê, insere e atualiza só na empresa da transação; migrador tem política própria', () => {
    expect(sql).toContain('ALTER TABLE public.document_sequences ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.document_sequences FORCE ROW LEVEL SECURITY;');
    const scope = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";
    const select = block(sql, 'CREATE POLICY document_sequences_app_select ON public.document_sequences', ';');
    expect(select).toContain('FOR SELECT TO dz23_app');
    expect(select).toContain(`USING (${scope})`);
    const insert = block(sql, 'CREATE POLICY document_sequences_app_insert ON public.document_sequences', ';');
    expect(insert).toContain('FOR INSERT TO dz23_app');
    expect(insert).toContain(`WITH CHECK (${scope})`);
    const update = block(sql, 'CREATE POLICY document_sequences_app_update ON public.document_sequences', ';');
    expect(update).toContain('FOR UPDATE TO dz23_app');
    expect(update).toContain(`USING (${scope})`);
    expect(update).toContain(`WITH CHECK (${scope})`);
    expect(sql).toContain('CREATE POLICY document_sequences_migrator ON public.document_sequences TO dz23_migrator');
    // Apagar a linha reiniciaria a numeração (número repetido): não há política nem privilégio de DELETE.
    expect(sql).not.toMatch(/document_sequences_app_delete/u);
    expect(sql.match(/CREATE POLICY /gu)).toHaveLength(4);
  });

  it('privilégio mínimo: REVOKE geral, app só SELECT/INSERT e UPDATE de next_value e updated_at', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.document_sequences FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.document_sequences FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect(sql).toContain('GRANT SELECT, INSERT ON TABLE public.document_sequences TO dz23_app;');
    expect(sql).toContain('GRANT UPDATE (next_value, updated_at) ON TABLE public.document_sequences TO dz23_app;');
    expect(sql.match(/^GRANT /gmu)).toHaveLength(2);
    expect(sql).not.toMatch(/GRANT [^;]*(DELETE|TRUNCATE|REFERENCES|TRIGGER)[^;]*public\.document_sequences/u);
  });

  it('gatilho: número nunca volta, chave imutável e updated_at carimbado', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.document_sequences_guard()', '$guard$;');
    expect(fn).toMatch(/LANGUAGE plpgsql\n\s+SET search_path TO 'pg_catalog'/u);
    expect(fn).toContain('NEW.next_value < OLD.next_value');
    expect(fn).toContain("RAISE EXCEPTION 'SEQUENCE_CANNOT_GO_BACK'");
    expect(fn).toContain("RAISE EXCEPTION 'SEQUENCE_KEY_IMMUTABLE'");
    expect(fn).toContain('NEW.updated_at := pg_catalog.now();');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.document_sequences_guard() FROM PUBLIC;');
    expect(sql).toContain('CREATE TRIGGER trg_document_sequences_guard BEFORE UPDATE ON public.document_sequences FOR EACH ROW EXECUTE FUNCTION dz23_private.document_sequences_guard();');
  });

  it('conferência final falha fechada (RLS forçado, 4 políticas, privilégios e gatilho)', () => {
    const check = block(sql, 'DO $f2_sequencias_check$', '$f2_sequencias_check$;');
    expect(check).toContain('relforcerowsecurity');
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_RLS_MISSING'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_POLICY_MISSING'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_PRIVILEGE:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_APP_ACCESS_MISSING'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_GUARD_MISSING'");
    expect(check).toContain("'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'");
  });

  it('down/: só desfaz com a tabela vazia (números já emitidos não podem recomeçar do 1)', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_DOCUMENT_SEQUENCES_NOT_EMPTY'");
    expect(down.indexOf('DZ23_DOCUMENT_SEQUENCES_NOT_EMPTY')).toBeLessThan(down.indexOf('DROP TABLE public.document_sequences;'));
    expect(down).toContain('DROP FUNCTION dz23_private.document_sequences_guard();');
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
