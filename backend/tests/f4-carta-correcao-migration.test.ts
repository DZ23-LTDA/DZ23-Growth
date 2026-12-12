import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CORRECTION_LETTER_STATES } from '../api/src/fiscal/events/index.js';
import { CCE_CTE_MAX_CHANGES, CCE_MAX_SEQUENCE, CCE_MAX_TEXT, CCE_MIN_TEXT } from '../api/src/fiscal/events/correction-letter-rules.js';

/*
 * F4-E2: migração 20261210000660_f4_carta_de_correcao.sql (teste estático; o efeito no banco fica em
 * f4-carta-correcao.integration.test.ts, banco descartável dz23_f4_e2).
 *   1. fiscal_correction_letters: RLS ligado e forçado, política por empresa, FK composta para a nota e para o evento da linha do
 *      tempo; app sem DELETE e sem TRUNCATE;
 *   2. domínios do banco = os do TS (estados) e os limites da fonte (texto 15–1000, sequência 1–20, 20 correções);
 *   3. unicidade: chave por empresa e sequência por nota só enquanto pendente/registrada;
 *   4. gatilho de guarda: nota autorizada de NF-e/CT-e/CT-e OS, transições, evento `cce` da mesma nota e protocolo, DELETE recusado;
 *   5. down/ existe e recusa com carta gravada.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000660_f4_carta_de_correcao.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
const sorted = (values: readonly string[]) => [...values].sort();
function constraint(source: string, id: string): string {
  const from = source.indexOf(`CONSTRAINT ${id} `);
  expect(from, id).toBeGreaterThan(-1);
  const to = source.indexOf('\n    CONSTRAINT ', from + 10);
  return source.slice(from, to === -1 ? source.indexOf('\n);', from) : to);
}

describe('F4-E2: migração da carta de correção (estático)', () => {
  it('existe com o down/, vem depois da M4 (000625) e antes da E3 (000700), confere papel e dependências e não usa SECURITY DEFINER', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000625').toBe(true);
    expect(name < '20261210000700').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_CCE_MIGRATION_ROLE:%'");
    for (const dependency of ['public.fiscal_documents', 'public.fiscal_document_events']) expect(code).toContain(`'${dependency}'`);
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS (estados) e limites da fonte (texto 15–1000, sequência 1–20, 20 correções)', () => {
    expect(sorted(quoted(constraint(code, 'fiscal_correction_letters_state_check')))).toEqual(sorted(CORRECTION_LETTER_STATES));
    expect(constraint(code, 'fiscal_correction_letters_sequence_check')).toContain(`BETWEEN 1 AND ${CCE_MAX_SEQUENCE}`);
    expect(constraint(code, 'fiscal_correction_letters_provider_sequence_check')).toContain(`BETWEEN 1 AND ${CCE_MAX_SEQUENCE}`);
    expect(constraint(code, 'fiscal_correction_letters_text_check')).toContain(`BETWEEN ${CCE_MIN_TEXT} AND ${CCE_MAX_TEXT}`);
    expect(constraint(code, 'fiscal_correction_letters_changes_check')).toContain(`BETWEEN 1 AND ${CCE_CTE_MAX_CHANGES}`);
    expect(constraint(code, 'fiscal_correction_letters_hash_check')).toContain('^[0-9a-f]{64}$');
    // Protocolo do evento de 15 dígitos (NF-e e CT-e) só na carta registrada, com o evento da linha do tempo.
    const proof = constraint(code, 'fiscal_correction_letters_proof_check');
    expect(proof).toContain("state = 'registrada'");
    expect(proof).toContain('^[0-9]{15}$');
    expect(proof).toContain('event_id IS NOT NULL');
    expect(constraint(code, 'fiscal_correction_letters_concluded_check')).toContain("(state = 'pendente'::text) = (concluded_at IS NULL)");
  });

  it('RLS por empresa, FKs compostas (nota e evento), unicidade da chave e da sequência ativa, privilégio mínimo', () => {
    expect(code).toContain('ALTER TABLE public.fiscal_correction_letters ENABLE ROW LEVEL SECURITY;');
    expect(code).toContain('ALTER TABLE public.fiscal_correction_letters FORCE ROW LEVEL SECURITY;');
    for (const action of ['select', 'insert', 'update']) expect(code).toContain(`CREATE POLICY fiscal_correction_letters_app_${action} ON public.fiscal_correction_letters`);
    expect(code).toContain('CREATE POLICY fiscal_correction_letters_migrator ON public.fiscal_correction_letters TO dz23_migrator');
    expect(code).not.toContain('CREATE POLICY fiscal_correction_letters_app_delete');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, document_id)');
    expect(code).toContain('REFERENCES public.fiscal_documents (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, document_id, event_id)');
    expect(code).toContain('REFERENCES public.fiscal_document_events (tenant_id, company_id, document_id, id)');
    expect(code).toContain('UNIQUE (tenant_id, company_id, idempotency_key_hash)');
    expect(code).toMatch(/CREATE UNIQUE INDEX fiscal_correction_letters_active_sequence_key ON public\.fiscal_correction_letters USING btree \(tenant_id, company_id, document_id, sequence\)\n\s+WHERE \(state = ANY \(ARRAY\['pendente'::text, 'registrada'::text\]\)\);/u);
    expect(code).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_correction_letters TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*fiscal_correction_letters TO/u);
    expect(code).toContain('REVOKE ALL ON TABLE public.fiscal_correction_letters FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
  });

  it('guarda: só nota autorizada de NF-e, CT-e e CT-e OS; transições; evento cce da mesma nota e protocolo; DELETE e TRUNCATE recusados', () => {
    expect(code).toContain("v_type <> ALL (ARRAY['nfe', 'cte', 'cteos'])");
    expect(code).toContain("v_status <> 'autorizada'");
    expect(code).toContain('v_version IS DISTINCT FROM 2');
    expect(code).toContain("OLD.state = 'pendente' AND NEW.state = ANY (ARRAY['registrada', 'rejeitada', 'nao_enviada'])");
    expect(code).toContain("OLD.state = 'nao_enviada' AND NEW.state = 'pendente'");
    expect(code).toContain("e.kind = 'cce' AND e.result = 'registrado' AND e.protocol = NEW.protocol AND e.sequence = NEW.sequence");
    expect(code).toContain("RAISE EXCEPTION 'CCE_LETTER_IMMUTABLE'");
    expect(code).toContain('CREATE TRIGGER trg_fiscal_correction_letters_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_correction_letters');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_correction_letters_no_truncate BEFORE TRUNCATE ON public.fiscal_correction_letters');
    expect(code).toContain('EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation()');
  });

  it('down/ roda como dz23_migrator, recusa com carta gravada e só então apaga a tabela e a função', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_CCE_MIGRATION_ROLE:%'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_CCE_DOWN_HAS_ROWS:%'");
    expect(downCode.indexOf('DZ23_F4_CCE_DOWN_HAS_ROWS')).toBeLessThan(downCode.indexOf('DROP TABLE public.fiscal_correction_letters;'));
    expect(downCode).toContain('DROP FUNCTION dz23_private.f4_correction_letter_guard();');
  });
});
