import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { InventoryAccountingRecorder } from '../api/src/accounting-events/inventory-accounting.recorder.js';
import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { InMemoryStockLedgerRepository, NoopInventoryAccountingPort, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { buildTestApp } from './helpers/app.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * Junção da onda 6 da F5 (C5 devolução de compra, D6 venda offline do PDV, E4 faturamento da OS, H1 AccountingEvent do
 * estoque), sem banco:
 *   - os três fragmentos de acesso novos no fim de ROUTE_ACCESS_FRAGMENTS, na ordem C5, D6, E4 (a H1 não tem rota); o app de
 *     teste (app.ts real) registra as rotas; os parâmetros novos de buildApp no FIM; a devolução com a porta financeira da F3; o
 *     faturamento da OS com as MESMAS portas de vendas;
 *   - H1: o razão de estoque grava o fato contábil por PADRÃO (`InventoryAccountingRecorder`), sem o chamador passar a porta;
 *   - migrações na linha de base, integrações no ci.yml, downs com a guarda do FIX-F5-O2, downs posteriores dos ciclos;
 *   - OpenAPI guardado com os caminhos novos.
 * As interações no Postgres real (devolução × evento de estoque, OS faturada × consumo × evento, venda offline × CMV) estão em
 * f5-juncao-o6.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const src = (path: string) => read(new URL(`../api/src/${path}`, import.meta.url));
const test = (path: string) => read(new URL(`./${path}`, import.meta.url));
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

const WAVE6 = [
  { task: 'C5', migration: '20261213000900_f5_devolucao_compra.sql', fragment: 'f5-devolucao-compra', routes: 4, integration: 'f5-devolucao-compra',
    guard: 'DZ23_F5_DEVOLUCAO_COMPRA_DOWN_NOT_IN_TRANSACTION' },
  { task: 'D6', migration: '20261213001000_f5_sincronizacao_offline.sql', fragment: 'f5-pdv-sincronizacao', routes: 11, integration: 'f5-sincronizacao-offline',
    guard: 'DZ23_F5_SINCRONIZACAO_OFFLINE_DOWN_NOT_IN_TRANSACTION' },
  { task: 'E4', migration: '20261213001050_f5_venda_origem_os.sql', fragment: 'f5-os-faturamento', routes: 2, integration: 'f5-venda-origem-os',
    guard: 'DZ23_F5_VENDA_ORIGEM_OS_DOWN_NOT_IN_TRANSACTION' },
  { task: 'H1', migration: '20261213001100_f5_evento_contabil_estoque.sql', fragment: null, routes: 0, integration: 'f5-evento-contabil-estoque',
    guard: 'DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DOWN_NOT_IN_TRANSACTION' },
] as const;

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

