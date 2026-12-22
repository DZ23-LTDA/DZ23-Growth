import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { RETENTION_POLICIES } from '../api/src/privacy/retention/retention-policy.js';
import { MEDIA_RETENTION_SYSTEM_ACTOR } from '../api/src/service-orders/attachments/media-retention.job.js';

/*
 * FIX-GUARDA-19 (R-F6-20), estático: migração 20261222000600_f6_guarda_classes_19_20.sql e o down/. Semente = catálogo do
 * TypeScript, campo a campo; o prazo do expurgo da mídia da OS lido da tabela; autor do expurgo fixo no banco; e o down/ devolve
 * as funções da 20261222000200 letra por letra. O comportamento está em f6-guarda-classes-19-20.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const NAME = '20261222000600_f6_guarda_classes_19_20.sql';
const up = read(new URL(NAME, scripts));
const down = read(new URL(`down/${NAME}`, scripts));
const p88 = read(new URL('20261222000200_f6_expurgo_midia_os.sql', scripts));
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

/** Do cabeçalho da função (sem o CREATE) até o fim do corpo. */
function fn(sql: string, name: string, tag: string): string {
  const start = sql.indexOf(`FUNCTION dz23_private.${name}(`);
  if (start < 0) throw new Error(`função ausente: ${name}`);
  const open = sql.indexOf(`$${tag}$`, start);
  return sql.slice(start, sql.indexOf(`$${tag}$`, open + 1) + tag.length + 2);
}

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

