import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { auditAreasFor } from '../api/src/audit-trail/audit-visibility.js';
import { receivedInvoiceImportRouteSchema } from '../api/src/plugins/public-fiscal-focus.js';
import { fitLegacyPayments } from '../api/src/pos/sales-v2/sale-totals.js';
import { listQuery } from '../api/src/routes/finance/titles.schemas.js';
import { containsCardNumber } from '../api/src/pos/tef/card-terminal.port.js';
import { FINANCE_ORIGINS, PURCHASE_FINANCE_ORIGINS } from '../shared/src/finance.js';
import { buildTestApp } from './helpers/app.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * Junção da onda 5 da F5 (B7 indicadores, C4 conta a pagar do recebimento e último custo, E3 execução da OS, D5 conciliação de
 * cartões), sem banco:
 *   - os quatro fragmentos de acesso novos no fim de ROUTE_ACCESS_FRAGMENTS, na ordem B7, C4, E3, D5; o app de teste (app.ts
 *     real) registra as rotas; os parâmetros novos de buildApp no FIM; a porta da C4 ligada nos confirms da C2 e da C3;
 *   - a trilha da conciliação de cartões cai na área da conciliação;
 *   - migrações na linha de base, integrações no ci.yml, downs com a guarda do FIX-F5-O2, downs posteriores dos ciclos;
 *   - OpenAPI guardado: os caminhos novos, `compra` no enum de origem do título, a descrição de `businessUnitId` (pendência c);
 *   - pendências das triagens: (a) `fitLegacyPayments` sem pagamento zerado em nenhuma saída; (d) UUID nunca é cartão (sementes
 *     fixas, a MESMA troca no serviço e no banco);
 *   - ADR-0007 e ADR-0008 com o Histórico da onda 5.
 * A corrida mista e as interações estão em f5-juncao-o5.integration.test.ts (Postgres real).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const src = (path: string) => read(new URL(`../api/src/${path}`, import.meta.url));
const test = (path: string) => read(new URL(`./${path}`, import.meta.url));
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

const WAVE5 = [
  { task: 'B7', migration: null, fragment: 'f5-indicadores', routes: 3, integration: 'f5-indicadores', guard: null },
  { task: 'C4', migration: '20261213000800_f5_compra_a_pagar_e_custo.sql', fragment: 'f5-compra-a-pagar', routes: 4, // FIX-O10B: + POST /api/purchases/receipt-note-dismissals
    integration: 'f5-compra-a-pagar', guard: 'DZ23_F5_COMPRA_A_PAGAR_DOWN_NOT_IN_TRANSACTION' },
  { task: 'E3', migration: '20261213000850_f5_os_pecas_mao_de_obra.sql', fragment: 'f5-os-execucao', routes: 8, integration: 'f5-os-pecas-mao-de-obra', guard: 'DZ23_F5_OS_EXECUCAO_DOWN_NOT_IN_TRANSACTION' },
  { task: 'D5', migration: '20261213000870_f5_conciliacao_cartoes.sql', fragment: 'f5-conciliacao-cartoes', routes: 10, integration: 'f5-conciliacao-cartoes', guard: 'DZ23_F5_CARTOES_DOWN_NOT_IN_TRANSACTION' },
] as const;

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

