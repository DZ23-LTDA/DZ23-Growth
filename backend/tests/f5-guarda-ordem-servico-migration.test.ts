import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { RETENTION_POLICIES } from '../api/src/privacy/retention/retention-policy.js';
import { SERVICE_ORDER_RETENTION_CLASS } from '../api/src/service-orders/index.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * Junção da onda 1 da F5 (F5-E1, juncoes.md item 7; PEND-85): migração 20261213000360_f5_guarda_ordem_servico.sql (texto).
 * O comportamento no Postgres está em f5-guarda-ordem-servico.integration.test.ts e f3-guarda.integration.test.ts (tabela =
 * catálogo; mesma data no TS e no SQL para TODAS as classes), e o ciclo up → down → up em migration-cycle.integration.test.ts.
 *   - a semente da classe 19 é IGUAL à política `ordem_servico` do catálogo do TypeScript, campo a campo;
 *   - a regra nova `indeterminado` (sem quantidade) entra no CHECK e na função de prazo, que devolve nulo (não vence);
 *   - o resto da função é o corpo da 20261203001801 (F3-FIX9), e o down/ devolve esse corpo IGUAL;
 *   - o down/ recusa com anexo de OS sob a classe e religa o gatilho de só-inserção.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000360_f5_guarda_ordem_servico.sql';