describe('junção F5 onda 6: inventário de acesso e rotas no app real', () => {
  it('os três fragmentos da onda 6 estão no fim da lista, na ordem C5, D6, E4, com 4, 11 e 2 rotas; os da onda 5 logo antes', () => {
    // Junção O9: as posições contam a partir do fim da onda 6 (f5-os-faturamento); os fragmentos das ondas seguintes vêm depois.
    const allNames = ROUTE_ACCESS_FRAGMENTS.map((fragment) => fragment.name);
    const names = allNames.slice(0, allNames.indexOf('f5-os-faturamento') + 1);
    const withRoutes = WAVE6.filter((item) => item.fragment !== null);
    expect(names.slice(-3)).toEqual(withRoutes.map((item) => item.fragment));
    expect(names.slice(-7, -3)).toEqual(['f5-indicadores', 'f5-compra-a-pagar', 'f5-os-execucao', 'f5-conciliacao-cartoes']);
    const routes = (name: string) => Object.keys(ROUTE_ACCESS_FRAGMENTS.find((fragment) => fragment.name === name)!.routes).length;
    expect(withRoutes.map((item) => routes(item.fragment!))).toEqual(withRoutes.map((item) => item.routes));
    // Nenhuma decisão nova filtra em silêncio: todas pelo perfil antes do corpo (negar) ou por registro (alheio = 404).
    for (const item of withRoutes) {
      const kinds = new Set(Object.values(ROUTE_ACCESS_FRAGMENTS.find((entry) => entry.name === item.fragment)!.routes)
        .map((decision) => (decision.kind === 'profile' ? decision.probe : decision.kind)));
      expect([...kinds].every((kind) => kind === 'deny' || kind === 'record'), `${item.fragment}: ${[...kinds].join(',')}`).toBe(true);
    }
  });

  it('o app de teste (app.ts real) registra as rotas da devolução de compra, da venda offline do PDV e do faturamento da OS', async () => {
    const context = await buildTestApp();
    closers.push(() => context.close());
    for (const [method, url] of [
      ['GET', '/api/purchases/returns'], ['GET', '/api/purchases/returns/:id'], ['POST', '/api/purchases/returns/preview'], ['POST', '/api/purchases/returns'],
      ['POST', '/api/pos/v2/devices'], ['GET', '/api/pos/v2/devices'], ['POST', '/api/pos/v2/devices/:id/heartbeat'], ['POST', '/api/pos/v2/devices/:id/deactivate'],
      ['POST', '/api/pos/v2/devices/:id/sales'], ['GET', '/api/pos/v2/offline-sales'], ['GET', '/api/pos/v2/offline-sales/:id/resolve-preview'],
      ['POST', '/api/pos/v2/offline-sales/:id/stock-now'], ['POST', '/api/pos/v2/offline-sales/:id/reverse'],
      ['POST', '/api/pos/v2/offline-sales/:id/approve'], ['POST', '/api/pos/v2/offline-sales/:id/contest'],
      ['GET', '/api/service-orders/:id/billing/preview'], ['POST', '/api/service-orders/:id/billing'],
    ] as const) {
      expect(context.app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    }
  });

  it('app.ts: os três parâmetros novos de buildApp no FIM (C5, D6, E4), os registros depois das rotas de que dependem, a porta financeira e as portas de vendas', () => {
    const app = src('app.ts');
    const signature = app.slice(app.indexOf('export async function buildApp('), app.indexOf('): Promise<FastifyInstance> {'));
    // Junção O9: as posições contam a partir do fim da onda 6 (serviceOrdersBilling); os parâmetros das ondas seguintes vêm depois.
    const allParams = [...signature.matchAll(/^ {2}(\w+): \w+PluginDependencies = \{\},$/gmu)].map((match) => match[1]);
    const params = allParams.slice(0, allParams.indexOf('serviceOrdersBilling') + 1);
    expect(params.slice(-3)).toEqual(['purchaseReturns', 'posSync', 'serviceOrdersBilling']);
    // Marcador ausente (-1) não pode passar numa comparação de ordem: cada texto precisa existir no app.ts.
    const at = (text: string) => {
      const index = app.indexOf(text);
      expect(index, text).toBeGreaterThan(-1);
      return index;
    };
    // C5: depois da conta a pagar (o abatimento é na conta 'compra' do recebimento), com a porta da F3 (só no Postgres).
    expect(app).toContain('await registerPurchaseReturnsRoutes(app, purchaseReturns.backend ? purchaseReturns : { finance: postgresPurchaseReturnFinance(), ...purchaseReturns });');
    expect(at('await registerPurchaseReturnsRoutes(app')).toBeGreaterThan(at('await registerPurchasePayablesRoutes(app, purchasePayables'));
    // D6: depois da venda v2 (usa app.pos e app.posSales, decorados antes).
    expect(at('await registerPosSyncRoutes(app, posSync);')).toBeGreaterThan(at('await registerPosV2SalesRoutes(app, posV2Sales);'));
    // E4: depois da execução da OS, com as MESMAS portas de vendas de registerSalesRoutes.
    const billing = app.slice(at('await registerServiceOrderBillingRoutes(app, {'));
    expect(at('await registerServiceOrderBillingRoutes(app, {')).toBeGreaterThan(at('await registerServiceOrderExecutionRoutes(app, serviceOrdersExecution);'));
    expect(billing.slice(0, billing.indexOf('});'))).toContain(['sales: serviceOrdersBilling.sales ?? {', '...sales,', 'lookups: salesLookups,',
      'receivables: sales.receivables ?? salesReceivables,', 'commissions: sales.commissions ?? commissionsService,', '...(salesInventory ? { inventory: salesInventory } : {}),']
      .join('\n      '));
  });

  it('app de teste: as três opções novas; os endpoints da C5 e da E4 usam a opção (sem registro à mão, que registraria a rota duas vezes)', () => {
    const helper = test('helpers/app.ts');
    for (const option of ['purchaseReturns?: PurchaseReturnsPluginDependencies;', 'posSync?: PosSyncPluginDependencies;',
      'serviceOrdersBilling?: ServiceOrderBillingPluginDependencies;']) {
      expect(helper, option).toContain(option);
    }
    expect(helper).toContain('{ backend: fakeOfflineSync().backend, salesSync: async () => true, ...(options.posSync ?? {}) },');
    expect(helper).toContain('{ backend: serviceOrderBackend, ...(options.serviceOrdersBilling ?? {}) },');
    const returns = test('purchase-returns-endpoint.test.ts');
    expect(returns).not.toContain('registerPurchaseReturnsRoutes');
    expect(returns).toContain('buildTestApp({}, { ...accessTestMemberData(), purchaseReturns: { backend: f.returnsBackend, audit, now: f.now } })');
    const billing = test('service-order-billing.test.ts');
    expect(billing).not.toContain('registerServiceOrderBillingRoutes');
    // F5-J2-FIX: a opção ganhou a porta das regras de operação (natureza da peça) em memória; continua sendo a opção do app.
    expect(billing).toContain('serviceOrdersBilling: { backend: env.backend, port: env.port, clock: env.clock, audit, operationRules: env.operationRules },');
  });
});

describe('junção F5 onda 6: H1 ligado no razão de estoque', () => {
  it('o razão grava o fato contábil por padrão (InventoryAccountingRecorder lendo o próprio repositório); a porta explícita continua valendo', async () => {
    expect(src('inventory/ledger/stock-ledger.service.ts')).toContain('this.accounting = deps.accounting ?? new InventoryAccountingRecorder<Tx>({ movements: repository });');
    const record = vi.spyOn(InventoryAccountingRecorder.prototype, 'record');
    const scope = { tenantId: 'tenant-o6', companyId: 'empresa-o6' };
    const [product, location, origin] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'];
    const entry = (accounting?: NoopInventoryAccountingPort) => {
      const repository = new InMemoryStockLedgerRepository();
      repository.seedProduct(scope, { productId: product, name: 'Caneta SINTETICO' });
      repository.seedLocation(scope, { id: location, code: 'PRINCIPAL', isDefaultForSales: true });
      const ledger = new StockLedgerService(repository, accounting ? { accounting } : {});
      return repository.transaction((tx) => ledger.post(tx, scope, 'estoquista-o6', [{
        kind: 'entry', productId: product, locationId: location, lotId: null, qtyMilli: 1_000, valueCents: 500,
        origin: { kind: 'teste', id: origin }, effectKey: 'juncao-o6:entrada', reason: 'Entrada SINTETICO',
      }]));
    };
    const [posted] = await entry();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![3]).toEqual({ kind: 'teste', id: origin });
    // O gravador achou o movimento no próprio repositório (sem ele, recusaria: falha fechada) e não desfez a entrada.
    await expect(record.mock.results[0]!.value).resolves.toBeUndefined();
    expect(posted).toMatchObject({ kind: 'entry', qtyMilli: 1_000 });
    // Quem passa outra porta (um teste que desliga o fato contábil) não chama o gravador.
    await entry(new NoopInventoryAccountingPort());
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('o cabeçalho da porta diz que a H1 está ligada; o Noop continua exportado para desligar', () => {
    const port = src('inventory/ledger/inventory-accounting.port.ts');
    expect(port).toContain('ligado como padrão do');
    expect(port).toContain('export class NoopInventoryAccountingPort');
  });
});

describe('junção F5 onda 6: migrações e integrações', () => {
  it('as quatro migrações na linha de base, em ordem, depois da 000870', () => {
    const baseline = test('baseline-schema.test.ts');
    const positions = ['20261213000870_f5_conciliacao_cartoes.sql', ...WAVE6.map((item) => item.migration)].map((name) => baseline.indexOf(`'${name}'`));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('as integrações novas (as quatro tarefas e a junção) no job postgres-integration do ci.yml, uma vez cada', () => {
    const ci = read(new URL('../../.github/workflows/ci.yml', import.meta.url));
    const job = ci.slice(ci.indexOf('  postgres-integration:'));
    const run = job.split('\n').find((line) => line.includes('run: npm test -- --run'))!;
    for (const file of [...WAVE6.map((item) => `tests/${item.integration}.integration.test.ts`), 'tests/f5-juncao-o6.integration.test.ts']) {
      expect(run.split(' ').filter((word) => word === file), file).toHaveLength(1);
    }
  });

  for (const item of WAVE6) {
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

  it('downs posteriores: 000900 (C5) primeiro nas listas da 000200, 000250 e 000500; 001000 (D6) nas da 000300 e 000450; 001050 (E4) nas da 000350 e 000850; ciclos conferem', () => {
    const helper = test('helpers/f5-downs-posteriores.ts');
    expect(helper).toContain("'000200': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, TERMINAL_LOCATION_UNIT, RETURNS, PAYABLES, XML_ENTRY, PRODUCTION, COUNTS, TRANSFERS, EXPIRY_ALERTS, RECEIPTS, LEDGER_SUBTRANSACTION],");
    expect(helper).toContain("'000250': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, RETURNS, PAYABLES, XML_ENTRY, RECEIPTS],");
    // Junção O9: o corte do legado (001200, CUT) é o mais novo e sai primeiro na lista da 000300.
    // FIX-O10A (M-01): a 001400 (gatilho do depósito padrão do terminal) é a mais nova da lista da 000300: sai antes do corte.
    expect(helper).toContain("'000300': [POS_BUSINESS_DATE, LGPD_POS_CLIENT, LGPD_POS, TERMINAL_LOCATION_UNIT, CUT, POS_OFFLINE, SALE_V2, TEF, REFUND_EVENT],");
    // R27-A3: a 20261228000100 (composição de preço, FK para a OS) é a mais nova da lista da 000350: sai primeiro.
    expect(helper).toContain("'000350': [PRICE_COMPOSITION, OS_BILLING, OS_EXECUTION, AGENDA],");
    expect(helper).toContain("'000500': [PURCHASE_COST_2027, NOTE_ENTERED_BY_XML_GUARD, OPEN_NOTE_PAYABLE_GUARD, NOTE_RECEIPT_DISMISSALS, RETURNS, PAYABLES, XML_ENTRY],");
    expect(helper).toContain("'000850': [OS_BILLING],");
    expect(helper).toContain("'000450': [LGPD_POS_CLIENT, LGPD_POS, POS_OFFLINE],");
    expect(test('f5-transacoes-cartao.integration.test.ts')).toContain("expect(await undoLaterF5Migrations(admin, '000450')).toEqual(['20261213002000_f5_lgpd_pdv_cliente_texto.sql', '20261213001800_f5_lgpd_pdv_os.sql', '20261213001000_f5_sincronizacao_offline.sql']);");
    expect(test('f5-compras.integration.test.ts')).toContain("NOT IN ('purchase_returns', 'purchase_return_lines', 'purchase_xml_entries'");
    expect(test('f5-razao-de-estoque-v2.integration.test.ts')).toContain("'20261213000900_f5_devolucao_compra.sql',\n        '20261213000800_f5_compra_a_pagar_e_custo.sql'");
    expect(test('f5-compras.integration.test.ts')).toContain("toEqual(['20261222000870_f6_custo_compra_2027.sql', '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', '20261213001500_f5_nota_x_recebimento_manual.sql', '20261213000900_f5_devolucao_compra.sql', '20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql', '20261213000500_f5_recebimentos.sql'])");
    expect(test('f5-recebimentos.integration.test.ts')).toContain("toEqual(['20261222000870_f6_custo_compra_2027.sql', '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', '20261213001500_f5_nota_x_recebimento_manual.sql', '20261213000900_f5_devolucao_compra.sql', '20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql'])");
    expect(test('f5-pdv-centavos-terminais.integration.test.ts')).toContain("toEqual(['20261222000898_f6_dia_da_venda_do_caixa.sql', '20261213002000_f5_lgpd_pdv_cliente_texto.sql', '20261213001800_f5_lgpd_pdv_os.sql', '20261213001400_f5_terminal_deposito_da_unidade.sql', '20261213001200_f5_corte_legado.sql', '20261213001000_f5_sincronizacao_offline.sql', '20261213000750_f5_pdv_fingerprint.sql'");
    for (const file of ['f5-ordens-de-servico.integration.test.ts', 'f5-guarda-ordem-servico.integration.test.ts']) {
      expect(test(file), file).toContain("toEqual(['20261228000100_r27_preco_e_tributos.sql', '20261213001050_f5_venda_origem_os.sql', '20261213000850_f5_os_pecas_mao_de_obra.sql', '20261213000400_f5_agenda.sql'])");
    }
    expect(test('f5-os-pecas-mao-de-obra.integration.test.ts')).toContain("expect(await undoLaterF5Migrations(admin, '000850')).toEqual(['20261213001050_f5_venda_origem_os.sql']);");
  });
});

describe('junção F5 onda 6: contrato OpenAPI guardado', () => {
  it('os caminhos novos das três tarefas com rota estão no artefato', () => {
    const paths = Object.keys((JSON.parse(read(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url))) as { paths: Record<string, unknown> }).paths);
    for (const path of ['/api/purchases/returns', '/api/purchases/returns/{id}', '/api/purchases/returns/preview',
      '/api/pos/v2/devices', '/api/pos/v2/devices/{id}/heartbeat', '/api/pos/v2/devices/{id}/deactivate', '/api/pos/v2/devices/{id}/sales',
      '/api/pos/v2/offline-sales', '/api/pos/v2/offline-sales/{id}/resolve-preview', '/api/pos/v2/offline-sales/{id}/stock-now', '/api/pos/v2/offline-sales/{id}/reverse',
      '/api/service-orders/{id}/billing/preview', '/api/service-orders/{id}/billing']) {
      expect(paths, path).toContain(path);
    }
  });
});
