import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { RETENTION_POLICIES, RETENTION_SOURCE_CLASS } from '../api/src/privacy/retention/retention-policy.js';

/*
 * F3-GUARDA: a migração 20261203001800_f3_guarda_por_classe.sql e o down (texto). O comportamento no Postgres está em
 * f3-guarda.integration.test.ts e o ciclo up → down → up em migration-cycle.integration.test.ts.
 *   - a semente de public.privacy_retention_policies é IGUAL ao catálogo do TypeScript (classe a classe, campo a campo);
 *   - o mapa fonte → classe do banco é igual ao do TypeScript;
 *   - as funções da anonimização (financeiro e DDA) não calculam mais "ano + 5" à mão: chamam a política;
 *   - o expurgo é SECURITY DEFINER com dono dz23_migrator, search_path fixo, só dz23_app executa; nunca apaga razão nem
 *     trilha de auditoria;
 *   - o down recusa com eliminação registrada (à prova de RLS) e devolve as funções da 001797 e da 001750 iguais.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261203001800_f3_guarda_por_classe.sql';
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const upUrl = new URL(name, scriptsDir);
const downUrl = new URL(`down/${name}`, scriptsDir);
const up = existsSync(upUrl) ? read(upUrl) : '';
const down = existsSync(downUrl) ? read(downUrl) : '';
const withoutComments = (sql: string) => sql.replace(/--[^\n]*/gu, '');

/** Literais de uma linha de VALUES: 'texto' (com '' escapado), número, true/false, NULL. */
function sqlValues(row: string): Array<string | number | boolean | null> {
  const values: Array<string | number | boolean | null> = [];
  const pattern = /\s*(?:'((?:[^']|'')*)'|(-?\d+)|(true|false)|(NULL))\s*(?:,|$)/guy;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(row)) !== null && match[0] !== '') {
    if (match[1] !== undefined) values.push(match[1].replace(/''/gu, "'"));
    else if (match[2] !== undefined) values.push(Number(match[2]));
    else if (match[3] !== undefined) values.push(match[3] === 'true');
    else values.push(null);
  }
  return values;
}

/** Corpo entre os marcadores $anonymize$ de uma função (o que o catálogo guarda em prosrc). */
function body(sql: string, header: string): string {
  const start = sql.indexOf(header);
  if (start < 0) return '';
  const open = sql.indexOf('$anonymize$', start);
  const close = sql.indexOf('$anonymize$;', open + 1);
  return sql.slice(open, close);
}