// FIX-F5-O1: arquivo ausente FALHA (antes virava '' e as asserções "não contém" passavam com o arquivo sumido).
const read = (url: URL) => {
  if (!existsSync(url)) throw new Error(`arquivo da migração ausente: ${url.pathname}`);
  return readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const fix9 = read(new URL('20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql', scriptsDir));
const withoutComments = (sql: string) => sql.replace(/--[^\n]*/gu, '');

/** Literais de uma linha de VALUES: 'texto' (com '' escapado), número, true/false, NULL (o mesmo leitor da F3-GUARDA). */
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

/** A definição inteira de privacy_retention_until (do CREATE OR REPLACE até o `$until$;`). */
function untilFunction(sql: string): string {
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION dz23_private.privacy_retention_until');
  if (start < 0) return '';
  return sql.slice(start, sql.indexOf('$until$;', start) + '$until$;'.length);
}

describe('junção F5 onda 1: classe de guarda ordem_servico (migração 000360, texto)', () => {
  it('existe com o down/ e segue o molde (papel, trava curta, search_path, sem transação própria); ordena depois da 000350', () => {
    expect(up, 'up').not.toBe('');
    expect(down, 'down').not.toBe('');
    expect(name > '20261213000350_f5_ordens_de_servico.sql').toBe(true);
    for (const sql of [up, down]) {
      expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
      expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_MIGRATION_ROLE:%'");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
      expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    }
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DEPENDENCY_MISSING'");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_ALREADY_SEEDED'");
  });

  it('a semente da classe 19 é igual à v1 da política ordem_servico do catálogo, campo a campo, e é a classe dos anexos da OS', () => {
    const start = up.indexOf('INSERT INTO public.privacy_retention_policies');
    const seed = up.slice(start, up.indexOf(';\n', start));
    expect(seed).toContain('(policy_class, class_number, version, title, reference_fact, rule, amount, follows_linked, extended_hold, legal_basis, after_period, value_origin, a_validar, created_by)');
    const rows = [...seed.matchAll(/^\s*\((.*)\),?$/gmu)].map((match) => sqlValues(match[1]!));
    // FIX-GUARDA-19: esta migração semeia a v1 (histórico); a v2 é da 20261222000600.
    const policy = RETENTION_POLICIES.find((item) => item.policyClass === 'ordem_servico' && item.version === 1)!;
    expect(rows).toEqual([[
      policy.policyClass, policy.classNumber, policy.version, policy.title, policy.referenceFact, policy.rule, policy.amount,
      policy.followsLinked, policy.extendedHold, policy.legalBasis, policy.afterPeriod, policy.valueOrigin, policy.aValidar, 'migracao:20261213000360',
    ]]);
    expect(RETENTION_POLICIES.filter((item) => item.classNumber === 19 && item.version === 1)).toEqual([policy]);
    expect(policy).toMatchObject({ classNumber: 19, rule: 'indeterminado', amount: null, aValidar: true });
    expect(policy.legalBasis).toMatch(/PEND-85/u);
    expect(policy.legalBasis.length).toBeLessThanOrEqual(300);
    expect(SERVICE_ORDER_RETENTION_CLASS).toBe(policy.policyClass);
  });

  it('CHECK aceita indeterminado sem quantidade; a função devolve nulo para ela e o resto é o corpo da F3-FIX9', () => {
    const code = withoutComments(up);
    expect(code).toContain("OR ((rule = ANY (ARRAY['maior_ligado', 'indeterminado'])) AND (amount IS NULL)))");
    const upFn = untilFunction(up);
    const fix9Fn = untilFunction(fix9);
    expect(fix9Fn).not.toBe('');
    expect(upFn).toContain("  IF v_policy.rule = 'indeterminado' THEN\n    RETURN NULL;\n  END IF;\n");
    // Tirando o ramo novo (e o comentário dele), o corpo é o da F3-FIX9, letra por letra.
    const withoutBranch = upFn.replace(
      "  -- Junção F5 onda 1 (PEND-85): prazo ainda a validar com contador e advogado — não vence (nulo), com ou sem ligado.\n  IF v_policy.rule = 'indeterminado' THEN\n    RETURN NULL;\n  END IF;\n",
      '',
    );
    expect(withoutBranch).toBe(fix9Fn);
    // Conferência final falha fechada: a semente, a matriz com 10 classes, a conta e a função (dono, sem definer, search_path).
    for (const code of ['DZ23_F5_GUARDA_OS_SEED', 'DZ23_F5_GUARDA_OS_MATRIX', 'DZ23_F5_GUARDA_OS_UNTIL', 'DZ23_F5_GUARDA_OS_FUNCTION']) {
      expect(up, code).toContain(`RAISE EXCEPTION '${code}'`);
    }
  });

  it('down/: recusa com anexo sob a classe, tira só a linha 19 com o gatilho religado, volta o CHECK e o corpo da F3-FIX9', () => {
    const code = withoutComments(down);
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DOWN_HAS_ROWS:%'");
    expect(code).toContain("FROM public.service_order_attachments AS a WHERE a.retention_class = 'ordem_servico'");
    const refusal = code.indexOf('DZ23_F5_GUARDA_OS_DOWN_HAS_ROWS');
    const disable = code.indexOf('ALTER TABLE public.privacy_retention_policies DISABLE TRIGGER trg_privacy_retention_policies_append_only;');
    const remove = code.indexOf("DELETE FROM public.privacy_retention_policies WHERE policy_class = 'ordem_servico' AND version = 1;");
    const enable = code.indexOf('ALTER TABLE public.privacy_retention_policies ENABLE TRIGGER trg_privacy_retention_policies_append_only;');
    expect(refusal).toBeGreaterThan(-1);
    expect(refusal).toBeLessThan(disable);
    expect(disable).toBeLessThan(remove);
    expect(remove).toBeLessThan(enable);
    expect(code).toContain("OR ((rule = 'maior_ligado') AND (amount IS NULL)))");
    expect(untilFunction(down)).toBe(untilFunction(fix9));
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DOWN_TRIGGER'");
  });

  it('FIX-F5-O1: o ramo indeterminado vem ANTES da validação da data do fato (OS sem data de fato não estoura); conferência final prova', () => {
    const upFn = untilFunction(up);
    const branch = upFn.indexOf("IF v_policy.rule = 'indeterminado' THEN");
    expect(branch).toBeGreaterThan(-1);
    expect(branch).toBeGreaterThan(upFn.indexOf('PRIVACY_RETENTION_CLASS_UNKNOWN'));
    expect(branch).toBeLessThan(upFn.indexOf('PRIVACY_RETENTION_DATE_INVALID'));
    expect(withoutComments(up)).toContain("OR dz23_private.privacy_retention_until('ordem_servico', NULL) IS NOT NULL");
  });

  it('FIX-F5-O1: down/ recusa fora de transação explícita antes de qualquer mudança e confere a matriz sem contagem fixa', () => {
    const code = withoutComments(down);
    // FIX-F5-O2 (item 9): guarda sem relógio (marcador da transação antes, condição no primeiro DO).
    const refusal = code.indexOf(F5_DOWN_GUARD);
    expect(refusal).toBeGreaterThan(-1);
    expect(code).not.toContain('transaction_timestamp');
    expect(code.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(code.indexOf(F5_DOWN_MARKER)).toBeLessThan(refusal);
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_GUARDA_OS_DOWN_NOT_IN_TRANSACTION'");
    expect(refusal).toBeLessThan(code.indexOf('ALTER TABLE public.privacy_retention_policies DISABLE TRIGGER'));
    // FIX-F5-O3 (B8): o papel é conferido ANTES da transação (quem não é migrador recebe a mensagem do papel).
    expect(code.indexOf("IF CURRENT_USER <> 'dz23_migrator'")).toBeGreaterThan(-1);
    expect(code.indexOf("IF CURRENT_USER <> 'dz23_migrator'")).toBeLessThan(refusal);
    // Sem "<> 9": confere contra a contagem de ANTES do down (menos a linha 19) e que nenhuma classe usa a regra nova.
    expect(code).not.toMatch(/count\(\*\) FROM public\.privacy_retention_policies\) <> \d+/u);
    expect(code).toContain("pg_catalog.set_config('dz23.f5_guarda_os_down_before'");
    expect(code).toContain("pg_catalog.current_setting('dz23.f5_guarda_os_down_before')::bigint - 1");
    expect(code).toContain("EXISTS (SELECT 1 FROM public.privacy_retention_policies AS p WHERE p.rule = 'indeterminado')");
  });
});
