import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { auditAreasFor } from '../api/src/audit-trail/audit-visibility.js';
import { containsCardNumber } from '../api/src/pos/tef/card-terminal.port.js';
import { buildTestApp } from './helpers/app.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * Junção da onda 4 da F5 (B5 inventário, B6 ficha técnica e produção, C3 entrada por XML, D3 venda do PDV v2), sem banco:
 *   - os quatro fragmentos de acesso novos no fim de ROUTE_ACCESS_FRAGMENTS, na ordem B5, B6, C3, D3, e o app de teste (app.ts
 *     real) registra as rotas deles; os parâmetros novos de buildApp entram no FIM, na mesma ordem;
 *   - a trilha dos recursos novos cai na área certa;
 *   - escritores do razão: a importação F2-I2 (C3) e os módulos novos não escrevem no razão por conta própria;
 *   - migrações: as quatro na linha de base e as integrações novas no job postgres-integration do ci.yml; os downs das quatro
 *     com a guarda do FIX-F5-O2 (tudo dentro do mesmo DO); a ordem dos downs posteriores nos ciclos das ondas anteriores;
 *   - detector de cartão: a mesma troca de hífens e espaços Unicode no serviço e no banco; corpus com as bordas e o limite aceito;
 *   - ADR-0007 e ADR-0008 com o Histórico da onda 4.
 * A corrida mista e as interações estão em f5-juncao-o4.integration.test.ts (Postgres real).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const src = (path: string) => read(new URL(`../api/src/${path}`, import.meta.url));
const test = (path: string) => read(new URL(`./${path}`, import.meta.url));
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

const WAVE4 = [
  { task: 'B5', migration: '20261213000600_f5_inventario.sql', fragment: 'f5-inventario', routes: 8, integration: 'f5-inventario', guard: 'DZ23_F5_INVENTARIO_DOWN_NOT_IN_TRANSACTION' },
  { task: 'B6', migration: '20261213000650_f5_ficha_tecnica_producao.sql', fragment: 'f5-producao', routes: 11, integration: 'f5-ficha-tecnica-producao', guard: 'DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_NOT_IN_TRANSACTION' },
  { task: 'C3', migration: '20261213000700_f5_entrada_por_xml.sql', fragment: 'f5-entrada-xml', routes: 3, integration: 'f5-entrada-por-xml', guard: 'DZ23_F5_ENTRADA_XML_DOWN_NOT_IN_TRANSACTION' },
  { task: 'D3', migration: '20261213000750_f5_pdv_fingerprint.sql', fragment: 'f5-pdv-venda', routes: 9 /* 6 da D3 + 3 do comprovante (FIX-F6-FINAL) */, integration: 'f5-pdv-venda', guard: 'DZ23_F5_PDV_FINGERPRINT_DOWN_NOT_IN_TRANSACTION' },
] as const;

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

