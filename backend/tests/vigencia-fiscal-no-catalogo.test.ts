import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { SIMPLES_OPTION_SEMESTERS } from '../shared/src/simples-option.js';
import { REFORM_CHARGE_SINCE } from '../api/src/fiscal/tax-rules/index.js';
import { createLooseDates } from './helpers/datas-soltas.js';
import { catalogEntries } from './helpers/fiscal-cenarios.js';

/*
 * A data em que um imposto começa, acaba ou muda mora em `backend/data/regras-fiscais`; a da opção do Simples, em `simples-option.ts`. Aqui
 * o código é varrido atrás dessas mesmas datas escritas à mão: cada uma que existe está na lista, com o motivo de não ser vigência e, se aparece
 * mais de uma vez no arquivo, quantas (`x3`).
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FOLDERS = ['backend/api/src', 'backend/shared/src', 'backend/scripts', 'packages', 'scripts', 'src'];
/** Onde uma vigência pode morar fora do catálogo. */
const HOMES = ['backend/shared/src/simples-option.ts'];
const NOT_A_RULE_DATE: Record<string, string> = {
  'backend/api/src/database/migration/scripts/20261210000500_f4_perfil_fiscal.sql 2026-01-01': 'migração aplicada: começo do primeiro perfil fiscal',
  'backend/api/src/database/migration/scripts/20261210001240_f4_fix_guardas_banco.sql 2026-01-01': 'migração aplicada: o mesmo começo do primeiro perfil',
  'backend/api/src/database/migration/scripts/20261222000870_f6_custo_compra_2027.sql 2027-01-01 x2': 'migração aplicada: a menor data que a tabela de impostos da compra aceita; quem decide se grava é o programa',
  'backend/api/src/database/migration/scripts/20261222000870_f6_custo_compra_2027.sql 2027 x5': 'texto de uma recusa dessa mesma migração',
  'backend/api/src/database/migration/scripts/down/20261222000870_f6_custo_compra_2027.sql 2027': 'texto da recusa ao desfazer essa migração',
  'backend/api/src/database/migration/scripts/20261228000380_cbs_ibs_cobrados_desde_marco.sql 2027-03-01 x2': 'migração aplicada: a trava do banco, que vale também para a versão anterior do programa',
  'backend/api/src/database/migration/scripts/down/20261228000380_cbs_ibs_cobrados_desde_marco.sql 2027-03-01': 'até quando desfazer essa trava pede ordem explícita',
  'backend/api/src/database/migration/scripts/20270101000050_f5_credito_no_recebimento_manual.sql 2027-01-01': 'repete a menor data que a tabela de impostos da compra aceita; quem decide se grava é o programa',
  'backend/api/src/database/migration/scripts/down/20270101000050_f5_credito_no_recebimento_manual.sql 2027-01-01': 'a mesma data, ao desfazer essa migração',
  'backend/api/src/fiscal-reference/fiscal-reference.service.ts 2026-12-31': 'exemplo de formato de data na mensagem de erro',
  'backend/api/src/fiscal/profile/fiscal-profile.service.ts 2026-01-01': 'começo do primeiro perfil fiscal criado para quem já era cliente',
  'backend/api/src/database/migration/scripts/20261229000610_seg_guarda_registro_excluido.sql 2027-03-01': 'migração aplicada: conta do prazo de guarda de registro excluído (90 dias depois de 01/12/2026), sem imposto',
  'backend/api/src/fiscal/providers/translation/nfe-view.ts 2027-01-01': 'desde quando a nota do Simples leva o código da atividade (NT 2026.005), não a cobrança',
  'backend/api/src/fiscal/profile/operation-rule.service.ts 2026-01-01': 'começo das regras de operação criadas de fábrica',
  'backend/api/src/reports/export/in-memory-export.repository.ts 2026-12-31': 'período de exemplo do repositório em memória',
  'backend/api/src/reports/library/overdue-rule.ts 2027-01-01': 'mudança de critério do relatório de atraso, sem imposto',
  'backend/api/src/reports/library/sales-taxes.reader.ts 2027-01-01': 'desde quando a margem e a DRE mostram a receita sem o imposto da nota; o valor do imposto vem da nota',
  'backend/api/src/reports/reconciliation/raw-sale-taxes.ts 2027-01-01': 'a mesma data, na conferência diária independente desses relatórios',
  'backend/scripts/provas/open-notas-local.mjs 2026-12-31 x3': 'relógio da prova contra o emissor',
  'backend/scripts/provas/open-notas-local.mjs 2027 x4': 'relógio da prova contra o emissor',
  'backend/scripts/provas/open-notas-local.mjs 2027-01-01 x6': 'relógio da prova contra o emissor',
  'backend/scripts/relatorios/gerar-volume-sintetico.ts 2027-01-01 x2': 'dado sintético do teste de volume',
  'backend/scripts/relatorios/gerar-volume-sintetico.ts 2027-03-31 x2': 'fim do período sintético do teste de volume',
  'backend/scripts/simuladores/bcb-sgs-simulador.ts 2027': 'último ano dos índices de preço simulados',
  'backend/scripts/simuladores/open-finance-simulador.ts 2027-01-01': 'extrato bancário simulado',
  'backend/scripts/simuladores/open-notas/modelos/nfe.ts 2027 x2': 'alíquota do ano e regra do emissor simulado (UB56), não a cobrança',
  'backend/scripts/simuladores/open-notas/modelos/nfe.ts 2027-01-01': 'data da regra da NF-e que o emissor publica (Q01-20 e S01-20), não a da cobrança',
  'backend/scripts/simuladores/open-notas/v1-nfse-nacional.ts 2026-01-01': 'começo do leiaute da NFS-e nacional no emissor simulado',
  'backend/scripts/simuladores/open-notas/v1-nfse-nacional.ts 2027-12-31': 'validade do certificado simulado',
  'backend/scripts/tabelas-fiscais/converter-cclasstrib.ts 2026-01-01': 'texto da origem da tabela oficial',
  'backend/scripts/tabelas-fiscais/converter-cclasstrib.ts 2026-09-01 x3': 'nome da aba da planilha oficial',
  'backend/scripts/tabelas-fiscais/converter-cst.ts 2026-09-01': 'nome da aba da planilha oficial',
  'backend/shared/src/report-metric-texts.ts 2027-01-01 x2': 'texto da mudança do relatório de atraso',
  'src/features/finance-settings/DunningPolicyEditor.tsx 2027-01-01': 'mudança da régua de cobrança para dia útil, sem imposto',
  'src/features/fiscal/reforma/ReformHelp.tsx 2027-02-28': 'texto de ajuda: o último dia antes da cobrança, conferido com o catálogo em ReformHelp.test.tsx',
  'src/features/fiscal/reforma/ReformHelp.tsx 2027-03-01': 'texto de ajuda: o primeiro dia da cobrança, conferido com o catálogo em ReformHelp.test.tsx',
  'src/features/reconciliation/StatementUpload.tsx 2026-12-31 x2': 'exemplo de formato de data',
  'src/pages/SettingsPage.tsx 2026-12-31 x2': 'exemplo de formato de data',
  'backend/scripts/tabelas-fiscais/converter-cclasstrib.ts 2026-10-30': 'data da versão da tabela oficial; coincide com o fim do prazo da opção do Simples',
  'backend/scripts/tabelas-fiscais/converter-cst.ts 2026-10-30': 'a mesma versão da tabela oficial',
};

