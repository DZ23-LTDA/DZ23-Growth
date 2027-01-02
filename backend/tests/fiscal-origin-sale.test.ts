import { beforeEach, describe, expect, it } from 'vitest';

import { FiscalOriginError, isOwnProductionCfop } from '../api/src/fiscal/origins/index.js';
import { createSaleOriginReader } from '../api/src/fiscal/origins/sale-origin.reader.js';
import { posConsumerPartyId } from '../api/src/pos/pos-consumer.js';
import { SalesApiError } from '../api/src/sales/sales.service.js';
import { MATRIZ, operationFor } from './helpers/fiscal-cenarios.js';
import { NFE_RULE, NFSE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { SalesDocument } from '../shared/src/sales.js';
import type { FiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import type { SaleFiscalDocumentSummary } from '../api/src/sales/sales.ports.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * F4-H1: nota a partir da VENDA (origem `venda`), em memória, com a prévia real da C5 e a emissão real da D4 (provedor
 * falso). Dados SINTETICOS: Mesa (NCM 94036000) R$ 1.000,00, Cadeira (NCM 94017100) R$ 250,00, Suporte (LC 116 01.07)
 * R$ 1.500,00; ICMS interno de SP 18% (regra SINTETICA da empresa).
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-h1', companyId: 'company-SINTETICO-h1-A' };
let h: SalesFiscalHarness;

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

const KEY = (suffix: string) => `chave-emissao-h1-${suffix}-SINTETICO`;

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
});

async function twoProducts(options: { ruleId?: string } = {}) {
  return h.sale([
    { itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 },
    { itemId: h.cadeira.id, quantity: '2', unitPriceCents: 25000 },
  ], { ruleId: options.ruleId ?? NFE_RULE });
}