describe('junção F5 onda 4: inventário de acesso e rotas no app real', () => {
  it('os quatro fragmentos da onda 4 vêm logo antes dos quatro da onda 5 e dos três da onda 6, na ordem B5, B6, C3, D3, com 8, 11, 3 e 9 rotas', () => {
    // Junção O9: as posições contam a partir do fim da onda 6 (f5-os-faturamento); os fragmentos das ondas seguintes vêm depois.
    const allNames = ROUTE_ACCESS_FRAGMENTS.map((fragment) => fragment.name);
    const names = allNames.slice(0, allNames.indexOf('f5-os-faturamento') + 1);
    // Junção O5: os 4 fragmentos da onda 5 entraram no fim (conferidos no f5-juncao-o5); os da onda 4 andaram 4 posições.
    expect(names.slice(-11, -7)).toEqual(WAVE4.map((item) => item.fragment));
    expect(names.slice(-14, -11)).toEqual(['f5-recebimentos', 'f5-lotes', 'f5-reservas-transferencias']);
    const routes = (name: string) => Object.keys(ROUTE_ACCESS_FRAGMENTS.find((fragment) => fragment.name === name)!.routes).length;
    expect(WAVE4.map((item) => routes(item.fragment))).toEqual(WAVE4.map((item) => item.routes));
    // Toda decisão das rotas novas é pelo perfil ANTES do corpo; a C3 decide "por registro" (nota alheia → 404 igual ao
    // inexistente), as outras três negam pelo perfil; nenhuma filtra em silêncio.
    const probes = Object.fromEntries(WAVE4.map((item) => [item.fragment, [...new Set(Object.values(ROUTE_ACCESS_FRAGMENTS.find((entry) => entry.name === item.fragment)!.routes)
      .map((decision) => (decision.kind === 'profile' ? decision.probe : decision.kind)))]]));
    expect(probes).toEqual({ 'f5-inventario': ['deny'], 'f5-producao': ['deny'], 'f5-entrada-xml': ['record'], 'f5-pdv-venda': ['deny'] });
  });

  it('o app de teste (app.ts real) registra as rotas do inventário, da produção, da entrada por XML e da venda do PDV v2', async () => {
    const context = await buildTestApp();
    closers.push(() => context.close());
    for (const [method, url] of [
      ['GET', '/api/inventory/v2/counts'], ['POST', '/api/inventory/v2/counts'], ['POST', '/api/inventory/v2/counts/:id/items'], ['POST', '/api/inventory/v2/counts/:id/close'],
      ['GET', '/api/inventory/v2/counts/:id/review'], ['POST', '/api/inventory/v2/counts/:id/approve'], ['POST', '/api/inventory/v2/counts/:id/cancel'],
      ['GET', '/api/inventory/v2/boms'], ['POST', '/api/inventory/v2/boms'], ['GET', '/api/inventory/v2/production-orders/:id/preview'],
      ['POST', '/api/inventory/v2/production-orders/:id/complete'], ['GET', '/api/inventory/v2/production-orders/:id/reverse-preview'], ['POST', '/api/inventory/v2/production-orders/:id/reverse'],
      ['POST', '/api/purchases/xml-entries/preview'], ['POST', '/api/purchases/xml-entries'], ['GET', '/api/purchases/xml-entries/:receivedDocumentId'],
      ['POST', '/api/pos/v2/sales/preview'], ['POST', '/api/pos/v2/sales'], ['GET', '/api/pos/v2/sales'], ['GET', '/api/pos/v2/sales/:id'],
      ['GET', '/api/pos/v2/sales/:id/cancel-preview'], ['POST', '/api/pos/v2/sales/:id/cancel'],
    ] as const) {
      expect(context.app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    }
  });

  it('app.ts: os quatro parâmetros novos de buildApp (B5, B6, C3, D3) logo depois do inventoryTransfers e antes dos da onda 5 e da onda 6, e os registros depois das rotas de que dependem', () => {
    const app = src('app.ts');
    const signature = app.slice(app.indexOf('export async function buildApp('), app.indexOf('): Promise<FastifyInstance> {'));
    // Junção O9: as posições contam a partir do fim da onda 6 (serviceOrdersBilling); os parâmetros das ondas seguintes vêm depois.
    const allParams = [...signature.matchAll(/^ {2}(\w+): \w+PluginDependencies = \{\},$/gmu)].map((match) => match[1]);
    const params = allParams.slice(0, allParams.indexOf('serviceOrdersBilling') + 1);
    // Junção O5: os 4 parâmetros da onda 5 entraram no fim (conferidos no f5-juncao-o5).
    expect(params.slice(-12, -7)).toEqual(['inventoryTransfers', 'inventoryCounts', 'inventoryProduction', 'purchaseXmlEntry', 'posV2Sales']);
    // Marcador ausente (-1) não pode passar numa comparação de ordem: cada texto precisa existir no app.ts (mesma regra do H-12).
    const at = (text: string) => {
      const index = app.indexOf(text);
      expect(index, text).toBeGreaterThan(-1);
      return index;
    };
    expect(at('await registerInventoryCountRoutes(app, inventoryCounts);')).toBeGreaterThan(at('await registerInventoryTransferRoutes(app, inventoryTransfers);'));
    expect(at('await registerInventoryProductionRoutes(app, inventoryProduction);')).toBeGreaterThan(at('await registerInventoryCountRoutes(app, inventoryCounts);'));
    expect(at('await registerPurchaseXmlEntryRoutes(app, purchaseXmlEntry')).toBeGreaterThan(at('await registerPurchaseReceiptsRoutes(app, purchaseReceipts'));
    expect(at('await registerPosV2SalesRoutes(app, posV2Sales);')).toBeGreaterThan(at('await registerPosTefRoutes(app, posTef);'));
  });
});

describe('junção F5 onda 4: área da trilha dos recursos novos', () => {
  it('inventário, ficha e ordem de produção → estoque; entrada por XML e vínculo do fornecedor → compras; venda do PDV → caixa', () => {
    for (const resource of ['inventory_counts', 'inventory_bills_of_materials', 'production_orders']) expect(auditAreasFor(resource), resource).toEqual(['inventory']);
    for (const resource of ['purchase_xml_entries', 'purchase_supplier_product_links']) expect(auditAreasFor(resource), resource).toEqual(['purchases']);
    expect(auditAreasFor('pos_sales')).toEqual(['pos']);
  });
});

describe('junção F5 onda 4: ninguém além do razão escreve movimento ou saldo', () => {
  const WRITER = /(INSERT\s+INTO|UPDATE)\s+(?:public\.)?(inventory_stock_movements|inventory_item_stock|inventory_stock_balances|inventory_location_balances)\b/giu;
  it.each([
    'fiscal-focus/drizzle-fiscal-product-import.repository.ts', 'fiscal-focus/fiscal-product-import.service.ts',
    'inventory/counts/count.repository.ts', 'inventory/counts/count.service.ts', 'inventory/production/production.repository.ts', 'inventory/production/production.service.ts',
    'purchases/xml-entry/xml-entry.repository.ts', 'purchases/xml-entry/xml-entry.service.ts', 'pos/sales-v2/sale-v2.repository.ts', 'pos/sales-v2/sale-v2.service.ts',
  ])('%s', (path) => {
    expect([...src(path).matchAll(WRITER)].map((match) => match[0])).toEqual([]);
  });

  it('a guarda f5-razao-escritores não lista mais a importação F2-I2 (R-F5-01, C3) e mantém R-F5-12', () => {
    const guard = test('f5-razao-escritores.test.ts');
    expect(guard).not.toContain("'fiscal-focus/drizzle-fiscal-product-import.repository.ts':");
    expect(guard).toContain("const HOLDS = 'inventory/reservations/reservation.repository.ts';");
    // FIX-O10B (B-01): o escritor legado (estoque inicial do cadastro antigo de produtos) era caminho morto e saiu: lista vazia.
    expect(guard).not.toContain("'workspace-records/workspace-records.repository.ts':");
    expect(guard).toContain('const KNOWN_LEGACY: Record<string, string> = {};');
  });
});

describe('junção F5 onda 4: migrações e integrações', () => {
  it('as quatro migrações na linha de base, em ordem, depois da 000550', () => {
    const baseline = test('baseline-schema.test.ts');
    const positions = ['20261213000550_f5_transferencias.sql', ...WAVE4.map((item) => item.migration)].map((name) => baseline.indexOf(`'${name}'`));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('as integrações novas (as quatro tarefas e a junção) no job postgres-integration do ci.yml', () => {
    const ci = read(new URL('../../.github/workflows/ci.yml', import.meta.url));
    const job = ci.slice(ci.indexOf('  postgres-integration:'));
    const run = job.split('\n').find((line) => line.includes('run: npm test -- --run'))!;
    for (const file of [...WAVE4.map((item) => `tests/${item.integration}.integration.test.ts`), 'tests/f5-juncao-o4.integration.test.ts']) {
      expect(run.split(' ').filter((word) => word === file), file).toHaveLength(1);
    }
  });

  for (const item of WAVE4) {
    it(`down/${item.migration}: guarda do FIX-F5-O2 antes de qualquer mudança, papel antes da guarda`, () => {
      const down = code(read(new URL(`down/${item.migration}`, scriptsDir)));
      const guard = down.indexOf(F5_DOWN_GUARD);
      expect(guard).toBeGreaterThan(0);
      expect(down).not.toContain('transaction_timestamp');
      expect(down).not.toContain('statement_timestamp');
      expect(down.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
      expect(down.indexOf(F5_DOWN_MARKER)).toBeLessThan(guard);
      expect(down.indexOf(`'${item.guard}'`)).toBeGreaterThan(guard);
      const firstChange = Math.min(...['ALTER TABLE', 'DROP ', 'CREATE OR REPLACE', 'DELETE '].map((word) => down.indexOf(word)).filter((index) => index >= 0));
      expect(guard).toBeLessThan(firstChange);
      expect(down.indexOf("CURRENT_USER <> 'dz23_migrator'")).toBeGreaterThan(-1);
      expect(down.indexOf("CURRENT_USER <> 'dz23_migrator'")).toBeLessThan(guard);
    });
  }

  it('downs posteriores: a ordem inversa nas listas da 000200, 000250, 000300 e 000500, e os ciclos das ondas anteriores conferem a lista', () => {
    const helper = test('helpers/f5-downs-posteriores.ts');
    // Junção O5: a conta a pagar (C4, PAYABLES) entrou na frente das listas da 000200, 000250 e 000500 (conferido no f5-juncao-o5).
    expect(helper).toContain("'000200': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, TERMINAL_LOCATION_UNIT, RETURNS, PAYABLES, XML_ENTRY, PRODUCTION, COUNTS, TRANSFERS, EXPIRY_ALERTS, RECEIPTS, LEDGER_SUBTRANSACTION],");
    expect(helper).toContain("'000250': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, RETURNS, PAYABLES, XML_ENTRY, RECEIPTS],");
    // Junção O9: o corte do legado (001200, CUT) é o mais novo e sai primeiro na lista da 000300.
    // FIX-O10A (M-01): a 001400 (gatilho do depósito padrão do terminal) é a mais nova da lista da 000300: sai antes do corte.
    expect(helper).toContain("'000300': [POS_BUSINESS_DATE, LGPD_POS_CLIENT, LGPD_POS, TERMINAL_LOCATION_UNIT, CUT, POS_OFFLINE, SALE_V2, TEF, REFUND_EVENT],");
    expect(helper).toContain("'000500': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, RETURNS, PAYABLES, XML_ENTRY],");
    expect(test('f5-razao-de-estoque-v2.integration.test.ts')).toContain(
      "'20261213000700_f5_entrada_por_xml.sql', '20261213000650_f5_ficha_tecnica_producao.sql', '20261213000600_f5_inventario.sql',\n        '20261213000550_f5_transferencias.sql',");
    expect(test('f5-compras.integration.test.ts')).toContain("toEqual(['20261222000870_f6_custo_compra_2027.sql', '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', '20261213001500_f5_nota_x_recebimento_manual.sql', '20261213000900_f5_devolucao_compra.sql', '20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql', '20261213000500_f5_recebimentos.sql'])");
    expect(test('f5-recebimentos.integration.test.ts')).toContain("expect(await undoLaterF5Migrations(admin, '000500')).toEqual(['20261222000870_f6_custo_compra_2027.sql', '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', '20261213001500_f5_nota_x_recebimento_manual.sql', '20261213000900_f5_devolucao_compra.sql', '20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql']);");
    expect(test('f5-pdv-centavos-terminais.integration.test.ts')).toContain(
      "toEqual(['20261222000898_f6_dia_da_venda_do_caixa.sql', '20261213002000_f5_lgpd_pdv_cliente_texto.sql', '20261213001800_f5_lgpd_pdv_os.sql', '20261213001400_f5_terminal_deposito_da_unidade.sql', '20261213001200_f5_corte_legado.sql', '20261213001000_f5_sincronizacao_offline.sql', '20261213000750_f5_pdv_fingerprint.sql', '20261213000450_f5_transacoes_cartao.sql', '20261213000380_f5_pdv_evento_estorno.sql'])");
  });
});

describe('junção F5 onda 4: detector de cartão igual no serviço e no banco', () => {
  it('a 000450 troca os mesmos hífens e espaços Unicode que o serviço', () => {
    const port = src('pos/tef/card-terminal.port.ts');
    const sql = read(new URL('20261213000450_f5_transacoes_cartao.sql', scriptsDir));
    expect(port).toContain('const HYPHEN_CHARACTERS = /[\\u00ad\\u2010-\\u2015\\u2212]/gu;');
    expect(sql).toContain("pg_catalog.regexp_replace(p_value, '[\\u00ad\\u2010-\\u2015\\u2212]', '-', 'g')");
    const tsSpaces = /const SPACE_CHARACTERS = \/(\[[^\]]+\])\/gu;/u.exec(port)![1];
    expect(sql).toContain(`pg_catalog.regexp_replace(v_text, '${tsSpaces}', ' ', 'g')`);
    expect(tsSpaces).toContain('\\u0085');
    expect(tsSpaces).toContain('\\u180e');
  });

  it('corpus compartilhado: bordas 2220/2221/2720/2721 e a data DD/MM/AAAA antes do cartão (FIX-F5-O4 M2: deixou de ser limite aceito → cartao: true)', () => {
    const corpus = (JSON.parse(test('fixtures/tef/cartao-corpus.SINTETICO.json')) as { casos: Array<{ texto: string; cartao: boolean }> }).casos;
    const verdict = (texto: string) => corpus.find((item) => item.texto === texto)?.cartao;
    expect([verdict('2220000000000000'), verdict('2221000000000009'), verdict('2720000000000005'), verdict('2721000000000004')]).toEqual([false, true, true, false]);
    expect(verdict('13/12/2026 4111 1111 1111 1111')).toBe(true);
    expect(containsCardNumber('13/12/2026 4111 1111 1111 1111')).toBe(true);
    expect(containsCardNumber('2026-12-13 4111 1111 1111 1111')).toBe(true);
  });
});

describe('junção F5 onda 4: ADRs com o Histórico da onda', () => {
  it('ADR-0007 §9 com B5 (marca do razão, um inventário ativo por depósito), B6 (R-F5-17) e C3 (desvios)', () => {
    const adr = read(new URL('../../docs/adr/ADR-0007-estoque-e-custo.md', import.meta.url));
    const history = adr.slice(adr.indexOf('## 9. Histórico'));
    for (const text of ['junção da onda 4', '**marca do razão**', '**Um inventário ativo por depósito**', 'R-F5-17', '**C3 (entrada por XML).**', '`xml_item_number`', 'R-F5-01']) {
      expect(history, text).toContain(text);
    }
  });

  it('ADR-0008 §9 com a D3: sale_id vazio e vínculo pela origem, 422 POS_SALE_TOTAL_MISMATCH, impressão digital e repetição na rota antiga', () => {
    const adr = read(new URL('../../docs/adr/ADR-0008-pdv-turno-offline-sincronizacao.md', import.meta.url));
    const history = adr.slice(adr.indexOf('## 9. Histórico'));
    expect(adr.indexOf('## 9. Histórico')).toBeGreaterThan(adr.indexOf('## 8. Consequências para as tarefas'));
    for (const text of ['`sale_id` vazio', "`origin_kind = 'pdv_venda'`", 'POS_SALE_TOTAL_MISMATCH', '**Impressão digital na rota antiga**', 'POS_REGISTER_REQUIRED', 'só conta dinheiro']) {
      expect(history, text).toContain(text);
    }
  });
});