const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
  const path = join(folder, entry.name);
  if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'dist' ? [] : files(path);
  return /\.(?:[cm]?[jt]sx?|sql)$/u.test(entry.name) && !/\.(?:test|spec)\.|test-utils|test-support|fixtures|fake-server/u.test(entry.name) ? [path] : [];
});
const looseDates = createLooseDates({ chargeSince: REFORM_CHARGE_SINCE,
  // O início que a lei previa continua proibido, mesmo que nenhuma regra comece mais nele.
  days: new Set(['2027-01-01', ...SIMPLES_OPTION_SEMESTERS.flatMap((row) => [row.start, row.from, row.until]),
    ...catalogEntries().flatMap((rule) => [rule.validFrom, rule.validTo]).filter((day): day is string => typeof day === 'string')]) });

it('data de vigência de imposto só existe no catálogo de regras', () => {
  const found = FOLDERS.flatMap((folder) => files(join(ROOT, folder))).map((path) => ({ path, name: relative(ROOT, path).split(sep).join('/') })).filter(({ name }) => !HOMES.includes(name))
    .flatMap(({ path, name }) => {
      const times = new Map<string, number>();
      for (const day of looseDates(path, readFileSync(path, 'utf8'))) times.set(day, (times.get(day) ?? 0) + 1);
      return [...times].map(([day, count]) => `${name} ${day}${count === 1 ? '' : ` x${count}`}`);
    });
  expect(found.sort()).toEqual(Object.keys(NOT_A_RULE_DATE).sort());
}, 180_000);

