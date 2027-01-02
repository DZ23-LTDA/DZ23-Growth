import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it } from 'vitest';

import { FiscalIssuanceService } from '../api/src/fiscal/issuance/index.js';
import { contractCycleOriginId, createContractOriginReader, inMemoryFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { originPayloadOf } from '../api/src/fiscal/origins/origin-composer.js';
import { createPosOriginReader } from '../api/src/fiscal/origins/pos-origin.reader.js';
import { createSaleOriginReader } from '../api/src/fiscal/origins/sale-origin.reader.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { NFE_RULE, NOW, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { FiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';
import type { GateQuestion, ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { SaleTaxSplit } from '../shared/src/price-tax.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * R27-B6 (C1, DEC-76): uma conta só. Quem precisa do valor com CBS e IBS lê a composição gravada; ninguém soma imposto ao preço por conta
 * própria nem escreve alíquota no código. Dados SINTETICOS.
 */
const BACKEND = new URL('../', import.meta.url);
const CONTA = ['api/src/fiscal/tax-engine/', 'api/src/fiscal/price-composition/'];

function* arquivos(pasta: string): Generator<string> {
  for (const entry of readdirSync(new URL(pasta, BACKEND), { withFileTypes: true })) {
    if (entry.isDirectory()) yield* arquivos(`${pasta}${entry.name}/`);
    else if (entry.name.endsWith('.ts')) yield `${pasta}${entry.name}`;
  }
}

const TRIBUTO = String.raw`\b(?:cbs|ibs)\w*Cents\b`;
const PRECO = String.raw`\b(?:net|total|subtotal|price|unitPrice|unit|agreed|document|gross|items|product|charged|sale|freight|other|payable)Cents\b`;
// Dentro da mesma expressão: nada de vírgula, ponto e vírgula, chave ou atribuição no meio.
const ENTRE = String.raw`[^,;{}=<>]*\+[^,;{}=<>]*?`;
const SOMA = new RegExp(`${PRECO}${ENTRE}${TRIBUTO}|${TRIBUTO}${ENTRE}${PRECO}`, 'u');
// CBS de 8,8 % e as frações dela na transição, em ppm, fração ou percentual.
const ALIQUOTA = /\b(?:88_?000|85_?280|98_?800|0\.0880?|0\.08528|0\.0988|8\.528)\b/u;
const semComentario = (texto: string) => texto.replace(/\/\*[\s\S]*?\*\//gu, (bloco) => bloco.replace(/[^\n]/gu, ' ')).replace(/(^|\s)\/\/[^\n]*/gu, '$1');

function infracoes(nome: string, texto: string): string[] {
  const limpo = semComentario(texto);
  const linha = (indice: number) => limpo.slice(0, indice).split('\n').length;
  return [['soma imposto ao preço', SOMA], ['alíquota no código', ALIQUOTA]].flatMap(([motivo, regra]) =>
    [...limpo.matchAll(new RegExp((regra as RegExp).source, 'gu'))].map((achado) => `${nome}:${linha(achado.index)} ${motivo as string}`));
}

describe('vigia: só o motor e a composição fazem a conta', () => {
  it('nenhum outro arquivo soma CBS ou IBS ao preço, nem traz a alíquota escrita', () => {
    const fora = [...arquivos('api/src/'), ...arquivos('shared/src/')].filter((nome) => !CONTA.some((pasta) => nome.startsWith(pasta)));
    expect(fora.length).toBeGreaterThan(500);
    expect(fora.flatMap((nome) => infracoes(nome, readFileSync(fileURLToPath(new URL(nome, BACKEND)), 'utf8')))).toEqual([]);
  });

  it.each([
    'const paga = sale.totalCents + split.cbsCents + split.ibsCents;',
    'const paga = split.cbsCents + split.ibsCents + line.netCents;',
    'const paga = netCents\n  + freightCents + taxes.cbsCents;',
    'const paga = sale.totalCents + (split?.cbsCents ?? 0);',
    'const paga = sale.freightCents + split!.cbsCents;',
    'const cbs = multiply(netCents, 85_280);',
    'const cbs = total * 0.088;',
  ])('o vigia enxerga: %s', (trecho) => expect(infracoes('exemplo.ts', trecho)).toHaveLength(1));

  it.each([
    'vIBS: totals.ibsUfCents + totals.ibsMunCents',
    '// totalCents + cbsCents não se faz aqui',
    'const paga = split.payableCents;',
  ])('e não acusa: %s', (trecho) => expect(infracoes('exemplo.ts', trecho)).toEqual([]));
});

const SCOPE = { tenantId: 'tenant-SINTETICO-b6c', companyId: 'company-SINTETICO-b6c' };
const CAIXA = '44444444-4444-4444-8444-444444444444';
const gravada = (itemId: string): SaleTaxSplit => ({ compositionId: 'c', compositionHash: 'a'.repeat(64), mode: 'sem', netCents: 100_000, cbsCents: 8_528, ibsCents: 82, payableCents: 108_610,
  lines: [{ itemId, lineIndex: 0, netCents: 100_000, cbsCents: 8_528, ibsCents: 82, payableCents: 108_610 }] });

describe('a nota lê o preço que a cobrança gravou', () => {
  let h: SalesFiscalHarness;
  beforeEach(async () => { h = await salesFiscalHarness(SCOPE); });
  const fontes = (compositions: Map<string, SaleTaxSplit>) => inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, compositions, posSales: new Map([[CAIXA, 'concluida']]) });
  const mesa = () => [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }];
  const ator = { actorId: 'user-dono' };

  it('venda, ciclo do contrato e caixa: cada leitor busca a composição pela chave da operação dele', async () => {
    const venda = await h.sale(mesa(), { ruleId: NFE_RULE });
    const ciclo = await h.contractCycle('2026-11');
    const caixa = await h.posSale(CAIXA, mesa());
    const cicloId = contractCycleOriginId(ciclo.contract.id, ciclo.billing.id);
    const sources = fontes(new Map([[`venda:${venda.id}`, gravada('v')], [`contrato_ciclo:${cicloId}`, gravada('c')], [`pdv:${CAIXA}`, gravada('p')]]));
    const lidas = [
      await createSaleOriginReader(sources).read(null, SCOPE, { kind: 'venda', id: venda.id }, ator),
      await createContractOriginReader(sources, { enrichers: [] }).read(null, SCOPE, { kind: 'contrato_ciclo', id: cicloId }, ator),
      await createPosOriginReader(sources).read(null, SCOPE, { kind: 'pdv', id: CAIXA }, ator),
    ].map((snapshot) => originPayloadOf(snapshot).price);
    expect(lidas).toEqual(['v', 'c', 'p'].map((itemId) => ({ mode: 'sem', recorded: gravada(itemId) })));
    expect(caixa.origin).toBe('pdv');
  });

  it('venda que nasceu na ordem de serviço: a composição é a da ordem', async () => {
    const venda = await h.sale(mesa(), { ruleId: NFE_RULE });
    const ordem = '55555555-5555-4555-8555-555555555555';
    const sources = fontes(new Map([[`ordem_servico:${ordem}`, gravada('os')]]));
    const daOrdem = { ...sources, sale: async () => ({ ...venda, origin: 'ordem_servico' as const, serviceOrderId: ordem }) };
    const snapshot = await createSaleOriginReader(daOrdem).read(null, SCOPE, { kind: 'venda', id: venda.id }, ator);
    expect(originPayloadOf(snapshot).price).toEqual({ mode: 'sem', recorded: gravada('os') });
  });

  it('sem composição gravada, o pedido não leva preço composto: 2026 segue igual', async () => {
    const venda = await h.sale(mesa(), { ruleId: NFE_RULE });
    const snapshot = await createSaleOriginReader(fontes(new Map())).read(null, SCOPE, { kind: 'venda', id: venda.id }, ator);
    expect(originPayloadOf(snapshot)).not.toHaveProperty('price');
  });

  it.each([['inclui'], ['sem'], [null]] as const)('a trava de liberação recebe o modo do preço da nota: %s', async (modo) => {
    const perguntas: GateQuestion[] = [];
    const releaseGates = { startsOn: '2026-01-01', models: [], releases: [], lateReleases: [], screen: () => ({ open: true }),
      check: (pergunta: GateQuestion) => { perguntas.push(pergunta); return { open: true }; } } as unknown as ReleaseGates;
    const composer: FiscalDocumentComposer = { compose: async (tx, input) => ({ ...await h.issuanceComposer.compose(tx, input), ...(modo ? { priceMode: modo } : {}) }) };
    const issuance = new FiscalIssuanceService({ backend: h.fiscal, origins: h.origins, composer, calculations: h.calculationSink, providers: h.providers, quota: h.quota,
      clock: { now: () => new Date(NOW) }, releaseGates });
    const venda = await h.sale(mesa(), { ruleId: NFE_RULE });
    const { previewHash } = await h.service.preview(h.actor(), { kind: 'venda', id: venda.id }, { type: 'nfe' });
    await issuance.issue(h.actor(), { type: 'nfe', purpose: 'normal', establishmentId: MATRIZ, origin: { kind: 'venda', id: venda.id }, previewHash, idempotencyKey: `b6-trava-${modo ?? 'nenhum'}-SINTETICO-1` } as never);
    expect(perguntas.length).toBeGreaterThan(0);
    expect(new Set(perguntas.map((pergunta) => pergunta.priceMode))).toEqual(new Set([modo]));
  });
});
