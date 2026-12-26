import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  FISCAL_DOCUMENT_EVENT_KINDS,
  FISCAL_ORIGIN_KINDS,
  FISCAL_PURPOSES,
} from '../api/src/fiscal/issuance/fiscal-document.types.js';
import { LIVE_FISCAL_STATUSES, fiscalTransitionPairs } from '../api/src/fiscal/issuance/state-machine.js';
import { CANONICAL_FISCAL_STATUSES, DOCUMENT_KINDS } from '../api/src/fiscal/providers/index.js';
import { FISCAL_MODEL_INFO } from '../shared/src/fiscal-document-models.js';

/*
 * F4-D4: migração 20261210000550_f4_documentos_fiscais_v2.sql (teste estático; o efeito no banco fica em
 * f4-documentos-fiscais-v2.integration.test.ts, banco descartável dz23_f4_d4).
 *   1. expand de fiscal_documents sem quebrar o caminho antigo: colunas v2, CHECK de ambiente × autoridade, 11 modelos
 *      com motor (DEC-69), "uma viva por origem" (índice UNIQUE parcial), FK compostas para estabelecimento e cálculo;
 *   2. gatilho: autorizada exige a prova do modelo (catálogo da D1b), transições só da máquina de estados, documento v2
 *      só muda pelo caminho v2 (row_version), linhas antigas recebem o estado canônico pelo mapeamento;
 *   3. fiscal_document_events só-inserção com RLS;
 *   4. domínios do banco iguais aos do TS; down/ desfaz tudo e recusa apagar documento v2.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000550_f4_documentos_fiscais_v2.sql';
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

describe('F4-D4: migração dos documentos fiscais v2 (estático)', () => {
  it('existe com o down/, ordena entre a C2 e a D6 e confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000500_f4_perfil_fiscal.sql').toBe(true);
    expect(name < '20261210000560_f4_certificados_e_segredos.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_MIGRATION_ROLE:%'");
    for (const dependency of ['public.fiscal_documents', 'public.fiscal_audit_events', 'public.company_establishments', 'public.fiscal_tax_calculations', 'public.legacy_migration_reports']) {
      expect(code).toContain(`'${dependency}'`);
    }
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('expand de fiscal_documents: colunas v2 e prova', () => {
    for (const column of [
      'ADD COLUMN model_version smallint DEFAULT 1 NOT NULL', 'ADD COLUMN tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED',
      'ADD COLUMN company_key text GENERATED ALWAYS AS ((company_id)::text) STORED', 'ADD COLUMN establishment_id uuid', 'ADD COLUMN environment text',
      'ADD COLUMN authority text', 'ADD COLUMN purpose text', 'ADD COLUMN origin_kind text', 'ADD COLUMN origin_id text', 'ADD COLUMN origin_owner_id text',
      'ADD COLUMN attempt integer', 'ADD COLUMN replaces_reference text', 'ADD COLUMN replaces_document_id uuid', 'ADD COLUMN canonical_status text',
      'ADD COLUMN access_key text', 'ADD COLUMN number text', 'ADD COLUMN series text', 'ADD COLUMN verification_code text', 'ADD COLUMN protocol text',
      'ADD COLUMN authorized_at timestamp with time zone', 'ADD COLUMN processed_at timestamp with time zone', 'ADD COLUMN authority_status_code text',
      'ADD COLUMN authority_environment text', 'ADD COLUMN fact_date date', 'ADD COLUMN calculation_id uuid', 'ADD COLUMN document_cents bigint',
      'ADD COLUMN withheld_cents bigint', 'ADD COLUMN expected_net_cents bigint', 'ADD COLUMN recipient_party_id uuid', 'ADD COLUMN referenced_document_id uuid',
      'ADD COLUMN preview_hash text', 'ADD COLUMN standing_approval_id uuid', 'ADD COLUMN rejection_code text', 'ADD COLUMN rejection_message text',
      'ADD COLUMN row_version integer DEFAULT 0 NOT NULL', 'ADD COLUMN pending_since timestamp with time zone', 'ADD COLUMN next_check_at timestamp with time zone',
      'ADD COLUMN check_count integer DEFAULT 0 NOT NULL', 'ADD COLUMN recheck_alert_at timestamp with time zone', 'ADD COLUMN last_checked_at timestamp with time zone',
    ]) {
      expect(code, column).toContain(column);
    }
  });

  it('CHECK do tipo com os 11 modelos com motor (DEC-69), em fiscal_documents e fiscal_audit_events', () => {
    for (const constraint of ['fiscal_documents_type_check', 'fiscal_audit_events_type_check']) {
      const body = block(code, `ADD CONSTRAINT ${constraint} CHECK`, '\n');
      expect(sorted(quoted(body))).toEqual(sorted(DOCUMENT_KINDS));
    }
  });

  it('ambiente × autoridade: simulação só com o simulador (produção nunca com simulador)', () => {
    const body = block(code, 'ADD CONSTRAINT fiscal_documents_environment_check CHECK', ';');
    expect(body).toContain("(environment = 'simulacao'::text) = (authority = 'simulador'::text)");
    expect(sorted(quoted(block(code, 'ADD CONSTRAINT fiscal_documents_environment_value_check CHECK', ';')).filter((value) => !value.includes(' '))))
      .toEqual(sorted(['simulacao', 'homologacao', 'producao', 'sefaz', 'prefeitura', 'sefin_nacional', 'simulador']));
  });

  it('domínios de origem, finalidade, estado e eventos iguais aos do TS', () => {
    expect(sorted(quoted(block(code, 'ADD CONSTRAINT fiscal_documents_origin_kind_check CHECK', ';')))).toEqual(sorted(FISCAL_ORIGIN_KINDS));
    expect(sorted(quoted(block(code, 'ADD CONSTRAINT fiscal_documents_purpose_check CHECK', ';')))).toEqual(sorted(FISCAL_PURPOSES));
    expect(sorted(quoted(block(code, 'ADD CONSTRAINT fiscal_documents_canonical_status_check CHECK', ';')))).toEqual(sorted(CANONICAL_FISCAL_STATUSES));
    const events = block(code, 'CREATE TABLE public.fiscal_document_events (', '\n);');
    expect(sorted(quoted(block(events, 'CONSTRAINT fiscal_document_events_kind_check CHECK', '\n')))).toEqual(sorted(FISCAL_DOCUMENT_EVENT_KINDS));
  });

  it('uma nota viva por origem + tipo + finalidade (UNIQUE parcial), só no v2', () => {
    const index = block(code, 'CREATE UNIQUE INDEX fiscal_documents_one_live_per_origin', ';');
    expect(index).toContain('(tenant_id, company_id, origin_kind, origin_id, type, purpose)');
    expect(index).toContain('model_version = 2');
    expect(sorted(quoted(index))).toEqual(sorted(LIVE_FISCAL_STATUSES));
    expect(code).toContain('CREATE UNIQUE INDEX fiscal_documents_attempt_key');
  });

  it('FK compostas: estabelecimento, cálculo e documentos referenciados', () => {
    expect(code).toContain('FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_key, company_key, calculation_id) REFERENCES public.fiscal_tax_calculations (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, replaces_document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, referenced_document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id)');
  });

  it('o gatilho lê a máquina de estados do TS (mesmos pares; situacao_incerta > erro_envio entrou depois, na 001210 — A-02)', () => {
    const literal = block(code, 'v_transitions constant text[] := ARRAY[', ']');
    const pairs = quoted(literal).map((pair) => pair.split('>') as [string, string]);
    // F4-E5: erro_envio > enviando entrou na 001320 (reenvio com a mesma referência).
    const later = ['situacao_incerta>erro_envio', 'erro_envio>enviando', 'erro_envio>situacao_incerta'];
    expect(pairs.map((pair) => pair.join('>')).sort())
      .toEqual(fiscalTransitionPairs().map((pair) => pair.join('>')).filter((pair) => !later.includes(pair)).sort());
  });

  it('a prova por modelo do gatilho bate com o catálogo da D1b', () => {
    const proof = block(code, 'CREATE FUNCTION dz23_private.f4_fiscal_document_has_proof(', '$proof$;');
    for (const model of DOCUMENT_KINDS) {
      const info = FISCAL_MODEL_INFO[model];
      const line = proof.split('\n').find((text) => text.includes(`WHEN '${model}'`));
      expect(line, model).toBeDefined();
      if (info.proof === 'chave44_protocolo15' || info.proof === 'chave44_protocolo16') {
        expect(line, model).toContain(`f4_access_key_is_valid(p_access_key, '${info.accessKeyModel}')`);
        expect(line, model).toContain(`'^[0-9]{${info.protocolDigits}}$'`);
        expect(sorted(quoted(line!.slice(line!.indexOf('ARRAY[')))), model).toEqual(sorted(info.authorizedStatusCodes));
      } else if (info.proof === 'chave50_dhproc') {
        expect(line, model).toContain('p_processed_at IS NOT NULL');
        expect(line, model).toContain("'^[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]$'");
      } else {
        expect(line, model).toContain('p_verification_code');
      }
    }
  });

  it('fiscal_document_events: só-inserção, RLS e GRANT mínimo', () => {
    expect(code).toContain('CREATE TRIGGER trg_fiscal_document_events_append_only BEFORE UPDATE OR DELETE ON public.fiscal_document_events FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_document_events_no_truncate BEFORE TRUNCATE ON public.fiscal_document_events');
    expect(code).toContain('ALTER TABLE public.fiscal_document_events FORCE ROW LEVEL SECURITY;');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_document_events TO dz23_app;');
    expect(code).toContain('REVOKE ALL ON TABLE public.fiscal_document_events FROM PUBLIC;');
  });

  it('linhas antigas recebem o estado pelo mapeamento e o relatório vai para legacy_migration_reports', () => {
    expect(code).toContain('CREATE FUNCTION dz23_private.f4_fiscal_legacy_status(');
    expect(code).toContain("'20261210000550'");
    expect(code).toContain('INSERT INTO public.legacy_migration_reports');
    expect(code).toContain('ALTER TABLE public.fiscal_documents ALTER COLUMN canonical_status SET NOT NULL;');
  });

  it('o down recusa com documento v2 e desfaz colunas, funções, tabela e CHECKs antigos', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_FISCAIS_V2_DOWN_HAS_ROWS:%'");
    expect(downCode).toContain('DROP TABLE public.fiscal_document_events;');
    expect(downCode).toContain("ADD CONSTRAINT fiscal_documents_type_check CHECK ((type = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text])));");
    expect(downCode).toContain("ADD CONSTRAINT fiscal_audit_events_type_check CHECK ((type = ANY (ARRAY['nfe'::text, 'nfce'::text, 'nfse'::text])));");
    for (const fn of ['f4_fiscal_document_guard()', 'f4_fiscal_document_has_proof(', 'f4_access_key_is_valid(', 'f4_fiscal_legacy_status(']) {
      expect(downCode, fn).toContain(`DROP FUNCTION dz23_private.${fn}`);
    }
    expect(downCode).toContain("DELETE FROM public.legacy_migration_reports WHERE migration = '20261210000550';");
  });
});
