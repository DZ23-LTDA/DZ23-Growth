import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PARTY_ADDRESS_KINDS, PARTY_CREDIT_STATUSES, PARTY_KINDS, PARTY_ROLES, TAXPAYER_INDICATORS } from '../api/src/parties/index.js';

/*
 * F2-B1: migração 20261202000400_f2_pessoas.sql (parties, party_addresses, party_contacts). Teste
 * estático; o efeito no banco real (empresa B não lê nem grava a A, CNPJ concorrente, search_text,
 * gatilhos e privilégios) fica em parties.integration.test.ts, banco descartável dz23_f2_b1.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000400_f2_pessoas.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
/** Escapa todos os metacaracteres de expressão regular, inclusive a barra invertida. */
const escapeRegExp = (value: string) => value.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

const TABLES = ['parties', 'party_addresses', 'party_contacts'] as const;
const SCOPE = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

function checkList(table: string, constraint: string): string[] {
  const match = table.match(new RegExp(`CONSTRAINT ${constraint} CHECK \\([^\\n]*?ARRAY\\[([^\\]]*)\\]`, 'u'));
  expect(match, constraint).not.toBeNull();
  return match![1]!.split(',').map((value) => value.trim().replace(/::text$/u, '').replace(/'/gu, ''));
}

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_PESSOAS_MIGRATION_ROLE:%'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_PESSOAS_SEARCH_MISSING'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|CREATE EXTENSION/u);
  });

  it('parties: colunas padrão, papéis com CHECK, documento, search_text, legacy_source, lote e demonstração', () => {
    const table = block(sql, 'CREATE TABLE public.parties (', '\n);');
    for (const column of [
      'id uuid DEFAULT gen_random_uuid() NOT NULL',
      'tenant_id text NOT NULL',
      'company_id text NOT NULL',
      'roles text[] NOT NULL',
      'document_kind text',
      'document_value text',
      'credit_limit numeric(14,2)',
      'search_text text',
      'legacy_source text',
      'import_batch_id uuid',
      'is_demo boolean DEFAULT false NOT NULL',
      'owner_id text NOT NULL',
      'anonymized_at timestamp with time zone',
      'retention_until date',
      'created_at timestamp with time zone DEFAULT now() NOT NULL',
      'updated_at timestamp with time zone DEFAULT now() NOT NULL',
      'created_by text NOT NULL',
      'updated_by text NOT NULL',
      'deleted_at timestamp with time zone',
    ]) {
      expect(table, column).toMatch(new RegExp(`\\n\\s+${escapeRegExp(column)},`, 'u'));
    }
    expect(table).toContain("CONSTRAINT parties_roles_check CHECK ((roles <@ ARRAY['customer'::text, 'supplier'::text, 'carrier'::text]) AND (pg_catalog.cardinality(roles) > 0))");
    expect(checkList(table, 'parties_roles_check')).toEqual([...PARTY_ROLES]);
    expect(checkList(table, 'parties_kind_check')).toEqual([...PARTY_KINDS]);
    expect(checkList(table, 'parties_taxpayer_indicator_check')).toEqual([...TAXPAYER_INDICATORS]);
    expect(checkList(table, 'parties_credit_status_check')).toEqual([...PARTY_CREDIT_STATUSES]);
    expect(table).toContain('CONSTRAINT parties_document_pair_check CHECK ((document_kind IS NULL) = (document_value IS NULL))');
    expect(table).toContain('CONSTRAINT parties_document_format_check');
    expect(table).toContain('CONSTRAINT parties_document_kind_check');
    expect(table).toContain('CONSTRAINT parties_credit_limit_check CHECK ((credit_limit IS NULL) OR (credit_limit >= (0)::numeric))');
    expect(table).toContain('CONSTRAINT parties_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
  });

  it('endereços e contatos: FK composta para a pessoa da mesma empresa, com ON DELETE CASCADE', () => {
    const addresses = block(sql, 'CREATE TABLE public.party_addresses (', '\n);');
    expect(addresses).toContain('CONSTRAINT party_addresses_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id) ON DELETE CASCADE');
    expect(checkList(addresses, 'party_addresses_kind_check')).toEqual([...PARTY_ADDRESS_KINDS]);
    expect(addresses).toMatch(/\n\s+country text DEFAULT 'BR'::text NOT NULL,/u);
    const contacts = block(sql, 'CREATE TABLE public.party_contacts (', '\n);');
    expect(contacts).toContain('CONSTRAINT party_contacts_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id) ON DELETE CASCADE');
    expect(contacts).toMatch(/\n\s+is_billing boolean DEFAULT false NOT NULL,/u);
    for (const table of [addresses, contacts]) {
      for (const column of ['id uuid DEFAULT gen_random_uuid() NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'party_id uuid NOT NULL', 'created_by text NOT NULL', 'updated_by text NOT NULL', 'deleted_at timestamp with time zone']) {
        expect(table, column).toMatch(new RegExp(`\\n\\s+${escapeRegExp(column)},`, 'u'));
      }
    }
  });

  it('índices: documento único por empresa entre os vivos (parcial), trigram em search_text e escopo primeiro', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX parties_document_unique_idx ON public.parties USING btree (tenant_id, company_id, document_value) WHERE ((document_value IS NOT NULL) AND (deleted_at IS NULL) AND (anonymized_at IS NULL));');
    expect(sql).toContain('CREATE INDEX parties_search_text_idx ON public.parties USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX parties_scope_name_idx ON public.parties USING btree (tenant_id, company_id, name) WHERE (deleted_at IS NULL);');
    expect(sql).toContain('CREATE INDEX party_addresses_party_idx ON public.party_addresses USING btree (tenant_id, company_id, party_id);');
    expect(sql).toContain('CREATE INDEX party_contacts_party_idx ON public.party_contacts USING btree (tenant_id, company_id, party_id);');
  });

  it('as 3 tabelas com RLS ligado e forçado; políticas _app_* pela empresa da transação e _migrator', () => {
    for (const table of TABLES) {
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      const select = block(sql, `CREATE POLICY ${table}_app_select ON public.${table}`, ';');
      expect(select).toContain('FOR SELECT TO dz23_app');
      expect(select).toContain(`USING (${SCOPE})`);
      const insert = block(sql, `CREATE POLICY ${table}_app_insert ON public.${table}`, ';');
      expect(insert).toContain('FOR INSERT TO dz23_app');
      expect(insert).toContain(`WITH CHECK (${SCOPE})`);
      const update = block(sql, `CREATE POLICY ${table}_app_update ON public.${table}`, ';');
      expect(update).toContain(`USING (${SCOPE})`);
      expect(update).toContain(`WITH CHECK (${SCOPE})`);
      expect(sql).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator`);
    }
    // Pessoa só sai por exclusão lógica (deleted_at): sem DELETE nem política _app_delete em parties.
    expect(sql).not.toMatch(/parties_app_delete/u);
    for (const table of ['party_addresses', 'party_contacts']) {
      const remove = block(sql, `CREATE POLICY ${table}_app_delete ON public.${table}`, ';');
      expect(remove).toContain('FOR DELETE TO dz23_app');
      expect(remove).toContain(`USING (${SCOPE})`);
    }
    expect(sql.match(/CREATE POLICY /gu)).toHaveLength(14);
  });

  it('privilégio mínimo: REVOKE geral; app sem TRUNCATE e sem DELETE em parties', () => {
    for (const table of TABLES) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.parties TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.party_addresses TO dz23_app;');
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.party_contacts TO dz23_app;');
    expect(sql.match(/^GRANT /gmu)).toHaveLength(3);
    expect(sql).not.toMatch(/GRANT [^;]*(TRUNCATE|REFERENCES|TRIGGER)[^;]*public\.part/u);
  });

  it('search_text calculado pelo banco (gatilho) com nome, fantasia, documento com e sem máscara, e-mail e telefones', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.party_search_text(', '$$;');
    for (const piece of ['party_name', 'party_trade_name', 'party_email', 'party_phone', 'party_mobile', 'dz23_private.search_normalize(', 'dz23_private.search_compact(']) {
      expect(fn).toContain(piece);
    }
    expect(fn).toMatch(/'\.'.*'\.'.*'-'/su); // CPF com máscara
    expect(fn).toContain("'/'"); // CNPJ com máscara
    const trigger = block(sql, 'CREATE FUNCTION dz23_private.set_party_search_text()', '$$;');
    expect(trigger).toContain('LANGUAGE plpgsql SECURITY DEFINER');
    expect(trigger).toContain("SET search_path TO 'pg_catalog'");
    expect(sql).toContain('CREATE TRIGGER trg_parties_search_text BEFORE INSERT OR UPDATE ON public.parties FOR EACH ROW EXECUTE FUNCTION dz23_private.set_party_search_text();');
    for (const signature of ['party_search_text(text, text, text, text, text, text, text)', 'set_party_search_text()', 'party_row_guard()']) {
      expect(sql).toContain(`REVOKE ALL ON FUNCTION dz23_private.${signature} FROM PUBLIC;`);
    }
  });

  it('gatilho de guarda: id, empresa, criação e pessoa do filho imutáveis; updated_at carimbado pelo banco', () => {
    const guard = block(sql, 'CREATE FUNCTION dz23_private.party_row_guard()', '$guard$;');
    expect(guard).toContain("RAISE EXCEPTION 'PARTY_ROW_KEY_IMMUTABLE'");
    expect(guard).toContain('NEW.updated_at := pg_catalog.now();');
    for (const column of ['id', 'tenant_id', 'company_id', 'created_at', 'created_by']) expect(guard).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    expect(guard).toContain("TG_TABLE_NAME <> 'parties'");
    for (const table of TABLES) {
      expect(sql).toContain(`CREATE TRIGGER trg_${table}_guard BEFORE UPDATE ON public.${table} FOR EACH ROW EXECUTE FUNCTION dz23_private.party_row_guard();`);
    }
  });

  it('conferência final falha fechada (RLS forçado, políticas, privilégios, gatilhos e funções sem PUBLIC)', () => {
    const check = block(sql, 'DO $f2_pessoas_check$', '$f2_pessoas_check$;');
    expect(check).toContain('relforcerowsecurity');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'APP_ACCESS_MISSING', 'TRIGGER_MISSING', 'FUNCTION_PUBLIC']) {
      expect(check).toContain(`'DZ23_F2_PESSOAS_${code}`);
    }
    expect(check).toContain("'TRUNCATE,REFERENCES,TRIGGER'");
  });

  it('down/: só desfaz com as tabelas vazias e remove tabelas e funções', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("RAISE EXCEPTION 'DZ23_PARTIES_NOT_EMPTY'");
    expect(down.indexOf('DZ23_PARTIES_NOT_EMPTY')).toBeLessThan(down.indexOf('DROP TABLE public.party_contacts;'));
    expect(down.indexOf('DROP TABLE public.party_contacts;')).toBeLessThan(down.indexOf('DROP TABLE public.parties;'));
    expect(down.indexOf('DROP TABLE public.party_addresses;')).toBeLessThan(down.indexOf('DROP TABLE public.parties;'));
    for (const signature of ['party_search_text(text, text, text, text, text, text, text)', 'set_party_search_text()', 'party_row_guard()']) {
      expect(down).toContain(`DROP FUNCTION dz23_private.${signature};`);
    }
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