describe('junção F5 onda 5: inventário de acesso e rotas no app real', () => {
  it('os quatro fragmentos da onda 5 vêm logo antes dos três da onda 6, na ordem B7, C4, E3, D5, com 3, 4, 8 e 10 rotas; os da onda 4 logo antes', () => {
    // Junção O9: as posições contam a partir do fim da onda 6 (f5-os-faturamento); os fragmentos das ondas seguintes vêm depois.
    const allNames = ROUTE_ACCESS_FRAGMENTS.map((fragment) => fragment.name);
    const names = allNames.slice(0, allNames.indexOf('f5-os-faturamento') + 1);
    expect(names.slice(-7, -3)).toEqual(WAVE5.map((item) => item.fragment));
    expect(names.slice(-11, -7)).toEqual(['f5-inventario', 'f5-producao', 'f5-entrada-xml', 'f5-pdv-venda']);
    const routes = (name: string) => Object.keys(ROUTE_ACCESS_FRAGMENTS.find((fragment) => fragment.name === name)!.routes).length;
    expect(WAVE5.map((item) => routes(item.fragment))).toEqual(WAVE5.map((item) => item.routes));
    // Nenhuma decisão nova filtra em silêncio: todas pelo perfil antes do corpo (negar) ou por registro (alheio = 404).
    for (const item of WAVE5) {
      const kinds = new Set(Object.values(ROUTE_ACCESS_FRAGMENTS.find((entry) => entry.name === item.fragment)!.routes)
        .map((decision) => (decision.kind === 'profile' ? decision.probe : decision.kind)));
      expect([...kinds].every((kind) => kind === 'deny' || kind === 'record'), `${item.fragment}: ${[...kinds].join(',')}`).toBe(true);
    }
  });

  it('o app de teste (app.ts real) registra as rotas dos indicadores, da conta a pagar, da execução da OS e da conciliação de cartões', async () => {
    const context = await buildTestApp();
    closers.push(() => context.close());
    for (const [method, url] of [
      ['GET', '/api/inventory/v2/analytics/abc'], ['GET', '/api/inventory/v2/analytics/turnover'], ['GET', '/api/inventory/v2/analytics/replenishment'],
      ['POST', '/api/purchases/receipt-note-links'], ['GET', '/api/purchases/products/purchase-costs'], ['GET', '/api/purchases/costs/alerts'],
      ['POST', '/api/service-orders/:id/schedule'], ['GET', '/api/service-orders/:id/parts'], ['POST', '/api/service-orders/:id/parts/returns'],
      ['GET', '/api/service-orders/:id/labor'], ['POST', '/api/service-orders/:id/labor/start'], ['POST', '/api/service-orders/:id/labor/manual'],
      ['POST', '/api/service-orders/:id/labor/:entryId/stop'], ['POST', '/api/service-orders/:id/labor/:entryId/cancel'],
      ['GET', '/api/card-reconciliation/files'], ['POST', '/api/card-reconciliation/files'], ['GET', '/api/card-reconciliation/files/:id'],
      ['POST', '/api/card-reconciliation/files/:id/match'], ['GET', '/api/card-reconciliation/matches'], ['GET', '/api/card-reconciliation/matches/:id'],
      ['POST', '/api/card-reconciliation/confirm-preview'], ['POST', '/api/card-reconciliation/confirm'], ['POST', '/api/card-reconciliation/matches/:id/undo'],
      ['GET', '/api/card-reconciliation/pending'],
    ] as const) {
      expect(context.app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    }
  });

  it('app.ts: os quatro parâmetros novos de buildApp (B7, C4, E3, D5) logo depois do posV2Sales e antes dos três da onda 6, os registros depois das rotas de que dependem e a porta da C4 nos dois confirms', () => {
    const app = src('app.ts');
    const signature = app.slice(app.indexOf('export async function buildApp('), app.indexOf('): Promise<FastifyInstance> {'));
    // Junção O9: as posições contam a partir do fim da onda 6 (serviceOrdersBilling); os parâmetros das ondas seguintes vêm depois.
    const allParams = [...signature.matchAll(/^ {2}(\w+): \w+PluginDependencies = \{\},$/gmu)].map((match) => match[1]);
    const params = allParams.slice(0, allParams.indexOf('serviceOrdersBilling') + 1);
    expect(params.slice(-8, -3)).toEqual(['posV2Sales', 'inventoryAnalytics', 'purchasePayables', 'serviceOrdersExecution', 'cardReconciliation']);
    // Marcador ausente (-1) não pode passar numa comparação de ordem: cada texto precisa existir no app.ts (mesma regra do H-12).
    const at = (text: string) => {
      const index = app.indexOf(text);
      expect(index, text).toBeGreaterThan(-1);
      return index;
    };
    expect(at('await registerInventoryAnalyticsRoutes(app, inventoryAnalytics);')).toBeGreaterThan(at('await registerInventoryProductionRoutes(app, inventoryProduction);'));
    // C4: a MESMA porta nos confirms da C2 e da C3 (só no Postgres: quem passa `backend` passa a porta dele).
    expect(app).toContain('const purchaseReceiptEffects = postgresPurchaseReceiptEffects();');
    expect(app).toContain('await registerPurchaseReceiptsRoutes(app, purchaseReceipts.backend ? purchaseReceipts : { payable: purchaseReceiptEffects, ...purchaseReceipts });');
    expect(app).toContain('await registerPurchaseXmlEntryRoutes(app, purchaseXmlEntry.backend ? purchaseXmlEntry : { payable: purchaseReceiptEffects, ...purchaseXmlEntry });');
    expect(at('await registerPurchasePayablesRoutes(app, purchasePayables')).toBeGreaterThan(at('await registerPurchaseXmlEntryRoutes(app, purchaseXmlEntry'));
    // FIX-O11A: o "confirmar e ligar" do vínculo usa a MESMA porta da C4 (só no Postgres).
    expect(app).toContain('await registerPurchasePayablesRoutes(app, purchasePayables.receiptBackend ? purchasePayables : { payable: purchaseReceiptEffects, ...purchasePayables });');
    expect(at('await registerCardReconciliationRoutes(app, cardReconciliation);')).toBeGreaterThan(at('await registerPosV2SalesRoutes(app, posV2Sales);'));
    expect(at('await registerServiceOrderExecutionRoutes(app, serviceOrdersExecution);')).toBeGreaterThan(at('await registerAppointmentRoutes(app, appointments);'));
  });

  it('app de teste: as quatro opções novas; o endpoint da C4 usa a opção (sem registro à mão, que registraria a rota duas vezes)', () => {
    const helper = test('helpers/app.ts');
    for (const option of ['inventoryAnalytics?: InventoryAnalyticsPluginDependencies;', 'purchasePayables?: PurchasePayablesPluginDependencies;',
      'serviceOrdersExecution?: ServiceOrderExecutionPluginDependencies;', 'cardReconciliation?: CardReconciliationPluginDependencies;']) {
      expect(helper, option).toContain(option);
    }
    expect(helper).toContain('{ backend: serviceOrderBackend, ...(options.serviceOrdersExecution ?? {}) },');
    const endpoint = test('purchase-payables-endpoint.test.ts');
    expect(endpoint).not.toContain('registerPurchasePayablesRoutes');
    expect(endpoint).toContain('purchasePayables: { receiptBackend: f.backend, payablesBackend: f.payablesBackend, entries: f.entries, audit, now: f.now }');
  });
});

describe('junção F5 onda 5: área da trilha dos recursos novos', () => {
  it('arquivo do adquirente e casamento → conciliação; as trilhas da C4 e da E3 usam recursos já mapeados', () => {
    for (const resource of ['card_acquirer_files', 'card_reconciliation_matches']) expect(auditAreasFor(resource), resource).toEqual(['reconciliation']);
    expect(auditAreasFor('purchase_receipts')).toEqual(['purchases']);
    expect(auditAreasFor('purchase_xml_entries')).toEqual(['purchases']);
    expect(auditAreasFor('inventory_reservations')).toEqual(['inventory']);
  });
});

describe('junção F5 onda 5: migrações e integrações', () => {
  it('as três migrações na linha de base, em ordem, depois da 000750', () => {
    const baseline = test('baseline-schema.test.ts');
    const positions = ['20261213000750_f5_pdv_fingerprint.sql', ...WAVE5.flatMap((item) => (item.migration ? [item.migration] : []))].map((name) => baseline.indexOf(`'${name}'`));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('as integrações novas (as quatro tarefas e a junção) no job postgres-integration do ci.yml, uma vez cada', () => {
    const ci = read(new URL('../../.github/workflows/ci.yml', import.meta.url));
    const job = ci.slice(ci.indexOf('  postgres-integration:'));
    const run = job.split('\n').find((line) => line.includes('run: npm test -- --run'))!;
    for (const file of [...WAVE5.map((item) => `tests/${item.integration}.integration.test.ts`), 'tests/f5-juncao-o5.integration.test.ts']) {
      expect(run.split(' ').filter((word) => word === file), file).toHaveLength(1);
    }
  });

  for (const item of WAVE5) {
    if (!item.migration || !item.guard) continue;
    const migration = item.migration;
    const guardCode = item.guard;
    it(`down/${migration}: guarda do FIX-F5-O2 antes de qualquer mudança, papel antes da guarda`, () => {
      const down = code(read(new URL(`down/${migration}`, scriptsDir)));
      const guard = down.indexOf(F5_DOWN_GUARD);
      expect(guard).toBeGreaterThan(0);
      expect(down).not.toContain('transaction_timestamp');
      expect(down).not.toContain('statement_timestamp');
      expect(down.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
      expect(down.indexOf(F5_DOWN_MARKER)).toBeLessThan(guard);
      expect(down.indexOf(`'${guardCode}'`)).toBeGreaterThan(guard);
      const firstChange = Math.min(...['ALTER TABLE', 'DROP ', 'CREATE OR REPLACE', 'DELETE '].map((word) => down.indexOf(word)).filter((index) => index >= 0));
      expect(guard).toBeLessThan(firstChange);
      expect(down.indexOf("CURRENT_USER <> 'dz23_migrator'")).toBeGreaterThan(-1);
      expect(down.indexOf("CURRENT_USER <> 'dz23_migrator'")).toBeLessThan(guard);
    });
  }

  it('downs posteriores: a 000800 (C4) primeiro nas listas da 000200, 000250 e 000500; a 000850 (E3) antes da agenda na da 000350; ciclos conferem', () => {
    const helper = test('helpers/f5-downs-posteriores.ts');
    expect(helper).toContain("'000200': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, TERMINAL_LOCATION_UNIT, RETURNS, PAYABLES, XML_ENTRY, PRODUCTION, COUNTS, TRANSFERS, EXPIRY_ALERTS, RECEIPTS, LEDGER_SUBTRANSACTION],");
    expect(helper).toContain("'000250': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, RETURNS, PAYABLES, XML_ENTRY, RECEIPTS],");
    // Junção O9: o corte do legado (001200, CUT) é o mais novo e sai primeiro na lista da 000300.
    // FIX-O10A (M-01): a 001400 (gatilho do depósito padrão do terminal) é a mais nova da lista da 000300: sai antes do corte.
    expect(helper).toContain("'000300': [POS_BUSINESS_DATE, LGPD_POS_CLIENT, LGPD_POS, TERMINAL_LOCATION_UNIT, CUT, POS_OFFLINE, SALE_V2, TEF, REFUND_EVENT],");
    // R27-A3: a 20261228000100 (composição de preço, FK para a OS) é a mais nova da lista da 000350: sai primeiro.
    expect(helper).toContain("'000350': [PRICE_COMPOSITION, OS_BILLING, OS_EXECUTION, AGENDA],");
    expect(helper).toContain("'000500': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, RETURNS, PAYABLES, XML_ENTRY],");
    expect(test('f5-razao-de-estoque-v2.integration.test.ts')).toContain("'20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql',");
    expect(test('f5-compras.integration.test.ts')).toContain("toEqual(['20261222000870_f6_custo_compra_2027.sql', '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', '20261213001500_f5_nota_x_recebimento_manual.sql', '20261213000900_f5_devolucao_compra.sql', '20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql', '20261213000500_f5_recebimentos.sql'])");
    expect(test('f5-compras.integration.test.ts')).toContain("'purchase_supplier_product_links', 'purchase_cost_alerts', 'purchase_note_receipt_dismissals')");
    expect(test('f5-recebimentos.integration.test.ts')).toContain("toEqual(['20261222000870_f6_custo_compra_2027.sql', '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', '20261213001500_f5_nota_x_recebimento_manual.sql', '20261213000900_f5_devolucao_compra.sql', '20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql'])");
    for (const file of ['f5-ordens-de-servico.integration.test.ts', 'f5-guarda-ordem-servico.integration.test.ts']) {
      expect(test(file), file).toContain("toEqual(['20261228000100_r27_preco_e_tributos.sql', '20261213001050_f5_venda_origem_os.sql', '20261213000850_f5_os_pecas_mao_de_obra.sql', '20261213000400_f5_agenda.sql'])");
    }
  });
});

describe('junção F5 onda 5: contrato OpenAPI guardado', () => {
  type Schema = { type?: string; description?: string; properties?: Record<string, Schema> };
  type Operation = { responses?: Record<string, { content?: Record<string, { schema?: Schema }> }> };
  const stored = () => JSON.parse(read(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url))) as { paths: Record<string, Record<string, Operation>> };

  it('os caminhos novos das quatro tarefas estão no artefato', () => {
    const paths = Object.keys(stored().paths);
    for (const path of ['/api/inventory/v2/analytics/abc', '/api/inventory/v2/analytics/turnover', '/api/inventory/v2/analytics/replenishment',
      '/api/purchases/receipt-note-links', '/api/purchases/products/purchase-costs', '/api/purchases/costs/alerts',
      '/api/service-orders/{id}/schedule', '/api/service-orders/{id}/parts', '/api/service-orders/{id}/parts/returns', '/api/service-orders/{id}/labor',
      '/api/service-orders/{id}/labor/start', '/api/service-orders/{id}/labor/manual', '/api/service-orders/{id}/labor/{entryId}/stop',
      '/api/service-orders/{id}/labor/{entryId}/cancel', '/api/card-reconciliation/files', '/api/card-reconciliation/files/{id}',
      '/api/card-reconciliation/files/{id}/match', '/api/card-reconciliation/matches', '/api/card-reconciliation/matches/{id}',
      '/api/card-reconciliation/confirm-preview', '/api/card-reconciliation/confirm', '/api/card-reconciliation/matches/{id}/undo', '/api/card-reconciliation/pending']) {
      expect(paths, path).toContain(path);
    }
  });

  // O artefato OpenAPI não publica a lista de origens (o filtro `origin` é descrito em texto); o contrato que vale é o esquema
  // do filtro (zod sobre FINANCE_ORIGINS): `compra` é a última origem e o filtro a aceita; origem desconhecida continua recusada.
  it('C4: a origem `compra` é a última das origens e o filtro `origin` de GET /api/finance/titles a aceita', () => {
    expect(FINANCE_ORIGINS.at(-1)).toBe('compra');
    expect(PURCHASE_FINANCE_ORIGINS).toEqual(['compra']);
    expect(listQuery.safeParse({ origin: 'compra' }).success).toBe(true);
    expect(listQuery.safeParse({ origin: 'compras' }).success).toBe(false);
    expect(stored().paths['/api/finance/titles']?.get).toBeDefined();
  });

  it('pendência (c): `businessUnitId` da importação de produtos da NF-e diz que só vem quando a entrada foi numa unidade (esquema e artefato)', () => {
    const description = 'Presente só quando a entrada foi feita numa unidade de negócio.';
    const dataOf = (operation: Operation | undefined) => operation?.responses?.['200']?.content?.['application/json']?.schema?.properties?.data;
    expect(receivedInvoiceImportRouteSchema.response[200].properties.data.properties.businessUnitId).toEqual({ type: 'string', description });
    expect(dataOf(stored().paths['/api/fiscal/imports/received-nfe']?.post)?.properties?.businessUnitId).toEqual({ type: 'string', description });
  });
});

describe('junção F5 onda 5: pendências das triagens', () => {
  it('pendência (a): `fitLegacyPayments` não devolve pagamento zerado também no ramo de 1 centavo ABAIXO (saída única)', () => {
    // R$ 9,99 no crédito + R$ 0,00 em dinheiro contra R$ 10,00: a falta entra no crédito e o dinheiro zerado sai da lista.
    expect(fitLegacyPayments([{ method: 'credito', amountCents: 999 }, { method: 'dinheiro', amountCents: 0 }], 1000, 1000))
      .toEqual([{ method: 'credito', amountCents: 1000 }]);
    // Pix zerado antes do crédito: sai também; a soma continua igual ao total do servidor.
    expect(fitLegacyPayments([{ method: 'pix', amountCents: 0 }, { method: 'credito', amountCents: 999 }], 1000, 1000))
      .toEqual([{ method: 'credito', amountCents: 1000 }]);
    // Os ramos de sempre não mudam: exato, sobra no dinheiro, 1 centavo acima no último não zerado.
    expect(fitLegacyPayments([{ method: 'dinheiro', amountCents: 1000 }], 1000, 1000)).toEqual([{ method: 'dinheiro', amountCents: 1000 }]);
    expect(fitLegacyPayments([{ method: 'dinheiro', amountCents: 2 }, { method: 'pix', amountCents: 524 }], 524, 526)).toEqual([{ method: 'pix', amountCents: 524 }]);
    expect(fitLegacyPayments([{ method: 'pix', amountCents: 1001 }, { method: 'dinheiro', amountCents: 0 }], 1000, 1000)).toEqual([{ method: 'pix', amountCents: 1000 }]);
  });

  it('pendência (d): nenhum de 50.000 UUIDs v4 de sementes fixas é tomado por cartão (o intermitente da D4 vinha de 0,017 %)', () => {
    // mulberry32: o mesmo gerador da reprodução guardada (evidencias/F05/JUNCAO-O5/reproduzir-uuid.mjs).
    const mulberry32 = (seed: number) => () => {
      let a = (seed = (seed + 0x6d2b79f5) | 0);
      a = Math.imul(a ^ (a >>> 15), 1 | a);
      a = (a + Math.imul(a ^ (a >>> 7), 61 | a)) ^ a;
      return ((a ^ (a >>> 14)) >>> 0) / 4294967296;
    };
    const uuid = (rand: () => number) => {
      const hex = [...Array(32)].map(() => Math.floor(rand() * 16).toString(16));
      hex[12] = '4';
      hex[16] = '89ab'[Math.floor(rand() * 4)]!;
      const text = hex.join('');
      return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
    };
    const flagged: string[] = [];
    for (let seed = 1; seed <= 50_000; seed += 1) {
      const value = uuid(mulberry32(seed));
      if (containsCardNumber(`carrinho-m1-${value}`) || containsCardNumber(value.toUpperCase())) flagged.push(`${seed}:${value}`);
    }
    expect(flagged).toEqual([]);
  });

  it('pendência (d): a MESMA troca do UUID no serviço e no banco (000450), logo depois da troca dos hífens', () => {
    const port = src('pos/tef/card-terminal.port.ts');
    const sql = read(new URL('20261213000450_f5_transacoes_cartao.sql', scriptsDir));
    expect(port).toContain('const UUID_SHAPE = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/giu;');
    expect(port).toContain(".replace(HYPHEN_CHARACTERS, '-').replace(UUID_SHAPE, 'u')");
    expect(sql).toContain("v_text := pg_catalog.regexp_replace(v_text, '(?<![0-9A-Fa-f])[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}(?![0-9A-Fa-f])', 'u', 'g');");
    expect(sql.indexOf("'(?<![0-9A-Fa-f])[0-9A-Fa-f]{8}")).toBeGreaterThan(sql.indexOf("'[\\u00ad\\u2010-\\u2015\\u2212]', '-', 'g')"));
    // O cartão ao lado do UUID continua cartão.
    expect(containsCardNumber('carrinho 0518d9af-6976-4189-9084-37207ae63eb5 cartão 4111 1111 1111 1111')).toBe(true);
  });
});

describe('junção F5 onda 5: ADRs com o Histórico da onda', () => {
  it('ADR-0007 §9 com B7 (R-F5-18, consumo), C4 (CHECK próprio, categoria, ator do sistema, parcelas) e E3 (sem FK, estoque ligado, R-F5-19)', () => {
    const adr = read(new URL('../../docs/adr/ADR-0007-estoque-e-custo.md', import.meta.url));
    const history = adr.slice(adr.indexOf('## 9. Histórico'));
    for (const text of ['junção da onda 5', 'R-F5-18', '**B7 (indicadores).**', '**C4 (conta a pagar do recebimento e último custo).**', '`fin_documents_purchase_ref_check`',
      'Fornecedores e insumos', "`access: 'system'`", '**E3 (execução da OS).**', 'sem FK para o razão', 'R-F5-19']) {
      expect(history, text).toContain(text);
    }
  });

  it('ADR-0008 §9 com a D5 (taxa como título e transferência do líquido) e as pendências do PDV (UUID, troco)', () => {
    const adr = read(new URL('../../docs/adr/ADR-0008-pdv-turno-offline-sincronizacao.md', import.meta.url));
    const history = adr.slice(adr.indexOf('## 9. Histórico'));
    for (const text of ['junção da onda 5', '**D5 (conciliação de cartões).**', 'título a pagar', 'transferência', '**UUID nunca é cartão**', 'texto do troco']) {
      expect(history, text).toContain(text);
    }
  });
});
