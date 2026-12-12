import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  NUMBER_CONSUMING_STATUSES,
  VOID_JUSTIFICATION_MAX,
  VOID_JUSTIFICATION_MIN,
  VOID_NUMBER_MAX,
  VOID_ORIGINS,
  VOID_STATES,
} from '../api/src/fiscal/events/void-numbers.index.js';
import { CANONICAL_FISCAL_STATUSES } from '../api/src/fiscal/providers/index.js';

/*
 * F4-E3: migração 20261210000700_f4_inutilizacao.sql (teste estático; o efeito no banco fica em f4-inutilizacao.integration.test.ts,
 * banco descartável dz23_f4_e3).
 *   1. fiscal_number_voids: RLS ligado e forçado, política por empresa, FK composta para o estabelecimento; app sem DELETE e sem TRUNCATE;
 *   2. domínios do banco = os do TS (estados, origens, estados de nota que consomem número) e os limites da fonte (justificativa 15–255,
 *      série 0–999, números 1–999999999, protocolo de 15 dígitos só na homologada);
 *   3. unicidade da chave de idempotência por empresa;
 *   4. gatilho de guarda: transições, faixa sem nota viva e sem sobreposição sob trava, homologada imutável, DELETE recusado;
 *   5. down/ existe e recusa com inutilização gravada.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000700_f4_inutilizacao.sql';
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

describe('F4-E3: migração da inutilização de numeração (estático)', () => {
  it('existe com o down/, vem depois da E2 (000660) e antes da M3 (000720), confere papel e dependências e não usa SECURITY DEFINER', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000660').toBe(true);
    expect(name < '20261210000720').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_VOID_MIGRATION_ROLE:%'");
    for (const dependency of ['public.fiscal_documents', 'public.company_establishments']) expect(code).toContain(`'${dependency}'`);
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS (estados, origens, modelos) e limites da fonte (justificativa 15–255, série 0–999, números até 999999999)', () => {
    expect(sorted(quoted(constraint(code, 'fiscal_number_voids_state_check')))).toEqual(sorted(VOID_STATES));
    expect(sorted(quoted(constraint(code, 'fiscal_number_voids_origin_check')))).toEqual(sorted(VOID_ORIGINS));
    expect(sorted(quoted(constraint(code, 'fiscal_number_voids_model_check')))).toEqual(['55', '65']);
    expect(constraint(code, 'fiscal_number_voids_justification_check')).toContain(`BETWEEN ${VOID_JUSTIFICATION_MIN} AND ${VOID_JUSTIFICATION_MAX}`);
    expect(constraint(code, 'fiscal_number_voids_justification_check')).toContain('[[:cntrl:]]');
    expect(constraint(code, 'fiscal_number_voids_series_check')).toContain('^(0|[1-9][0-9]{0,2})$');
    const range = constraint(code, 'fiscal_number_voids_range_check');
    expect(range).toContain('number_from >= 1');
    expect(range).toContain('number_to >= number_from');
    expect(range).toContain(`number_to <= ${VOID_NUMBER_MAX}`);
    expect(constraint(code, 'fiscal_number_voids_hash_check')).toContain('^[0-9a-f]{64}$');
    expect(sorted(quoted(constraint(code, 'fiscal_number_voids_environment_check')))).toEqual(['homologacao', 'producao', 'simulacao']);
    // Protocolo de 15 dígitos e o instante do registro só na inutilização HOMOLOGADA.
    const proof = constraint(code, 'fiscal_number_voids_proof_check');
    expect(proof).toContain("state = 'homologada'");
    expect(proof).toContain('^[0-9]{15}$');
    expect(proof).toContain('registered_at IS NOT NULL');
    expect(constraint(code, 'fiscal_number_voids_concluded_check')).toContain("(state = 'pendente'::text) = (concluded_at IS NULL)");
  });

  it('RLS por empresa, FK composta (estabelecimento), unicidade da chave, privilégio mínimo (sem DELETE)', () => {
    expect(code).toContain('ALTER TABLE public.fiscal_number_voids ENABLE ROW LEVEL SECURITY;');
    expect(code).toContain('ALTER TABLE public.fiscal_number_voids FORCE ROW LEVEL SECURITY;');
    for (const action of ['select', 'insert', 'update']) expect(code).toContain(`CREATE POLICY fiscal_number_voids_app_${action} ON public.fiscal_number_voids`);
    expect(code).toContain('CREATE POLICY fiscal_number_voids_migrator ON public.fiscal_number_voids TO dz23_migrator');
    expect(code).not.toContain('CREATE POLICY fiscal_number_voids_app_delete');
    expect(code).toContain('FOREIGN KEY (tenant_key, company_key, establishment_id)');
    expect(code).toContain('REFERENCES public.company_establishments (tenant_id, company_id, id)');
    expect(code).toContain('UNIQUE (tenant_id, company_id, idempotency_key_hash)');
    expect(code).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_number_voids TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*fiscal_number_voids TO/u);
    expect(code).toContain('REVOKE ALL ON TABLE public.fiscal_number_voids FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
  });

  it('guarda: transições; sobreposição e nota viva sob trava; só estados de nota que consomem número (os mesmos do TS); DELETE e TRUNCATE recusados', () => {
    expect(code).toContain("OLD.state = 'pendente' AND NEW.state = ANY (ARRAY['homologada', 'rejeitada', 'nao_enviada'])");
    expect(code).toContain("OLD.state = 'nao_enviada' AND NEW.state = 'pendente'");
    expect(code).toContain('pg_catalog.pg_advisory_xact_lock(');
    expect(code).toContain("HINT = 'DZ23_VOID_RANGE_OVERLAP'");
    expect(code).toContain("HINT = 'DZ23_VOID_RANGE_HAS_DOCUMENT'");
    expect(code).toContain("v.state = ANY (ARRAY['pendente', 'homologada'])");
    expect(code).toContain('v.number_from <= NEW.number_to AND v.number_to >= NEW.number_from');
    expect(code).toContain('d.model_version = 2');
    expect(code).toContain("d.type = (CASE NEW.model WHEN '55' THEN 'nfe' ELSE 'nfce' END)");
    const list = code.match(/d\.canonical_status = ANY \(ARRAY\[([^\]]+)\]\)/u);
    expect(list).not.toBeNull();
    expect(sorted(quoted(list![1]!))).toEqual(sorted(NUMBER_CONSUMING_STATUSES));
    // A rejeitada e o rascunho não consomem o número; todos os estados que consomem existem no domínio da nota.
    expect(NUMBER_CONSUMING_STATUSES).not.toContain('rejeitada');
    expect(NUMBER_CONSUMING_STATUSES).not.toContain('rascunho');
    for (const status of NUMBER_CONSUMING_STATUSES) expect(CANONICAL_FISCAL_STATUSES as readonly string[]).toContain(status);
    expect(code).toContain("RAISE EXCEPTION 'NUMBER_VOID_IMMUTABLE'");
    expect(code).toContain('CREATE TRIGGER trg_fiscal_number_voids_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_number_voids');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_number_voids_no_truncate BEFORE TRUNCATE ON public.fiscal_number_voids');
    expect(code).toContain('EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation()');
  });

  it('down/ roda como dz23_migrator, recusa com inutilização gravada e só então apaga a tabela e a função', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_VOID_MIGRATION_ROLE:%'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_VOID_DOWN_HAS_ROWS:%'");
    expect(downCode.indexOf('DZ23_F4_VOID_DOWN_HAS_ROWS')).toBeLessThan(downCode.indexOf('DROP TABLE public.fiscal_number_voids;'));
    expect(downCode).toContain('DROP FUNCTION dz23_private.f4_number_void_guard();');
  });
});
