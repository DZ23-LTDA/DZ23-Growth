import { existsSync, readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_FILE_KINDS, FISCAL_PDF_KINDS, PDF_KIND_BY_TYPE } from '../api/src/fiscal/archive/archive.types.js';
import { FISCAL_PROVIDER_IDS } from '../api/src/fiscal/providers/index.js';

/*
 * F4-G1: migração 20261210000600_f4_arquivo_fiscal.sql (teste estático; o efeito no banco fica em
 * f4-arquivo-fiscal.integration.test.ts, banco descartável dz23_f4_g1).
 *   1. public.fiscal_document_files: SÓ-INSERÇÃO (UPDATE, DELETE e TRUNCATE recusados até para o dono), RLS por empresa,
 *      FK compostas para a nota, o evento da MESMA nota e o estabelecimento; classe de guarda `nota_fiscal` com a versão
 *      da política (FK para a matriz de guarda da F3);
 *   2. gatilho de carimbo: a nota manda (estabelecimento, ambiente, chave, origem, competência, tipo do PDF), o arquivo
 *      autorizado/PDF só em nota autorizada, o emissor do arquivo é o da nota;
 *   3. domínios do banco = os do TS; o expurgo da F3 não toca no arquivo fiscal; down/ recusa com arquivo guardado.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000600_f4_arquivo_fiscal.sql';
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

describe('F4-G1: migração do arquivo fiscal (estático)', () => {
  it('existe com o down/, vem depois da D6 e antes da M1, confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000560_f4_certificados_e_segredos.sql').toBe(true);
    expect(name < '20261210000620').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_MIGRATION_ROLE:%'");
    for (const dependency of ['public.fiscal_documents', 'public.fiscal_document_events', 'public.company_establishments', 'public.privacy_retention_policies']) {
      expect(code).toContain(`'${dependency}'`);
    }
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS: tipo do arquivo, tipo do PDF, emissor e o mapa modelo → representação', () => {
    // FIX-DS-B: `xml_inutilizacao` entra na 20261210001220 (teste estático próprio: f4-fix-inutilizacao-arquivo-migration.test.ts).
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_document_files_kind_check CHECK', '\n')))).toEqual(sorted(FISCAL_FILE_KINDS.filter((kind) => kind !== 'xml_inutilizacao')));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_document_files_pdf_kind_check CHECK', '\n')))).toEqual(sorted(FISCAL_PDF_KINDS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_document_files_source_check CHECK', '\n')))).toEqual(sorted(FISCAL_PROVIDER_IDS));
    const mapping = block(code, 'NEW.pdf_kind := CASE v_document.type', 'END;');
    const pairs = Object.fromEntries([...mapping.matchAll(/WHEN '([a-z_]+)' THEN '([a-z_]+)'/gu)].map((match) => [match[1]!, match[2]!]));
    expect(pairs).toEqual(PDF_KIND_BY_TYPE);
  });

  it('só-inserção: UPDATE, DELETE e TRUNCATE recusados pela função da C1; app só SELECT e INSERT', () => {
    expect(code).toContain('CREATE TRIGGER trg_fiscal_document_files_append_only BEFORE UPDATE OR DELETE ON public.fiscal_document_files FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_document_files_no_truncate BEFORE TRUNCATE ON public.fiscal_document_files FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_document_files_stamp BEFORE INSERT ON public.fiscal_document_files FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_file_stamp();');
    expect(code).toContain('REVOKE ALL ON TABLE public.fiscal_document_files FROM PUBLIC;');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_document_files TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*(UPDATE|DELETE)[^;]*fiscal_document_files/u);
  });

  it('RLS forçado por empresa; FK compostas (nota, evento da mesma nota, estabelecimento) e a classe de guarda da matriz', () => {
    expect(code).toContain('ALTER TABLE public.fiscal_document_files ENABLE ROW LEVEL SECURITY;');
    expect(code).toContain('ALTER TABLE public.fiscal_document_files FORCE ROW LEVEL SECURITY;');
    for (const policy of ['fiscal_document_files_app_select', 'fiscal_document_files_app_insert', 'fiscal_document_files_migrator']) {
      expect(code).toContain(`CREATE POLICY ${policy} ON public.fiscal_document_files`);
    }
    expect(code).toContain("((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true))");
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, document_id, event_id) REFERENCES public.fiscal_document_events (tenant_id, company_id, document_id, id)');
    expect(code).toContain('ADD CONSTRAINT fiscal_document_events_document_event_key UNIQUE (tenant_id, company_id, document_id, id);');
    expect(code).toContain('FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (retention_class, retention_policy_version) REFERENCES public.privacy_retention_policies (policy_class, version)');
    expect(code).toContain("CONSTRAINT fiscal_document_files_retention_check CHECK (retention_class = 'nota_fiscal'::text)");
    expect(code).toContain("CHECK (sha256 ~ '^[0-9a-f]{64}$'::text)");
  });

  it('idempotência por (nota, tipo, evento, sha256) e por (recebido, tipo, sha256); objeto único', () => {
    expect(code).toMatch(/CREATE UNIQUE INDEX fiscal_document_files_document_key ON public\.fiscal_document_files USING btree \(tenant_id, company_id, document_id, kind, COALESCE\(event_id, '00000000-0000-0000-0000-000000000000'::uuid\), sha256\)\s+WHERE \(document_id IS NOT NULL\);/u);
    expect(code).toMatch(/CREATE UNIQUE INDEX fiscal_document_files_received_key ON public\.fiscal_document_files USING btree \(tenant_id, company_id, received_id, kind, sha256\)\s+WHERE \(received_id IS NOT NULL\);/u);
    expect(code).toContain('CONSTRAINT fiscal_document_files_object_key_key UNIQUE (object_key)');
  });

  it('gatilho de carimbo: a nota v2 manda; autorizado/PDF só em nota autorizada; emissor = o da nota; instante do banco', () => {
    const stamp = block(code, 'CREATE FUNCTION dz23_private.f4_fiscal_file_stamp()', '$stamp$;');
    expect(stamp).toContain('v_document.model_version <> 2');
    expect(stamp).toContain("RAISE EXCEPTION 'FISCAL_FILE_DOCUMENT_NOT_FOUND'");
    expect(stamp).toContain("RAISE EXCEPTION 'FISCAL_FILE_DOCUMENT_NOT_AUTHORIZED'");
    expect(stamp).toContain("RAISE EXCEPTION 'FISCAL_FILE_SOURCE_MISMATCH'");
    expect(stamp).toContain("ARRAY['autorizada', 'cancelamento_pendente', 'cancelada']");
    for (const assignment of ['NEW.establishment_id := v_document.establishment_id;', 'NEW.environment := v_document.environment;',
      'NEW.access_key := v_document.access_key;', 'NEW.origin_kind := v_document.origin_kind;', 'NEW.origin_id := v_document.origin_id;',
      "NEW.competence := pg_catalog.to_char(v_document.fact_date, 'YYYY-MM');", 'NEW.created_at := pg_catalog.now();']) {
      expect(stamp, assignment).toContain(assignment);
    }
    expect(stamp).toContain("NEW.retention_class := 'nota_fiscal';");
    expect(stamp).toContain("WHERE p.policy_class = 'nota_fiscal'");
  });

  it('o expurgo da F3 (privacy_purge_expired) não toca no arquivo fiscal; nenhuma migração apaga dele', () => {
    const files = readdirSync(scriptsDir).filter((file) => file.endsWith('.sql'));
    for (const file of files) {
      const body = read(new URL(file, scriptsDir));
      if (file !== name && body.includes('privacy_purge_expired')) expect(body, file).not.toContain('fiscal_document_files');
      if (file !== name) expect(body, file).not.toMatch(/DELETE FROM public\.fiscal_document_files/u);
    }
  });

  it('down/: recusa com arquivo guardado e desfaz tabela, função e a chave extra de fiscal_document_events', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_DOWN_HAS_ROWS:%'");
    expect(downCode).toContain('DROP TABLE public.fiscal_document_files;');
    expect(downCode).toContain('DROP FUNCTION dz23_private.f4_fiscal_file_stamp();');
    expect(downCode).toContain('ALTER TABLE public.fiscal_document_events DROP CONSTRAINT fiscal_document_events_document_event_key;');
    expect(downCode.indexOf('DOWN_HAS_ROWS')).toBeLessThan(downCode.indexOf('DROP TABLE'));
  });
});
