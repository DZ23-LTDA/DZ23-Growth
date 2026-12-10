import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F3-DOWNS (GOAL V3.2 §5 item 12): toda migração `up` em scripts/ tem o seu `down/` com o mesmo nome,
 * e todo `down/` segue o mesmo molde (rodado à mão, numa transação, como dz23_migrator):
 *   - SET LOCAL lock_timeout, recusa de papel que não seja o migrador, search_path vazio no começo
 *     e devolvido no fim; nenhum BEGIN/COMMIT/ROLLBACK nem meta-comando do psql;
 *   - down que apaga estrutura com dado (DROP TABLE, DROP COLUMN, DELETE, TRUNCATE) RECUSA antes
 *     quando há dado que se perderia (RAISE EXCEPTION além da recusa de papel). Os downs da F1–F3
 *     que ainda não recusam ficam numa lista de dívida (DW-04 em docs/database/plano-downs-f0.md):
 *     a lista só diminui — down novo não entra nela, e quem passar a recusar tem de sair dela;
 *   - linha de base e C4 são irreversíveis por desenho: o down só recusa (DZ23_F0_DOWN_IRREVERSIBLE);
 *   - downs da F0 que reabrem uma brecha de segurança fechada pela up só rodam com a chave
 *     dz23.allow_weaker_security_down = 'on' na transação.
 * O ciclo up → down → up no Postgres está em migration-cycle.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const downDir = new URL('down/', scriptsDir);
const sqlFiles = (dir: URL) => readdirSync(dir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
  .map((entry) => entry.name)
  .sort();
const ups = sqlFiles(scriptsDir);
const downs = sqlFiles(downDir);
const readDown = (name: string) => readFileSync(new URL(name, downDir), 'utf8').replace(/\r\n/gu, '\n');
const withoutComments = (sql: string) => sql.replace(/--[^\n]*/gu, '');

const IRREVERSIBLE = ['20261128100000_baseline_dz23_v1.sql', '20261128110000_rls_e_auditoria_completos.sql'];
const WEAKER_SECURITY = [
  '20261128250000_c4b_reforcos_rls.sql',
  '20261128270000_b7_limpeza_final.sql',
  '20261128290000_f0g_plataforma_e_catalogo.sql',
];
// Dívida DW-04: downs da F1–F3 que apagam tabela/coluna sem recusar quando há dado (o cabeçalho avisa
// "ATENÇÃO: apaga ..."). Só pode diminuir.
const DATA_GUARD_DEBT = [
  '20261201100000_company_branch.sql',
  '20261201140000_workspace_search.sql',
  '20261202000300_f2_tabelas_fiscais_referencia.sql',
  '20261202000900_f2_indices_de_reajuste.sql',
  '20261202001000_f2_consultas_de_credito.sql',
  '20261202001500_f2_gerador_de_cobrancas.sql',
  '20261202001700_f2_lgpd_titular.sql',
  '20261202001900_f2_link_de_orcamento.sql',
  '20261203000200_f3_cadastros_financeiros.sql',
  '20261203000300_f3_titulos_e_razao.sql',
  '20261203000400_f3_extratos.sql',
  '20261203000450_f3_saude_integracoes.sql',
  '20261203000600_f3_cobrancas.sql',
  '20261203000900_f3_comissao_pdv_razao.sql',
  '20261203001000_f3_migra_financeiro_legado.sql',
  '20261203001050_f3_recorrencias.sql',
  '20261203001100_f3_conciliacao.sql',
  '20261203001400_f3_lotes_e_alcadas.sql',
  // F3-FIX8 (D): o down da 20261203001500_f3_dda.sql passou a recusar com boleto guardado (DZ23_F3_DDA_DOWN_HAS_ROWS) e saiu.
];

function dropsData(sql: string): boolean {
  return /\b(DROP\s+TABLE|DROP\s+COLUMN|DELETE\s+FROM|TRUNCATE)\b/iu.test(withoutComments(sql));
}

function refusalCount(sql: string): number {
  return withoutComments(sql).match(/RAISE\s+EXCEPTION/giu)?.length ?? 0;
}

describe('toda migração tem down/ (F3-DOWNS, GOAL §5 item 12)', () => {
  it('cada scripts/*.sql tem scripts/down/<mesmo nome>', () => {
    const missing = ups.filter((name) => !downs.includes(name));
    expect(missing, `${missing.length} migração(ões) sem down/`).toEqual([]);
  });

  it('nenhum down/ órfão (sem a up de mesmo nome)', () => {
    expect(downs.filter((name) => !ups.includes(name))).toEqual([]);
  });

  it.each(downs)('%s segue o molde do down (trava curta, papel, search_path, sem transação própria)', (name) => {
    const sql = readDown(name);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '\d+s';$/mu);
    expect(sql).toMatch(/IF CURRENT_USER <> 'dz23_migrator'/u);
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^\\/mu);
    // SET CONSTRAINTS vale só para a transação; SET de sessão vazaria para quem rodar depois.
    expect(sql).not.toMatch(/^SET (?!LOCAL |CONSTRAINTS )/mu);
  });

  it('down que apaga estrutura com dado recusa quando há dado (fora a dívida DW-04, que só diminui)', () => {
    const unguarded = downs.filter((name) => dropsData(readDown(name)) && refusalCount(readDown(name)) < 2);
    expect(unguarded.filter((name) => !DATA_GUARD_DEBT.includes(name)), 'down novo sem recusa de dado').toEqual([]);
    expect(DATA_GUARD_DEBT.filter((name) => !unguarded.includes(name)), 'saiu da dívida: tire da lista').toEqual([]);
  });

  it('linha de base e C4: o down só recusa, sem mexer em nada', () => {
    for (const name of IRREVERSIBLE) {
      const sql = withoutComments(readDown(name));
      expect(sql, name).toContain("RAISE EXCEPTION 'DZ23_F0_DOWN_IRREVERSIBLE:");
      expect(sql, name).not.toMatch(/\b(DROP|ALTER|CREATE|GRANT|REVOKE|DELETE|UPDATE|INSERT|TRUNCATE)\b/u);
    }
  });

  it('down da F0 que reabre brecha de segurança exige a chave dz23.allow_weaker_security_down', () => {
    for (const name of WEAKER_SECURITY) {
      const sql = withoutComments(readDown(name));
      expect(sql, name).toContain("pg_catalog.current_setting('dz23.allow_weaker_security_down', true)");
      expect(sql, name).toContain("RAISE EXCEPTION 'DZ23_F0_DOWN_WEAKENS_SECURITY:");
      // A recusa vem antes de qualquer mudança.
      const guard = sql.indexOf('DZ23_F0_DOWN_WEAKENS_SECURITY');
      const firstChange = sql.search(/^\s*(DROP|ALTER|CREATE|GRANT|REVOKE)\b/mu);
      expect(guard, name).toBeGreaterThan(-1);
      expect(firstChange === -1 || guard < firstChange, name).toBe(true);
    }
  });
});
