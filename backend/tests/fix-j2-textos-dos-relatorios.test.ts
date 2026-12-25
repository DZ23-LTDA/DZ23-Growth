import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { REPORT_DATASETS } from '../api/src/reports/builder/datasets/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { normalizeCell } from '../api/src/reports/export/cells.js';
import { BLIND_COUNT_CELL_TEXT, HiddenCell, withHiddenCells } from '../api/src/reports/export/hidden-cells.js';
import { renderReportExport } from '../api/src/reports/export/export-files.js';
import { OPERATIONAL_BLOCKS } from '../api/src/reports/indicators/operational-summary.service.js';
import { averageCostText } from '../api/src/reports/library/inventory.report.js';
import { restrictedName } from '../api/src/reports/restricted-names.js';
import { reportTextLabel } from '../shared/src/report-channel.js';
import { originAreaOf, originAreasText } from '../shared/src/report-origin-labels.js';

/*
 * FIX-J2 (J2-D1, J2-D4, J2-D5 e J2-D7): o que a pessoa lê nos relatórios. Nenhum termo de dentro do sistema (código de fase ou de
 * tarefa, ADR, tabela, coluna, função, rota), nenhum código de lista sem nome, número no formato brasileiro e a célula escondida
 * pela contagem cega com o motivo escrito.
 */

const REPORTS = join(import.meta.dirname, '..', 'api', 'src', 'reports');