describe('F4-H1: prévia e emissão a partir da venda', () => {
  it('venda confirmada com 2 produtos vira prévia com ICMS calculado no servidor', async () => {
    const sale = await twoProducts();
    const result = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    expect(result).toMatchObject({ type: 'nfe', establishmentId: MATRIZ, factDate: sale.issueDate, origin: { kind: 'venda', id: sale.id, label: `Venda nº ${sale.number}` },
      recipient: { partyId: h.cliente.id, identified: true } });
    expect(result.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(result.preview.totals.icms.amountCents).toBe(27000);
    expect(result.preview.items.map((item) => item.taxes.find((line) => line.taxKind === 'icms')!.amountCents)).toEqual([18000, 9000]);
    expect(result.preview.items[0]!.taxes.find((line) => line.taxKind === 'icms')!.source.kind).toBe('empresa');
    expect(result.installments.reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(150000);
  });

  it('emitir com o previewHash da prévia cria uma nota viva ligada à venda e às parcelas', async () => {
    const sale = await twoProducts();
    const { previewHash } = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    const issued = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('1') });
    expect(issued.replayed).toBe(false);
    expect(issued.document).toMatchObject({ type: 'nfe', status: 'autorizada', origin: { kind: 'venda', id: sale.id }, originOwnerId: sale.ownerId,
      recipientPartyId: h.cliente.id, previewHash, establishmentId: MATRIZ, totals: { documentCents: 150000 } });
    expect(h.links.rows).toEqual([expect.objectContaining({ fiscalDocumentId: issued.document.id, originKind: 'venda', originId: sale.id, salesDocumentId: sale.id,
      totalCents: 150000, installments: sale.installments.map((entry) => ({ number: entry.number, dueDate: entry.dueDate, amountCents: entry.amountCents })) })]);
    // A venda mostra a nota e o estado.
    const view = await h.sales.fiscalView(SCOPE, sale);
    expect(view.live).toEqual([expect.objectContaining({ id: issued.document.id, type: 'nfe', status: 'autorizada', live: true })]);
    const listed = await h.service.list(h.actor(), { kind: 'venda', id: sale.id });
    expect(listed.documents.map((document) => document.id)).toEqual([issued.document.id]);
    expect(listed.live).toHaveLength(1);
    expect(h.audits.map((event) => event.action)).toEqual(['fiscal.issue.reserve', 'fiscal.issue.result']);
    // Mesma chave e mesma prévia: a mesma nota, sem segunda chamada ao provedor.
    const replay = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('1') });
    expect(replay).toMatchObject({ replayed: true, document: { id: issued.document.id } });
    expect(h.providers.issueCalls).toBe(1);
    // Outra chave: uma nota viva por venda e modelo.
    const again = await failure(h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('2') }));
    expect(again).toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED', statusCode: 409 });
  });

  it('editar a venda depois da prévia → FISCAL_PREVIEW_STALE', async () => {
    const outra = '0c5a0000-0000-4000-8000-00000000b009';
    h.context.state.operations.set(outra, operationFor({ id: outra, name: 'Venda com redução SINTETICO', icms: { cst: '20', baseReductionPpm: 100000 },
      ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } }));
    const sale = await twoProducts();
    const { previewHash } = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    await h.sales.update(h.salesContext(), sale.id, { fiscalOperationRuleId: outra });
    const stale = await failure(h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('stale') }));
    expect(stale).toMatchObject({ code: 'FISCAL_PREVIEW_STALE', statusCode: 409 });
    expect(h.providers.issueCalls).toBe(0);
  });

  it('R-27-37: venda com devolução viva não cancela, mesmo com a nota original já cancelada, e a mensagem diz por quê; sem devolução, cancela', async () => {
    let returned: SaleFiscalDocumentSummary | null = { id: '0c5a0000-0000-4000-8000-00000000d001', type: 'nfe', status: 'autorizada', live: true, number: '9', series: '1', attempt: 1,
      createdAt: '2026-12-10T12:00:00.000Z' };
    const env = await salesFiscalHarness(SCOPE, { liveReturn: async () => returned });
    const sale = await env.sale([{ itemId: env.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
    const refused = await failure(env.sales.cancel(env.salesContext(), sale.id, { reason: 'desistência SINTETICO' }));
    expect(refused).toMatchObject({ code: 'SALE_LOCKED_BY_FISCAL_DOCUMENT', statusCode: 409, details: { documentId: returned.id } });
    expect((refused as Error).message).toMatch(/devolução.*duas vezes/u);
    expect((await env.sales.get(SCOPE, sale.id))?.status).toBe('confirmada');
    returned = null;
    expect((await env.sales.cancel(env.salesContext(), sale.id, { reason: 'desistência SINTETICO' })).status).toBe('cancelada');
  });

  it('editar itens de venda com nota viva → 409 SALE_LOCKED_BY_FISCAL_DOCUMENT (e cancelar e trocar a natureza também)', async () => {
    const sale = await twoProducts();
    const { previewHash } = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    const issued = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('lock') });
    for (const attempt of [
      h.sales.update(h.salesContext(), sale.id, { items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 100000 }] }),
      h.sales.update(h.salesContext(), sale.id, { fiscalOperationRuleId: NFSE_RULE }),
      h.sales.cancel(h.salesContext(), sale.id, { reason: 'teste SINTETICO' }),
    ]) {
      const error = await failure(attempt);
      expect(error).toBeInstanceOf(SalesApiError);
      expect(error).toMatchObject({ code: 'SALE_LOCKED_BY_FISCAL_DOCUMENT', statusCode: 409, details: { documentId: issued.document.id } });
    }
    // Observações continuam livres.
    await expect(h.sales.update(h.salesContext(), sale.id, { notes: 'entregar pela manhã' })).resolves.toMatchObject({ notes: 'entregar pela manhã' });
    expect((await h.salesRepository.get(SCOPE, sale.id))!.status).toBe('confirmada');
  });

  it('vendedor emite só se tiver fiscal.create e a venda for dele ("só os seus" pelo dono da venda)', async () => {
    const sale = await twoProducts();
    const denied = await failure(h.service.preview(h.actor('user-outro-vendedor', true), { kind: 'venda', id: sale.id }, { type: 'nfe' }));
    expect(denied).toMatchObject({ code: expect.stringMatching(/_NOT_FOUND$/u), statusCode: 404 });
    const { previewHash } = await h.service.preview(h.actor(sale.ownerId, true), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    const deniedIssue = await failure(h.service.issue(h.actor('user-outro-vendedor', true), { kind: 'venda', id: sale.id },
      { type: 'nfe', previewHash, idempotencyKey: KEY('own') }));
    expect(deniedIssue).toMatchObject({ code: expect.stringMatching(/_NOT_FOUND$/u) });
    await expect(h.service.issue(h.actor(sale.ownerId, true), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('own') }))
      .resolves.toMatchObject({ document: { status: 'autorizada' } });
    expect((await h.service.list(h.actor('user-outro-vendedor', true), { kind: 'venda', id: sale.id })).documents).toEqual([]);
  });

  it('produto sem NCM → lacuna com o nome do produto (e todas as lacunas de uma vez)', async () => {
    const sale = await h.sale([{ itemId: h.semNcm.id, quantity: '1', unitPriceCents: 5000 }], { partyId: h.semEndereco.id, ruleId: NFE_RULE });
    const error = await failure(h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' }));
    expect(error).toBeInstanceOf(FiscalOriginError);
    expect(error).toMatchObject({ code: 'FISCAL_ORIGIN_INCOMPLETE', statusCode: 422 });
    const gaps = (error.details as { gaps: Array<{ code: string; field: string; message: string; link: string | null; itemId: string | null }> }).gaps;
    expect(gaps).toContainEqual(expect.objectContaining({ code: 'PRODUCT_FISCAL_DATA_MISSING', field: 'fiscal.ncm',
      message: 'Complete o cadastro do produto Luminária SINTETICO: informe o NCM (8 dígitos).', link: `/dashboard/produtos?registro=${h.semNcm.id}` }));
    // Cliente sem dado fiscal obrigatório: a recusa diz o que falta.
    expect(gaps.filter((gap) => gap.code === 'CUSTOMER_FISCAL_DATA_MISSING').map((gap) => gap.field)).toEqual(['document', 'address.state', 'address.cityIbge']);
    const issue = await failure(h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash: 'a'.repeat(64), idempotencyKey: KEY('gap') }));
    expect(issue).toMatchObject({ code: 'FISCAL_ORIGIN_INCOMPLETE' });
    expect(h.providers.issueCalls).toBe(0);
  });

  it('estabelecimento com cadastro fiscal incompleto → recusa com o que falta (missingFiscalData da A3)', async () => {
    const sale = await twoProducts();
    h.establishments.set(MATRIZ, { ...h.establishments.get(MATRIZ)!, missingFiscalData: ['street', 'postalCode'] });
    const error = await failure(h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' }));
    expect(error).toMatchObject({ code: 'FISCAL_ORIGIN_INCOMPLETE',
      details: { gaps: [expect.objectContaining({ code: 'ESTABLISHMENT_FISCAL_DATA_MISSING', field: 'street,postalCode',
        message: 'Complete o cadastro fiscal do estabelecimento Matriz SINTETICO: informe a rua, o CEP.' })] } });
  });

  it('só venda confirmada: orçamento e venda cancelada → 409 SALE_NOT_CONFIRMED', async () => {
    const quote = await h.sales.create(h.salesContext(), { kind: 'orcamento', idempotencyKey: 'orcamento-h1-SINTETICO', partyId: h.cliente.id,
      items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }] });
    expect(await failure(h.service.preview(h.actor(), { kind: 'venda', id: quote.id }, { type: 'nfe' })))
      .toMatchObject({ code: 'SALE_NOT_CONFIRMED', statusCode: 409 });
    const sale = await twoProducts();
    await h.sales.cancel(h.salesContext(), sale.id, { reason: 'desistência SINTETICO' });
    expect(await failure(h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' }))).toMatchObject({ code: 'SALE_NOT_CONFIRMED' });
    expect(await failure(h.service.preview(h.actor(), { kind: 'venda', id: '0c5a0000-0000-4000-8000-0000000000ff' }, { type: 'nfe' })))
      .toMatchObject({ code: 'FISCAL_ORIGIN_NOT_FOUND', statusCode: 404 });
  });

  it('modelo pelo tipo de item: venda mista sai em NF-e (produtos) e NFS-e (serviços), uma viva por modelo', async () => {
    const sale = await h.sale([
      { itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 },
      { itemId: h.suporte.id, quantity: '1', unitPriceCents: 150000 },
    ]);
    // Sem regra escolhida na venda: a ÚNICA regra vigente de cada modelo.
    const nfe = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    expect(nfe.preview.items.map((item) => item.itemId)).toEqual([sale.items[0]!.id]);
    const nfse = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfse' });
    expect(nfse.preview.items.map((item) => item.itemId)).toEqual([sale.items[1]!.id]);
    expect(nfse.preview.totals.iss.amountCents).toBe(3000);
    const first = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash: nfe.previewHash, idempotencyKey: KEY('mix-1') });
    const second = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfse', previewHash: nfse.previewHash, idempotencyKey: KEY('mix-2') });
    expect([first.document.status, second.document.status]).toEqual(['autorizada', 'autorizada']);
    expect((await h.service.list(h.actor(), { kind: 'venda', id: sale.id })).live.map((document) => document.type).sort()).toEqual(['nfe', 'nfse']);
    // NFC-e é a nota do caixa: na venda, 409.
    expect(await failure(h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfce' })))
      .toMatchObject({ code: 'FISCAL_ORIGIN_MODEL_MISMATCH', statusCode: 409 });
  });

  it('modelo sem item do grupo → 409; regra de operação de outro modelo ou ambígua → lacuna', async () => {
    const products = await twoProducts();
    expect(await failure(h.service.preview(h.actor(), { kind: 'venda', id: products.id }, { type: 'nfse' })))
      .toMatchObject({ code: 'FISCAL_ORIGIN_MODEL_MISMATCH', message: 'Esta operação não tem serviço: emita a NF-e (ou a NFC-e no PDV) dos produtos.' });
    const wrongRule = await twoProducts({ ruleId: NFSE_RULE });
    expect(await failure(h.service.preview(h.actor(), { kind: 'venda', id: wrongRule.id }, { type: 'nfe' }))).toMatchObject({ code: 'FISCAL_ORIGIN_INCOMPLETE',
      details: { gaps: [expect.objectContaining({ code: 'OPERATION_RULE_MISSING', message: expect.stringContaining('é de NFS-e municipal') })] } });
    const second = '0c5a0000-0000-4000-8000-00000000b010';
    h.context.state.operations.set(second, operationFor({ id: second, name: 'Venda para entrega futura SINTETICO', ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } }));
    const ambiguous = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
    expect(await failure(h.service.preview(h.actor(), { kind: 'venda', id: ambiguous.id }, { type: 'nfe' }))).toMatchObject({
      details: { gaps: [expect.objectContaining({ code: 'OPERATION_RULE_MISSING', message: expect.stringContaining('mais de uma regra de operação de NF-e') })] } });
  });

  it('venda nascida no contrato ou no PDV não emite pela venda (FISCAL_ORIGIN_USE_OTHER)', async () => {
    const { sale } = await h.contractCycle('2026-11');
    expect(await failure(h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfse' })))
      .toMatchObject({ code: 'FISCAL_ORIGIN_USE_OTHER', statusCode: 409 });
  });

  describe('venda nascida de um orçamento do caixa', () => {
    const born = async (partyId?: string) => {
      const items = [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }];
      const quote = await h.sales.create(h.salesContext(), { kind: 'orcamento', idempotencyKey: `orc-${Math.random()}`, partyId: partyId ?? h.cliente.id, items });
      return h.store.transaction(SCOPE, (tx) => h.sales.createConfirmedSaleInTransaction(tx, h.salesContext(), { idempotencyKey: `conv-${Math.random()}`, origin: 'pdv', sourceDocumentId: quote.id,
        partyId: partyId ?? h.cliente.id, items }));
    };
    const of = (sale: SalesDocument) => ({ kind: 'venda' as const, id: sale.id });

    it('com o cliente identificado, sai pela própria venda, uma vez só, em NF-e ou NFC-e', async () => {
      const sale = await born();
      expect((await h.service.list(h.actor(), of(sale))).groups).toMatchObject([{ group: 'produto', types: ['nfe', 'nfce'], live: null }]);
      const nfe = await h.service.preview(h.actor(), of(sale), { type: 'nfe' });
      const nfce = await h.service.preview(h.actor(), of(sale), { type: 'nfce' });
      const issued = await h.service.issue(h.actor(), of(sale), { type: 'nfe', previewHash: nfe.previewHash, idempotencyKey: KEY('orc-1') });
      expect(issued.document).toMatchObject({ type: 'nfe', status: 'autorizada', origin: { kind: 'venda', id: sale.id }, totals: { documentCents: 100000 } });
      expect(await failure(h.service.issue(h.actor(), of(sale), { type: 'nfce', previewHash: nfce.previewHash, idempotencyKey: KEY('orc-2') }))).toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED', statusCode: 409 });
      expect(await failure(h.service.preview(h.actor(), { kind: 'pdv', id: sale.id }, { type: 'nfce' }))).toMatchObject({ statusCode: 409 });
      expect((h.providers as unknown as { issueCalls: number }).issueCalls).toBe(1);
    });

    it('sem o cliente identificado, sai em NFC-e presencial; a NF-e recusa e diz para emitir a NFC-e', async () => {
      const sale = await born(posConsumerPartyId(SCOPE));
      expect((await h.service.list(h.actor(), of(sale))).groups).toMatchObject([{ types: ['nfce', 'nfe'] }]);
      expect(await failure(h.service.preview(h.actor(), of(sale), { type: 'nfe' }))).toMatchObject({ details: { gaps: [expect.objectContaining({ message: expect.stringMatching(/emita a NFC-e/u) as string })] } });
      const { previewHash } = await h.service.preview(h.actor(), of(sale), { type: 'nfce' });
      const issued = await h.service.issue(h.actor(), of(sale), { type: 'nfce', previewHash, idempotencyKey: KEY('orc-3') });
      expect(issued.document).toMatchObject({ type: 'nfce', status: 'autorizada', recipientPartyId: null });
      expect((h.provider.issued.at(-1)!.document as { identificacao: unknown }).identificacao).toMatchObject({ presenca: 'presencial', destinatario: null });
    });

    it('a venda feita no caixa continua com a nota do caixa', async () => {
      const mirror = await h.posSale('5f0c0e52-0f6e-4d3a-9d9e-0a4f5b6c7d8e', [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
      expect(await failure(h.service.preview(h.actor(), of(mirror), { type: 'nfe' }))).toMatchObject({ code: 'FISCAL_ORIGIN_USE_OTHER', statusCode: 409 });
      const manual = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
      expect(await failure(h.service.preview(h.actor(), of(manual), { type: 'nfce' }))).toMatchObject({ code: 'FISCAL_ORIGIN_MODEL_MISMATCH' });
    });
  });

  it('fato gerador do IS pelo CFOP da regra de operação: venda de produção própria sim, revenda não', () => {
    expect(['5101', '6101', '7101', '5.103', '6122'].map(isOwnProductionCfop)).toEqual([true, true, true, true, true]);
    expect(['5102', '6102', '5405', null, '51'].map(isOwnProductionCfop)).toEqual([false, false, false, false, false]);
  });
});

/*
 * F4-FIX-O8 (item 9): o nome do país do destinatário (xPais, tabela pais_bacen) é lido na DATA DO FATO da operação,
 * nunca no "hoje" do servidor. O leitor passa a data de emissão da venda à leitura da pessoa. SINTETICO, sem banco.
 */
describe('F4-FIX-O8 item 9: a pessoa da nota é lida na data do fato', () => {
  it('venda emitida em 2026-12-31: a leitura da pessoa recebe 2026-12-31', async () => {
    const asked: Array<string | undefined> = [];
    const sale = {
      id: '0f8f0000-0000-4000-8000-0000000000a9', kind: 'venda', status: 'confirmada', origin: 'manual', partyId: '0f8f0000-0000-4000-8000-0000000000b9',
      number: 9, issueDate: '2026-12-31', ownerId: 'dono-1', items: [], installments: [], freightCents: 0, otherCostsCents: 0, totals: { totalCents: 0 },
    } as unknown as SalesDocument;
    const sources = {
      sale: async () => sale,
      party: async (...args: unknown[]) => { asked.push(args[3] as string | undefined); return null; },
      priceComposition: async () => null,
      products: async () => new Map(),
    } as unknown as FiscalOriginSources;
    const snapshot = await createSaleOriginReader(sources).read(undefined, SCOPE, { kind: 'venda', id: sale.id }, { userId: 'dono-1', ownOnly: false } as never);
    expect(snapshot.factDate).toBe('2026-12-31');
    expect(asked).toEqual(['2026-12-31']);
  });
});