describe('FIX-GUARDA-19: migração 20261222000600 (classes 19 v2 e 20; autor do expurgo)', () => {
  it('existe com o par down/ e segue o bloco padrão (trava curta, papel, search_path, sem transação própria)', () => {
    for (const sql of [up, down]) {
      expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
      expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
      expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    }
    expect(up.indexOf('DZ23_F6_GUARDA_CLASSES_MIGRATION_ROLE')).toBeLessThan(up.indexOf('INSERT INTO'));
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_DEPENDENCY_MISSING'");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_ALREADY_SEEDED'");
  });

  it('a semente é igual ao catálogo, campo a campo, e a v1 da classe 19 não é tocada', () => {
    const start = up.indexOf('INSERT INTO public.privacy_retention_policies');
    const seed = up.slice(start, up.indexOf(';\n', start));
    const rows = [...seed.matchAll(/^\s*\((.*)\),?$/gmu)].map((match) => sqlValues(match[1]!));
    const added = RETENTION_POLICIES.filter((policy) => policy.classNumber === 20 || (policy.classNumber === 19 && policy.version === 2));
    expect(added).toHaveLength(2);
    expect(rows).toEqual(added.map((policy) => [
      policy.policyClass, policy.classNumber, policy.version, policy.title, policy.referenceFact, policy.rule, policy.amount,
      policy.followsLinked, policy.extendedHold, policy.legalBasis, policy.afterPeriod, policy.valueOrigin, policy.aValidar, 'migracao:20261222000600',
    ]));
    expect(code(up)).not.toMatch(/\b(DELETE FROM|TRUNCATE|DROP|DISABLE TRIGGER)\b/u);
    expect(code(up)).not.toMatch(/UPDATE public\.privacy_retention_policies/u);
  });

  it('autor do expurgo: só a constante da rotina; purged_by nunca recebe o parâmetro; mesma assinatura', () => {
    const purge = fn(up, 'f6_service_order_media_purge', 'purge');
    expect(purge).toContain(`v_actor constant text := '${MEDIA_RETENTION_SYSTEM_ACTOR}';`);
    expect(purge).toContain('IF p_actor IS DISTINCT FROM v_actor THEN');
    expect(purge).toContain("RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_ACTOR' USING ERRCODE = '42501'");
    expect(purge).toContain('purged_by = v_actor');
    expect(purge).not.toMatch(/purged_by = [^v]/u);
    expect(purge.split('\n')[0]).toBe(fn(p88, 'f6_service_order_media_purge', 'purge').split('\n')[0]);
    expect(purge.indexOf('f6_service_order_media_assert(')).toBeLessThan(purge.indexOf('v_actor THEN'));
    expect(purge.indexOf('v_actor THEN')).toBeLessThan(purge.indexOf('UPDATE public.service_order_attachments'));
  });

  it('prazo do expurgo: lido da política vigente da classe na tabela, sem número no corpo; regra que não é de meses não vence nada', () => {
    const rule = fn(up, 'f6_service_order_media_candidates', 'candidates');
    expect(rule).toContain("FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'ordem_servico' ORDER BY p.version DESC LIMIT 1");
    expect(rule).toContain('pg_catalog.make_interval(months => policy.amount)');
    expect(rule).toContain("policy.rule = 'meses'");
    expect(rule).not.toMatch(/years =>|=> \d/u);
    // O resto da regra (fechamento, fuso, trava) continua.
    for (const kept of ["e.to_status = ANY (ARRAY['concluida', 'faturada', 'cancelada'])", 'pg_catalog.max(e.occurred_at) AS closed_at',
      'SELECT c.timezone AS tz FROM public.companies AS c', 'h.party_id = closed.customer_party_id AND h.released_at IS NULL', 'a.purged_at IS NULL']) {
      expect(rule, kept).toContain(kept);
    }
  });

  it('dono, search_path e ACL: nada para PUBLIC; EXECUTE do app só no expurgo; SECURITY DEFINER só no expurgo', () => {
    const body = code(up);
    for (const signature of ['f6_service_order_media_candidates(text, text, date)', 'f6_service_order_media_purge(text, text, uuid, date, text)']) {
      expect(body).toContain(`ALTER FUNCTION dz23_private.${signature} OWNER TO dz23_migrator;`);
      expect(body).toContain(`REVOKE ALL ON FUNCTION dz23_private.${signature} FROM PUBLIC;`);
    }
    expect([...body.matchAll(/GRANT EXECUTE ON FUNCTION dz23_private\.(\w+)\([^)]*\) TO (\w+);/gu)].map((match) => `${match[1]}>${match[2]}`)).toEqual(['f6_service_order_media_purge>dz23_app']);
    expect(fn(up, 'f6_service_order_media_candidates', 'candidates')).not.toContain('SECURITY DEFINER');
    expect(fn(up, 'f6_service_order_media_purge', 'purge')).toContain('SECURITY DEFINER');
    for (const label of ['semente', 'v1', 'prazo', 'funcao:%', 'corpo']) expect(up).toContain(`DZ23_F6_GUARDA_CLASSES_CHECK:${label}`);
  });

  it('down/: recusa fora de transação, tira só as duas linhas com o gatilho religado e devolve as funções da 20261222000200 iguais', () => {
    const body = code(down);
    expect(body).toContain("SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);");
    expect(body).toContain("RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_DOWN_NOT_IN_TRANSACTION'");
    const steps = ['DZ23_F6_GUARDA_CLASSES_DOWN_NOT_IN_TRANSACTION', 'DISABLE TRIGGER trg_privacy_retention_policies_append_only;',
      "WHERE (p.policy_class = 'ordem_servico' AND p.version = 2) OR (p.policy_class = 'exportacao_relatorio' AND p.version = 1);", 'ENABLE TRIGGER trg_privacy_retention_policies_append_only;'].map((step) => body.indexOf(step));
    expect(steps.every((at) => at > 0)).toBe(true);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(body.match(/^DO \$/gmu)).toHaveLength(1);
    for (const [name, tag] of [['f6_service_order_media_candidates', 'candidates'], ['f6_service_order_media_purge', 'purge']] as const) {
      expect(fn(down, name, tag), name).toBe(fn(p88, name, tag));
    }
  });
});