/** Termos internos. Sigla de norma (NBR 5891, CPC 16) e nome de documento (NF-e, XML) não são internos. */
const INTERNAL: ReadonlyArray<readonly [string, RegExp]> = [
  ['fase ou tarefa', /\bR?-?F\d{1,2}(?:-[A-Z]+\d*[A-Z]?|-\d+)?\b/u],
  ['decisão ou pendência', /\b(?:ADR|PEND|REQ|FIX|DEC)-/u],
  ['tabela, coluna ou código', /\b[a-z][a-z0-9]*_[a-z0-9_]+\b/u],
  ['nome de programa', /\b(?!iFood\b)[a-z]+[A-Z][A-Za-z]+\b|\b[A-Z][a-z]+(?:[A-Z][a-z]+)+(?:Service|Repository)\b/u],
  ['tabela.coluna', /\b[a-z_]{3,}\.[a-z_]{3,}\b/u],
  ['rota da API', /\/api\/|\b(?:GET|POST|PUT|PATCH|DELETE) \//u],
  ['código de origem', /\borigem pdv\b/u],
];
const internalTermOf = (text: string): string | null => {
  const found = INTERNAL.find(([, pattern]) => pattern.test(text));
  return found ? `${found[0]}: ${found[1].exec(text)![0]}` : null;
};

const filesOf = (folder: string): string[] => readdirSync(folder, { withFileTypes: true })
  .flatMap((entry) => (entry.isDirectory() ? filesOf(join(folder, entry.name)) : entry.name.endsWith('.ts') ? [join(folder, entry.name)] : []));

/** Propriedades cujo texto vai para a tela mesmo sem espaço (`source: 'fin_documents'`). */
const VISIBLE_PROPERTIES = new Set(['label', 'title', 'description', 'formula', 'source', 'limitations', 'summary']);

/**
 * Textos do programa que podem chegar à tela: literais com espaço ou em propriedade visível. Fora: SQL, importação, recusa de pedido
 * malformado (`error:`, que só quem chama a API vê) e erro de programação (`new Error`).
 */
function visibleTexts(file: string): Array<{ at: string; text: string }> {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: Array<{ at: string; text: string }> = [];
  const visit = (node: ts.Node, forced: boolean): void => {
    if (ts.isTaggedTemplateExpression(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isNewExpression(node) && /^(?:Type|Range)?Error$/u.test(node.expression.getText())) return;
    if (ts.isPropertyAssignment(node)) {
      const name = node.name.getText();
      if (name === 'error') return;
      visit(node.initializer, VISIBLE_PROPERTIES.has(name));
      return;
    }
    const text = ts.isStringLiteralLike(node) ? node.text
      : ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((span) => `…${span.literal.text}`).join('') : null;
    if (text !== null && (forced || /\s/u.test(text.trim()))) {
      found.push({ at: `${file.slice(REPORTS.length + 1)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, text });
    }
    ts.forEachChild(node, (child) => visit(child, forced && !ts.isObjectLiteralExpression(node)));
  };
  visit(source, false);
  return found;
}

describe('J2-D5: nenhum termo interno nos textos dos relatórios', () => {
  it('a varredura reconhece os termos que estavam na tela e deixa passar o português comum', () => {
    for (const text of ['relatório de vendas (F2)', 'relatório do caixa (F5-R1)', 'regra da F5-B7', 'custo médio (ADR-0007)', 'desde a FIX-PEND-78', '(R-F5-08)', 'Razão (fin_ledger_entries)',
      'inventory_item_stock.stock_value_cents', 'GET /api/finance/dre', 'ratioBp(a, b)', 'SalesReportService', 'vendas de origem pdv']) {
      expect(internalTermOf(text), text).not.toBeNull();
    }
    for (const text of ['Σ valor ÷ quantidade, NBR 5891 (meio-par)', 'créditos recuperáveis (CPC 16)', 'PDV (caixa)', 'NF-e e XML', 'pedidos do iFood', 'Valor (R$)']) {
      expect(internalTermOf(text), text).toBeNull();
    }
  });

  it('catálogo de métricas: nome, descrição, fórmula e limitações', () => {
    const bad = METRIC_CATALOG.flatMap((metric) => [metric.label, metric.formula, ...metric.limitations]
      .flatMap((text) => (internalTermOf(text) ? [`${metric.key} → ${internalTermOf(text)} em "${text}"`] : [])));
    expect(bad).toEqual([]);
  });

  it('origem: toda tabela usada por uma métrica tem o nome da área para "De onde vem"', () => {
    const tables = [...new Set(METRIC_CATALOG.flatMap((metric) => metric.origin.tables))];
    expect(tables.filter((table) => originAreaOf(table) === undefined)).toEqual([]);
    expect(tables.map((table) => internalTermOf(originAreaOf(table)!)).filter(Boolean)).toEqual([]);
    expect(originAreasText(['pos_sales', 'pos_sale_items', 'fin_documents', 'inventory_lots'])).toBe('Caixa (PDV), Contas a receber e a pagar e Estoque');
  });

  it('conjuntos do construtor: nomes, medidas, filtros e limitações', () => {
    const bad = REPORT_DATASETS.flatMap((dataset) => [dataset.label, ...dataset.limitations, ...[...dataset.dimensions, ...dataset.measures, ...dataset.filters].map((item) => item.label)]
      .flatMap((text) => (internalTermOf(text) ? [`${dataset.key} → ${internalTermOf(text)} em "${text}"`] : [])));
    expect(bad).toEqual([]);
  });

  it('todo texto do programa dos relatórios, do catálogo e do construtor, inclusive o que só aparece em certas condições', () => {
    const files = ['catalog', 'library', 'builder', 'indicators'].flatMap((folder) => filesOf(join(REPORTS, folder)));
    const texts = files.flatMap(visibleTexts);
    expect(texts.length).toBeGreaterThan(300);
    expect(texts.flatMap(({ at, text }) => (internalTermOf(text) ? [`${at} → ${internalTermOf(text)} em "${text}"`] : []))).toEqual([]);
  });
});

describe('J2-D7: todo valor de lista tem nome em português', () => {
  const lists = REPORT_DATASETS.flatMap((dataset) => dataset.filters.filter((filter) => filter.allowedValues !== undefined)
    .map((filter) => ({ dataset: dataset.key, key: filter.key, values: filter.allowedValues! })));

  it('há listas para conferir, em todos os conjuntos que as têm', () => {
    expect(lists.length).toBeGreaterThanOrEqual(8);
  });

  it.each(lists)('$dataset · $key: nenhum valor sai com o código', ({ key, values }) => {
    for (const value of values) {
      const label = reportTextLabel(key, value);
      expect(label, `${key}=${value} sem nome em backend/shared/src/report-value-labels.ts`).not.toBe(value);
      expect(label).toMatch(/^[A-ZÀ-Ú]/u);
      expect(label).not.toMatch(/_/u);
    }
  });

  it('os que estavam sem acento', () => {
    expect([reportTextLabel('origem', 'importacao'), reportTextLabel('origem', 'ordem_servico'), reportTextLabel('tipo', 'sale_output')]).toEqual(['Importação', 'Ordem de serviço', 'Venda']);
  });

  it('o arquivo exportado leva o mesmo nome; nome de cliente ou produto nunca é traduzido', () => {
    expect(normalizeCell({ key: 'situacaoReposicao', label: 'Reposição', kind: 'texto' }, 'coberto_por_pedidos', 1)).toEqual({ kind: 'texto', text: 'Coberto por pedidos' });
    expect([reportTextLabel('produto', 'manual'), reportTextLabel('cliente', 'compra'), reportTextLabel('origem', 'toString')]).toEqual(['manual', 'compra', 'toString']);
  });
});

/*
 * J2-D11: os VALORES que uma linha pode trazer, não só os rótulos das colunas. Toda coluna de texto da biblioteca está classificada aqui:
 * texto livre (nome de pessoa, produto, número já escrito) ou lista fechada, com os valores lidos do código que os define. Coluna nova sem
 * classificação, ou valor novo sem nome em português, reprova.
 */
const API = join(import.meta.dirname, '..', 'api', 'src');
const parse = (file: string) => ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
const literalsOfType = (node: ts.Node): string[] => (ts.isUnionTypeNode(node) ? node.types.flatMap(literalsOfType)
  : ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal) ? [node.literal.text] : []);

/** Os valores de `type Nome = 'a' | 'b'` ou de `const NOME = ['a', 'b']`, lidos do arquivo. */
function closedValues(file: string, name: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === name) found.push(...literalsOfType(node.type));
    if (ts.isVariableDeclaration(node) && node.name.getText() === name && node.initializer) {
      const inner = (item: ts.Node): void => { if (ts.isStringLiteral(item)) found.push(item.text); ts.forEachChild(item, inner); };
      inner(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  if (found.length === 0) throw new Error(`${name} não achado em ${file}`);
  return found;
}
/** As chaves e os textos de uma tabela de nomes do arquivo (`const NOME = { codigo: 'Nome' }`). */
function nameTable(file: string, name: string): Record<string, string> {
  const table: Record<string, string> = {};
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === name && node.initializer) {
      const inner = (item: ts.Node): void => {
        if (ts.isPropertyAssignment(item) && ts.isStringLiteral(item.initializer)) table[item.name.getText()] = item.initializer.text;
        ts.forEachChild(item, inner);
      };
      inner(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return table;
}

const LIBRARY = join(REPORTS, 'library');
const libraryFiles = readdirSync(LIBRARY).filter((name) => name.endsWith('.report.ts'));
const FREE = 'texto livre';
type Closed = { valores: () => string[]; nomes?: () => Record<string, string> };
const lists = join(LIBRARY, 'operational-lists.report.ts');
const inbox = join(API, 'inbox', 'inbox.types.ts');
const yesNo: Closed = { valores: () => ['Sim', 'Não'], nomes: () => ({ Sim: 'Sim', 'Não': 'Não' }) };
/** `nomes`: a linha já sai com o nome (tabela do próprio relatório); sem ele, a linha traz o código e o nome vem de `reportTextLabel`. */
const TEXT_COLUMNS: Readonly<Record<string, Readonly<Record<string, typeof FREE | Closed>>>> = {
  'cash-flow.report.ts': { period: FREE },
  'cmv.report.ts': { rotulo: { valores: () => closedValues(join(LIBRARY, 'cmv.reader.ts'), 'CMV_ORIGINS'), nomes: () => nameTable(join(LIBRARY, 'cmv.report.ts'), 'ORIGIN_LABELS') } },
  'contracts.report.ts': { rotulo: { valores: () => closedValues(join(LIBRARY, 'contracts.reader.ts'), 'BILLING_FREQUENCIES'), nomes: () => nameTable(join(LIBRARY, 'contracts.report.ts'), 'FREQUENCY_LABEL') } },
  'dre.report.ts': { rotulo: FREE },
  'inventory.report.ts': {
    deposito: FREE, lote: FREE, produto: FREE, custoMedioExibido: FREE, giroQuantidade: FREE,
    // A, B e C já são o nome da classe.
    curvaAbc: { valores: () => closedValues(join(API, 'inventory', 'analytics', 'abc.ts'), 'AbcClass'), nomes: () => ({ A: 'A', B: 'B', C: 'C' }) },
    situacaoReposicao: { valores: () => closedValues(join(API, 'inventory', 'analytics', 'replenishment.ts'), 'ReplenishmentStatus') },
  },
  'kpis.report.ts': { rotulo: FREE, situacao: { valores: () => closedValues(join(LIBRARY, 'kpis.report.ts'), 'KpiSituation') } },
  'operational-lists.report.ts': {
    cliente: FREE, descricao: FREE, titulo: FREE, contato: FREE, etapa: FREE, funil: FREE, responsavel: FREE, sku: FREE, nome: FREE, unidade: FREE, vendedor: FREE, venda: FREE,
    situacao: {
      valores: () => [...closedValues(join(import.meta.dirname, '..', 'shared', 'src', 'finance.ts'), 'INSTALLMENT_STATUSES'), ...closedValues(inbox, 'InboxStatus'), 'aberta', 'ganha', 'perdida'],
      nomes: () => ({ ...nameTable(lists, 'TITLE_STATUS'), ...nameTable(lists, 'OPPORTUNITY_STATUS'), ...nameTable(lists, 'CONVERSATION_STATUS') }),
    },
    tipo: { valores: () => closedValues(join(API, 'catalog', 'catalog.types.ts'), 'CatalogItemType'), nomes: () => nameTable(lists, 'ITEM_TYPE') },
    prioridade: { valores: () => closedValues(inbox, 'InboxPriority'), nomes: () => nameTable(lists, 'CONVERSATION_PRIORITY') },
    canal: { valores: () => ['Chat', 'WhatsApp'], nomes: () => ({ Chat: 'Chat', WhatsApp: 'WhatsApp' }) },
    atrasada: yesNo, ativo: yesNo, slaEstourado: yesNo,
  },
  'operational-summary.report.ts': { area: FREE, indicador: FREE, valor: FREE },
  'purchases.report.ts': { rotulo: FREE },
  'sales.report.ts': { rotulo: FREE, canal: { valores: () => closedValues(join(LIBRARY, 'sales.report.ts'), 'SalesRowChannel') } },
  'stock-movements.report.ts': {
    produto: FREE, deposito: FREE, motivo: FREE,
    tipo: { valores: () => closedValues(join(LIBRARY, 'stock-movements.reader.ts'), 'MovementGroup'), nomes: () => nameTable(join(LIBRARY, 'stock-movements.report.ts'), 'GROUP_LABEL') },
  },
};

/** Colunas de texto declaradas no arquivo e o tipo delas na interface da linha (`…Row`). */
function textColumns(file: string): { columns: string[]; closedTypes: string[] } {
  const columns = new Set<string>();
  const types = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const of = (name: string) => node.properties.find((item): item is ts.PropertyAssignment => ts.isPropertyAssignment(item) && item.name.getText() === name)?.initializer;
      const key = of('key');
      if (key && ts.isStringLiteral(key) && of('label') && /'texto'/u.test(of('kind')?.getText() ?? '')) columns.add(key.text);
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'column' && ts.isStringLiteral(node.arguments[0]!)
      && (node.arguments[2] === undefined || node.arguments[2].getText() === "'texto'")) columns.add(node.arguments[0].text);
    if (ts.isInterfaceDeclaration(node) && node.name.text.endsWith('Row')) {
      for (const member of node.members) if (ts.isPropertySignature(member) && member.type) types.set(member.name.getText(), member.type.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return { columns: [...columns].sort(), closedTypes: [...columns].filter((key) => types.has(key) && !/^(?:string|string \| null)$/u.test(types.get(key)!)) };
}

describe('J2-D11: todo valor fechado de uma linha de relatório tem nome em português', () => {
  it('toda coluna de texto da biblioteca está classificada, e a de tipo fechado nunca como texto livre', () => {
    for (const file of libraryFiles) {
      const { columns, closedTypes } = textColumns(join(LIBRARY, file));
      const known = TEXT_COLUMNS[file] ?? {};
      expect(columns, `${file}: classifique a coluna em TEXT_COLUMNS`).toEqual(Object.keys(known).sort());
      expect(closedTypes.filter((key) => known[key] === FREE), `${file}: coluna de lista fechada`).toEqual([]);
    }
    expect(Object.keys(TEXT_COLUMNS).sort()).toEqual([...libraryFiles].sort());
  });

  const closed = Object.entries(TEXT_COLUMNS).flatMap(([file, columns]) => Object.entries(columns).flatMap(([key, kind]) => (kind === FREE ? [] : [{ file, key, kind: kind as Closed }])));
  it.each(closed)('$file · $key: nenhum código chega à tela nem ao arquivo', ({ key, kind }) => {
    const names = kind.nomes?.();
    for (const value of kind.valores()) {
      const shown = reportTextLabel(key, names ? names[value] ?? value : value);
      expect(shown, `${key}=${value} sem nome em português`).toMatch(/^[A-ZÀ-Ú]/u);
      expect(shown).not.toMatch(/_/u);
      expect(normalizeCell({ key, label: key, kind: 'texto' }, names ? names[value] : value, 1)).toEqual({ kind: 'texto', text: shown });
    }
  });

  it('construtor: coluna de texto é livre ou tem a lista fechada do filtro de mesmo nome (já conferida acima)', () => {
    const free = new Set(['fornecedor', 'produto', 'deposito', 'cliente', 'vendedor', 'pessoa']);
    const loose = REPORT_DATASETS.flatMap((dataset) => dataset.dimensions.filter((item) => item.kind === 'texto' && !free.has(item.key)
      && !dataset.filters.some((filter) => filter.key === item.key && filter.allowedValues !== undefined)).map((item) => `${dataset.key} · ${item.key}`));
    expect(loose).toEqual([]);
  });

  const document = {
    title: 'Indicadores', reportKey: 'indicadores', period: { from: '2026-12-01', to: '2026-12-21' }, timeZone: 'America/Sao_Paulo',
    generatedAt: '2026-12-21T15:00:00.000Z', dataAsOf: '2026-12-21T15:00:00.000Z', partial: true, restricted: ['pmr_dias', 'inventory_cost', 'canal_pdv'],
    columns: [{ key: 'situacao', label: 'Situação', kind: 'texto' as const }], rows: closedValues(join(LIBRARY, 'kpis.report.ts'), 'KpiSituation').map((situacao) => ({ situacao })),
    totals: {}, reconciliation: [], limitations: [],
  };
  it('CSV: a situação e o "sem acesso" saem com nome', async () => {
    const text = Buffer.from((await renderReportExport('csv', document)).body).toString('utf8');
    for (const name of ['Calculado', 'Sem base no período', 'Sem acesso', 'Parcial pelo seu acesso', 'Indisponível', 'custo do estoque', 'caixa (PDV)']) expect(text).toContain(name);
    expect(text).not.toMatch(/sem_base|sem_acesso|parcial_pelo|indisponivel|inventory_cost|canal_pdv|pmr_dias/u);
  });

  it('XLSX e PDF: nenhum código no conteúdo', async () => {
    const { inflateRawSync, inflateSync } = await import('node:zlib');
    const xlsx = Buffer.from((await renderReportExport('xlsx', document)).body);
    let sheets = '';
    for (let at = xlsx.indexOf('PK\u0003\u0004'); at >= 0; at = xlsx.indexOf('PK\u0003\u0004', at + 4)) {
      const start = at + 30 + xlsx.readUInt16LE(at + 26) + xlsx.readUInt16LE(at + 28);
      const size = xlsx.readUInt32LE(at + 18);
      const raw = xlsx.subarray(start, start + size);
      sheets += (xlsx.readUInt16LE(at + 8) === 8 ? inflateRawSync(raw) : raw).toString('utf8');
    }
    const pdf = Buffer.from((await renderReportExport('pdf', document)).body);
    let pages = '';
    for (let at = pdf.indexOf('stream\n'); at >= 0; at = pdf.indexOf('stream\n', pdf.indexOf('endstream', at) + 9)) {
      try { pages += inflateSync(pdf.subarray(at + 7, pdf.indexOf('endstream', at))).toString('latin1'); } catch { /* não é texto comprimido */ }
    }
    const written = [...pages.matchAll(/<([0-9a-f]+)> Tj/gu)].map((match) => Buffer.from(match[1]!, 'hex').toString('latin1')).join(' ');
    for (const text of [sheets, written]) {
      expect(text).toContain('Sem base no período');
      expect(text).toContain('custo do estoque');
      expect(text).not.toMatch(/sem_base|sem_acesso|parcial_pelo|indisponivel|inventory_cost|canal_pdv|pmr_dias/u);
    }
  });

  it('"sem acesso a …": toda fonte, bloco do resumo e canal tem nome; chave desconhecida nunca sai crua', () => {
    const keys = [...closedValues(join(LIBRARY, 'kpis.report.ts'), 'SOURCE_RESOURCES'), 'inventory_cost', 'canal_pdv', ...OPERATIONAL_BLOCKS, ...METRIC_CATALOG.map((metric) => metric.key)];
    expect(keys.filter((key) => internalTermOf(restrictedName(key)) !== null || restrictedName(key) === 'outros dados')).toEqual([]);
    expect([restrictedName('sales'), restrictedName('crm'), restrictedName('chave_nova')]).toEqual(['vendas', 'funil de vendas', 'outros dados']);
  });
});

describe('J2-D4: número em texto no formato brasileiro', () => {
  it('custo médio: vírgula, milhar com ponto, pelo menos 2 casas e até 4 quando elas valem', () => {
    expect([averageCostText(18_700, 17_000), averageCostText(1, 3_000), averageCostText(10_000, 3_000), averageCostText(123_456_780, 1_000), averageCostText(1_055, 1_000), averageCostText(12_345, 10_000)])
      .toEqual(['11,00', '0,0033', '33,3333', '1.234.567,80', '10,55', '12,345']);
  });
});

describe('J2-D1: célula escondida pela contagem cega no arquivo exportado', () => {
  const hidden = new HiddenCell(BLIND_COUNT_CELL_TEXT);
  const row = { produto: 'Farinha SINTETICO', quantidadeMilli: null, valorCents: null, custoMedioExibido: null, giroQuantidade: null, situacaoReposicao: null, lote: null, contagemCega: true };

  it('posição de estoque: quantidade, valor, custo, giro e reposição dizem o motivo; o lote vazio continua vazio', () => {
    expect(withHiddenCells(row)).toEqual({ ...row, quantidadeMilli: hidden, valorCents: hidden, custoMedioExibido: hidden, giroQuantidade: hidden, situacaoReposicao: hidden });
  });

  it('quem não vê custo: o valor não culpa a contagem (ele continua restrito depois dela)', () => {
    expect(withHiddenCells({ ...row, custoRestrito: true })).toMatchObject({ quantidadeMilli: hidden, valorCents: null, custoMedioExibido: null });
  });
});