describe('F3-GUARDA: migração 001800 (texto)', () => {
  it('existe com o down de mesmo nome e segue o molde (papel, trava curta, search_path, sem transação própria)', () => {
    expect(up, 'up').not.toBe('');
    expect(down, 'down').not.toBe('');
    for (const sql of [up, down]) {
      expect(sql).toMatch(/^SET LOCAL lock_timeout = '\d+s';$/mu);
      expect(sql).toMatch(/IF CURRENT_USER <> 'dz23_migrator'/u);
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
      // SET CONSTRAINTS vale só para a transação (o down confere já a FK adiável do evento).
      expect(sql).not.toMatch(/^SET (?!LOCAL |CONSTRAINTS )/mu);
    }
  });

  it('a semente da política é igual ao catálogo do TypeScript, classe a classe', () => {
    const seed = up.slice(up.indexOf('INSERT INTO public.privacy_retention_policies'), up.indexOf(';\n', up.indexOf('INSERT INTO public.privacy_retention_policies')));
    expect(seed).toContain('(policy_class, class_number, version, title, reference_fact, rule, amount, follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar, created_by)');
    const rows = [...seed.matchAll(/^\s*\((.*)\),?$/gmu)].map((match) => sqlValues(match[1]!));
    // Junção F5 onda 1: a semente desta migração são as classes 1–9 da F3; a classe 19 (ordem_servico) é semeada pela
    // 20261213000360 e conferida campo a campo em f5-guarda-ordem-servico-migration.test.ts; a 19 v2 e a 20, pela 20261222000600
    // e em f6-guarda-classes-19-20-migration.test.ts (as três juntas = o catálogo).
    expect(RETENTION_POLICIES.filter((policy) => policy.classNumber > 9).map((policy) => `${policy.policyClass} v${policy.version}`))
      .toEqual(['ordem_servico v1', 'ordem_servico v2', 'exportacao_relatorio v1', 'registro_excluido v1', 'aceite_termos v1']);
    expect(rows.map((row) => row.slice(0, 13))).toEqual(RETENTION_POLICIES.filter((policy) => policy.classNumber <= 9).map((policy) => [
      policy.policyClass, policy.classNumber, policy.version, policy.title, policy.referenceFact, policy.rule, policy.amount,
      policy.followsLinked, policy.extendedHold, policy.legalBasis, policy.afterPeriod, policy.valueOrigin, policy.aValidar,
    ]));
  });

  it('o mapa fonte → classe do banco é o do TypeScript', () => {
    const fn = up.slice(up.indexOf('CREATE FUNCTION dz23_private.privacy_retention_source_class'), up.indexOf('$class$;'));
    const pairs = Object.fromEntries([...fn.matchAll(/WHEN '([a-z_]+)' THEN '([a-z_]+)'/gu)].map((match) => [match[1], match[2]]));
    expect(pairs).toEqual(RETENTION_SOURCE_CLASS);
  });

  it('a anonimização do financeiro e do DDA não calcula mais "ano + 5": chama a política da classe e grava classe e versão', () => {
    const finance = body(up, 'CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance');
    const dda = body(up, 'CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_dda');
    expect(finance).not.toBe('');
    expect(dda).not.toBe('');
    for (const text of [finance, dda]) {
      expect(text).not.toMatch(/make_date\(/u);
      expect(text).not.toMatch(/\+ 5, 12, 31/u);
      expect(text).not.toMatch(/5 anos/u);
    }
    expect(finance).toContain("dz23_private.privacy_retention_until('titulo', dz23_private.privacy_document_fact_date(d.tenant_id, d.company_id, d.id))");
    expect(finance).toContain("dz23_private.privacy_retention_until('contrato',");
    expect(dda).toContain("dz23_private.privacy_retention_until('titulo',");
    expect(dda).toMatch(/policy_class, policy_version/u);
  });

  it('registro de guarda: classe e versão obrigatórias no INSERT, base legal da classe (gatilho)', () => {
    expect(up).toContain('ALTER TABLE public.privacy_retention_records ADD COLUMN policy_class text');
    expect(up).toContain('ALTER TABLE public.privacy_retention_records ADD COLUMN policy_version integer');
    expect(up).toMatch(/CREATE TRIGGER trg_privacy_retention_records_policy BEFORE INSERT ON public\.privacy_retention_records/u);
    for (const code of ['PRIVACY_RETENTION_POLICY_REQUIRED', 'PRIVACY_RETENTION_POLICY_CLASS_MISMATCH', 'PRIVACY_RETENTION_LEGAL_BASIS_MISMATCH']) expect(up).toContain(code);
  });

  it('funções SECURITY DEFINER: só o expurgo e as duas anonimizações, dono dz23_migrator, search_path fixo, sem PUBLIC', () => {
    const definers = [...up.matchAll(/CREATE (?:OR REPLACE )?FUNCTION (dz23_private\.\w+)\([^)]*\)[^\n]*\n\s+LANGUAGE \w+(?: STABLE| IMMUTABLE)? SECURITY DEFINER\n\s+SET search_path TO 'pg_catalog'/gu)]
      .map((match) => match[1]).sort();
    expect(definers).toEqual(['dz23_private.f3_anonymize_party_dda', 'dz23_private.f3_anonymize_party_finance', 'dz23_private.privacy_purge_expired']);
    expect(up).toMatch(/ALTER FUNCTION dz23_private\.privacy_purge_expired\(text, text, text, integer\) OWNER TO dz23_migrator;/u);
    expect(up).toMatch(/REVOKE ALL ON FUNCTION dz23_private\.privacy_purge_expired\(text, text, text, integer\) FROM PUBLIC;/u);
    expect(up).toMatch(/GRANT EXECUTE ON FUNCTION dz23_private\.privacy_purge_expired\(text, text, text, integer\) TO dz23_app;/u);
    // Toda função nova tem search_path fixo.
    for (const match of up.matchAll(/CREATE (?:OR REPLACE )?FUNCTION (dz23_private\.\w+)\(/gu)) {
      const rest = up.slice(match.index!, match.index! + 600);
      expect(rest, match[1]).toMatch(/SET search_path TO 'pg_catalog'/u);
    }
    // Conferência final: dono de TODA SECURITY DEFINER (proowner), corpo pelo PERFORM ... IF NOT FOUND.
    expect(up).toMatch(/p\.proowner IS DISTINCT FROM v_migrator/u);
    expect(up).toMatch(/PERFORM 1 FROM pg_catalog\.pg_proc[\s\S]*?IF NOT FOUND THEN/u);
  });

  it('o expurgo nunca apaga razão nem trilha de auditoria; só elimina guarda vencida e o arquivo do extrato', () => {
    const code = withoutComments(up);
    // Fora das anonimizações copiadas (que só trocam a DESCRIÇÃO do razão pelo rótulo, como na 001797), nada toca o razão
    // nem a trilha; e nada apaga linha delas em lugar nenhum da migração.
    const outsideAnonymization = code.slice(0, code.indexOf('CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance'))
      + code.slice(code.indexOf('CREATE FUNCTION dz23_private.privacy_purge_expired'));
    expect(outsideAnonymization).not.toMatch(/(DELETE\s+FROM|UPDATE|TRUNCATE)\s+(TABLE\s+)?public\.(fin_ledger_entries|audit_trail|fin_settlements|accounting_events)\b/iu);
    expect(code).not.toMatch(/(DELETE\s+FROM|TRUNCATE)\s+(TABLE\s+)?public\.(fin_ledger_entries|audit_trail|fin_settlements|accounting_events)\b/iu);
    const purge = code.slice(code.indexOf('CREATE FUNCTION dz23_private.privacy_purge_expired'), code.indexOf('$purge$;'));
    expect([...purge.matchAll(/DELETE\s+FROM\s+(public\.\w+)/giu)].map((match) => match[1])).toEqual(['public.privacy_retention_records']);
    expect([...purge.matchAll(/UPDATE\s+(public\.\w+)/giu)].map((match) => match[1])).toEqual(['public.fin_statement_imports']);
    expect(purge).toContain("p_mode <> ALL (ARRAY['simular', 'real'])");
    expect(purge).toContain("IF p_mode = 'real'");
    expect(purge).toContain('PRIVACY_PURGE_SCOPE_MISMATCH');
  });

  it('down: recusa com eliminação, guarda com classe ou trava registradas (à prova de RLS) e devolve as funções da 001797 e da 001750', () => {
    const code = withoutComments(down);
    for (const refusal of ['DZ23_F3_GUARDA_DOWN_HAS_PURGE', 'DZ23_F3_GUARDA_DOWN_HAS_ROWS']) expect(code).toContain(refusal);
    expect(code).toMatch(/LOCK TABLE public\.privacy_purge_events IN ACCESS EXCLUSIVE MODE;/u);
    expect(code).toMatch(/ALTER TABLE public\.privacy_purge_events NO FORCE ROW LEVEL SECURITY;/u);
    expect(code).toContain("SELECT pg_catalog.set_config('row_security', 'off', true);");
    // A recusa vem antes de qualquer DROP.
    expect(code.indexOf('DZ23_F3_GUARDA_DOWN_HAS_PURGE')).toBeLessThan(code.search(/^DROP /mu));
    const fix8 = read(new URL('20261203001797_f3_fix8_evento_contabil_e_guarda.sql', scriptsDir));
    const fix4 = read(new URL('20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql', scriptsDir));
    expect(body(down, 'CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance')).toBe(body(fix8, 'CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_finance'));
    expect(body(down, 'CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_dda')).toBe(body(fix4, 'CREATE FUNCTION dz23_private.f3_anonymize_party_dda'));
    expect(body(down, 'CREATE OR REPLACE FUNCTION dz23_private.f3_anonymize_party_dda')).not.toBe('');
  });
});