it.each([
  ["const DESDE = '2027-01-01';", '2027-01-01'],
  ['throw invalid("só de 01/03/2027 em diante")', '2027-03-01'],
  ["const cobra = dia > '2027-02-28';", '2027-02-28'],
  ["const cobra = dia >= '2027-03-01T00:00:00-03:00';", '2027-03-01'],
  ['const cobra = Number(dia.slice(0, 4)) >= 2027;', '2027'],
  ["const cobra = dia.slice(0, 4) === '2027';", '2027'],
  ["const cobra = dia >= '2027-03';", '2027-03'],
  ['const DESDE = new Date(2027, 2, 1);', '2027'],
  ['const DESDE = `${ano}-03-01`;', 'dia sem ano'],
  ["const DESDE = ano + '-03-01';", 'dia sem ano'],
  ["const DESDE = '20270301';", '2027-03-01'],
  ['const DESDE = 20270301;', '2027-03-01'],
  ["const aviso = 'cobrado desde 01/03/27';", '2027-03-01'],
  ["const aviso = 'cobrado desde 1º de março de 2027';", '2027-03-01'],
  ["const aviso = 'cobrados a partir de 2027';", '2027'],
  ["const aviso = 'De 2027 em diante, a nota soma';", '2027'],
  ['const cobra = dia.getFullYear() > 2026;', '2026'],
  ['const cobra = 2026 < ano;', '2026'],
  ["const cobra = ano > '2026';", '2026'],
  ["const DESDE = '202703';", '2027-03'],
  ['const DESDE = 202703;', '2027-03'],
  ["const cobra = competencia > '2027-02';", '2027-02'],
  ["const aviso = 'cobrado desde março de 2027';", '2027-03'],
  ["const aviso = 'Março/2027 em diante';", '2027-03'],
  ["const aviso = 'competência 03/2027';", '2027-03'],
  ["const DESDE = '2027/03/01';", '2027-03-01'],
  ["const aviso = 'vale desde 01.03.2027.';", '2027-03-01'],
  ["const x = 'a // b'; const DESDE = '2027-03-01';", '2027-03-01'],
  ["const a = '/*'; const DESDE = '2027-03-01'; const b = '*/';", '2027-03-01'],
])('o vigia pega %s', (text, day) => {
  expect(looseDates('a.ts', text)).toEqual([day]);
});

it('o vigia conta cada vez que a data aparece no arquivo', () => {
  expect(looseDates('a.ts', "const a = '2027-03-01'; const b = '2027-03-01';")).toEqual(['2027-03-01', '2027-03-01']);
});

it('o vigia lê tela, script e migração', () => {
  expect(looseDates('a.tsx', 'const A = () => <p>Desde 01/03/2027 o imposto soma</p>;')).toEqual(['2027-03-01']);
  expect(looseDates('a.mjs', "export const DESDE = '2027-03-01';")).toEqual(['2027-03-01']);
  expect(looseDates('a.sql', "SELECT 1 WHERE dia >= DATE '2027-03-01' -- '2027-01-01'\n AND ano >= 2027 AND ano > 2026;")).toEqual(['2027-03-01', '2027', '2026']);
});

it.each([["/** Desde '2027-01-01'. */\nconst x = 1; // 01/03/2027"], ["const captura = '2026-12-10';"], ['const limite = 2026;'], ["const mes = '2026-12';"], ['const d = `${ano}-01-01`;'], ["const s = '12027030199';"], ["const s = '1202703';"], ['const antes = ano === 2026;'], ["const v = '1.1.3.2027';"]])('o vigia deixa passar %j', (text) => {
  expect(looseDates('a.ts', text)).toEqual([]);
});

it('a opção do Simples é por semestre, em ordem, e o primeiro começa até o início da cobrança', () => {
  const starts = SIMPLES_OPTION_SEMESTERS.map((row) => row.start);
  expect(starts.every((day) => /^\d{4}-(?:01|07)-01$/u.test(day))).toBe(true);
  expect([...starts].sort()).toEqual(starts);
  expect(starts[0]! <= REFORM_CHARGE_SINCE).toBe(true);
  for (const row of SIMPLES_OPTION_SEMESTERS) expect(row.from < row.until && row.until < row.start).toBe(true);
  // Resolução CGSN 194/2026, art. 1º (nova redação do art. 2º da CGSN 186); a CGSN 200/2026, art. 1º, § 2º, III, repete o período.
  expect(SIMPLES_OPTION_SEMESTERS[0]).toEqual({ start: '2027-01-01', from: '2026-09-01', until: '2026-10-30' });
});
