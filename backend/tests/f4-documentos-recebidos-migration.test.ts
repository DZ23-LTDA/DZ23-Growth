import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  RECEIVED_MANIFESTATION_STATUSES,
  RECEIVED_MODELS,
  RECEIVED_PAYLOAD_KINDS,
  RECEIVED_PROVIDER_STATUSES,
} from '../api/src/fiscal/received/received.types.js';
import { FISCAL_ENVIRONMENTS, FISCAL_PROVIDER_IDS } from '../api/src/fiscal/providers/index.js';

/*
 * F4-F1: migração 20261210000750_f4_documentos_recebidos.sql (teste estático; o efeito no banco fica em
 * f4-documentos-recebidos.integration.test.ts, banco descartável dz23_f4_f1).
 *   1. public.fiscal_received_documents: uma linha por chave por empresa (UNIQUE tenant, empresa, chave), estabelecimento
 *      destinatário por FK composta, valor em centavos, situação no provedor, manifestação e prazo, XML completo sim/não,
 *      ligação com a conta a pagar (FK para fin_documents); a chave, o modelo, o emitente e o estabelecimento nunca mudam;
 *      sem DELETE para o app;
 *   2. public.fiscal_received_cursors: cursor por estabelecimento e provedor, próxima consulta permitida (intervalo mínimo
 *      da fonte), sem DELETE;
 *   3. liga o arquivo fiscal (G1): FK de fiscal_document_files.received_id e gatilho que carimba pelo recebido;
 *   4. RLS ENABLE + FORCE por empresa; nenhuma função SECURITY DEFINER; down/ recusa com recebido gravado.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000750_f4_documentos_recebidos.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
const sorted = (values: readonly string[]) => [...values].sort();

describe('F4-F1: migração dos documentos recebidos (estático)', () => {
  it('existe com o down/, vem depois da E3/M3 e antes da F2, confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000720').toBe(true);
    expect(name < '20261210000800').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_MIGRATION_ROLE:%'");
    for (const dependency of ['public.fiscal_document_files', 'public.company_establishments', 'public.fin_documents']) {
      expect(code).toContain(`'${dependency}'`);
    }
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS (modelo, situação, tipo do conteúdo, manifestação, emissor e ambiente)', () => {
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_received_documents_model_check CHECK', '\n')))).toEqual(sorted(RECEIVED_MODELS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_received_documents_provider_status_check CHECK', '\n')))).toEqual(sorted(RECEIVED_PROVIDER_STATUSES));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_received_documents_payload_kind_check CHECK', '\n')))).toEqual(sorted(RECEIVED_PAYLOAD_KINDS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_received_documents_manifestation_check CHECK', '\n')))).toEqual(sorted(RECEIVED_MANIFESTATION_STATUSES));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_received_documents_provider_check CHECK', '\n')))).toEqual(sorted(FISCAL_PROVIDER_IDS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_received_documents_environment_check CHECK', '\n')))).toEqual(sorted(FISCAL_ENVIRONMENTS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_received_cursors_provider_check CHECK', '\n')))).toEqual(sorted(FISCAL_PROVIDER_IDS));
  });

  it('recebidos: chave única por empresa, FK compostas (estabelecimento e conta a pagar), centavos inteiros', () => {
    const table = block(code, 'CREATE TABLE public.fiscal_received_documents (', '\n);');
    expect(table).toContain('CONSTRAINT fiscal_received_documents_access_key_key UNIQUE (tenant_id, company_id, access_key)');
    expect(table).toContain('CONSTRAINT fiscal_received_documents_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(table).toMatch(/FOREIGN KEY \(tenant_key, company_key, establishment_id\) REFERENCES public\.company_establishments \(tenant_id, company_id, id\)/u);
    expect(table).toMatch(/FOREIGN KEY \(tenant_key, company_key, payable_document_id\) REFERENCES public\.fin_documents \(tenant_id, company_id, id\)/u);
    expect(table).toMatch(/total_cents bigint/u);
    expect(table).not.toMatch(/\b(numeric|real|double precision|float\d?)\b/iu);
    expect(table).toContain('xml_downloaded boolean DEFAULT false NOT NULL');
    expect(table).toContain('manifestation_deadline date');
  });

  it('cursor por estabelecimento e provedor, com a próxima consulta permitida', () => {
    const table = block(code, 'CREATE TABLE public.fiscal_received_cursors (', '\n);');
    expect(table).toContain('PRIMARY KEY (tenant_id, company_id, establishment_id, provider_id)');
    expect(table).toMatch(/FOREIGN KEY \(tenant_key, company_key, establishment_id\) REFERENCES public\.company_establishments \(tenant_id, company_id, id\)/u);
    expect(table).toContain('next_allowed_at timestamp with time zone');
  });

  it('RLS ENABLE + FORCE nas duas tabelas; app sem DELETE; UPDATE só nas colunas que mudam', () => {
    for (const table of ['fiscal_received_documents', 'fiscal_received_cursors']) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(code).toMatch(new RegExp(`CREATE POLICY ${table}_app_select ON public\\.${table} FOR SELECT TO dz23_app`, 'u'));
    }
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_received_documents TO dz23_app;');
    const update = block(code, 'GRANT UPDATE (', ') ON TABLE public.fiscal_received_documents TO dz23_app;');
    for (const immutable of ['access_key', 'model', 'issuer_cnpj', 'establishment_id', 'provider_id', 'environment', 'tenant_id', 'company_id', 'first_seen_at', 'created_by']) {
      expect(update.split(/[\s,(]+/u)).not.toContain(immutable);
    }
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*fiscal_received/u);
    expect(code).toContain('trg_fiscal_received_documents_guard');
  });

  it('liga o arquivo fiscal (G1): FK do received_id e carimbo pelo recebido', () => {
    expect(code).toMatch(/ALTER TABLE public\.fiscal_document_files\s+ADD CONSTRAINT fiscal_document_files_received_fkey FOREIGN KEY \(tenant_id, company_id, received_id\) REFERENCES public\.fiscal_received_documents \(tenant_id, company_id, id\)/u);
    const stamp = block(code, 'CREATE FUNCTION dz23_private.f4_fiscal_received_file_stamp()', '$stamp$;');
    expect(stamp).toContain('NEW.received_id IS NULL');
    expect(stamp).toContain('NEW.establishment_id := v_received.establishment_id');
    expect(stamp).toContain('NEW.environment := v_received.environment');
    expect(stamp).toContain('NEW.access_key := v_received.access_key');
    expect(stamp).toContain('FISCAL_FILE_SOURCE_MISMATCH');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_document_files_received_stamp BEFORE INSERT ON public.fiscal_document_files');
    // O nome dispara ANTES do carimbo da G1 (ordem alfabética dos gatilhos BEFORE da mesma tabela).
    expect('trg_fiscal_document_files_received_stamp' < 'trg_fiscal_document_files_stamp').toBe(true);
  });

  it('bloco final confere RLS, políticas, privilégios, gatilhos e dono das funções; down recusa com linha', () => {
    const check = block(code, 'DO $f4f1_check$', '$f4f1_check$;');
    expect(check).toContain('relforcerowsecurity');
    expect(check).toContain('DZ23_F4_DOCUMENTOS_RECEBIDOS_PRIVILEGE');
    expect(check).toContain('p.proowner = v_migrator');
    expect(check).toContain("'search_path=pg_catalog'");
    expect(downCode).toContain('DZ23_F4_DOCUMENTOS_RECEBIDOS_DOWN_HAS_ROWS');
    expect(downCode).toContain('DROP CONSTRAINT fiscal_document_files_received_fkey');
    expect(downCode).toContain('DROP TRIGGER trg_fiscal_document_files_received_stamp ON public.fiscal_document_files');
    expect(downCode).toContain('DROP TABLE public.fiscal_received_cursors');
    expect(downCode).toContain('DROP TABLE public.fiscal_received_documents');
    expect(downCode).not.toMatch(/^\s*IF (?:NOT )?EXISTS \(SELECT 1 FROM/mu);
  });
});
