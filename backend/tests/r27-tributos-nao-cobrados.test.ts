import { describe, expect, it } from 'vitest';

import { inMemoryLedgerReceivables } from '../api/src/finance/ledger-receivables.adapter.js';
import { payloadFromSale } from '../api/src/fiscal/origins/sale-origin.reader.js';
import { UncollectedTaxesService } from '../api/src/sales/uncollected-taxes.service.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import type { SalePrice } from '../api/src/sales/sale-price.port.js';
import type { UncollectedTaxesBackend } from '../api/src/sales/uncollected-taxes.service.js';
import type { SalesDocument } from '../shared/src/sales.js';

/* R27-B6 (P4, PEND-146): vendas de 2026 já confirmadas sem o IPI e o ICMS-ST na cobrança. Nada muda sozinho: prévia, escolha e confirmação. Dados SINTETICOS. */
const scope = { tenantId: 'tenant-SINTETICO-146', companyId: 'empresa-SINTETICO-146' };
const CLIENTE = '22222222-2222-4222-8222-222222222222';
const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const [COM_IPI, SEM_IPI, OUTRA] = [id(1), id(2), id(3)];

const venda = (saleId: string, number: number): SalesDocument => ({
  id: saleId, kind: 'venda', number, status: 'confirmada', partyId: CLIENTE, issueDate: '2026-11-10',
  items: [{ id: 'linha-1', itemId: id(9), description: 'Item SINTETICO', quantity: '1', unitPriceCents: 100_000, lineTotalCents: 100_000, allocatedDiscountCents: 0 }],
  discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0,
  totals: { itemsCents: 100_000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 100_000 },
  installments: [{ number: 1, dueDate: '2026-12-10', amountCents: 100_000, method: 'boleto' }],
  origin: 'manual', ownerId: 'vendedor', isDemo: false, createdAt: '2026-11-10T12:00:00.000Z', updatedAt: '2026-11-10T12:00:00.000Z', version: 'v1',
});

async function bancada() {
  const env = inMemoryLedgerReceivables({ now: () => new Date('2026-12-26T15:00:00.000Z') });
  await env.setup.provisionDefaults(scope);
  env.parties.add(scope, { id: CLIENTE, kind: 'pj', documentKind: 'cnpj' });
  const vendas = new Map([[COM_IPI, venda(COM_IPI, 1)], [SEM_IPI, venda(SEM_IPI, 2)], [OUTRA, venda(OUTRA, 3)]]);
  const porFora = new Map([[COM_IPI, 5_000], [SEM_IPI, 0], [OUTRA, 3_250]]);
  for (const sale of vendas.values()) await env.adapter.createForSale({ scope }, { sale, party: { id: CLIENTE, name: 'Cliente SINTETICO' }, effectKey: `sale:${sale.id}:receivables` });
  const audits: AuditEvent[] = [];
  let desfeito = 0;
  const cobrada = async (saleId: string) => (await env.adapter.taxSupplementOf({ scope }, { saleId })) !== null;
  const backend: UncollectedTaxesBackend<unknown> = {
    transaction: async (_scope, work) => { try { return await work({ scope }); } catch (error) { desfeito += 1; throw error; } },
    auditTransaction: () => undefined,
    async candidates(_tx, _scope, page) {
      const abertas: string[] = [];
      for (const sale of vendas.values()) if (sale.status === 'confirmada' && !(await cobrada(sale.id))) abertas.push(sale.id);
      return abertas.filter((saleId) => page.after === null || saleId > page.after).slice(0, page.limit);
    },
    lockCandidate: async (_tx, _scope, saleId) => vendas.get(saleId)!.status === 'confirmada' && !(await cobrada(saleId)),
    sale: async (_scope, saleId) => vendas.get(saleId)!,
    customerName: async () => 'Cliente SINTETICO',
    noteIssued: async (_scope, saleId) => saleId === COM_IPI,
    receivedCents: async (_scope, saleId) => (await env.adapter.statusForSale(scope, saleId)).reduce((sum, row) => sum + row.paidCents, 0),
    charge: (tx, input) => env.adapter.createTaxSupplement(tx, input),
  };
  const price = { price: async (_scope: unknown, sale: SalesDocument): Promise<SalePrice> => {
    const cents = porFora.get(sale.id)!;
    return { taxesOnTopCents: cents, taxes: { cbsCents: 0, ibsCents: 0, otherOnTopCents: cents }, block: null };
  } };
  const service = new UncollectedTaxesService(backend, price);
  const confirmar = (input: Partial<{ previewHash: string; saleIds: string[]; dueDate: string; after: string | null }>) => service.charge(
    { scope, actorId: 'dono', audit: async (event) => { audits.push(event); } }, { previewHash: '', saleIds: [COM_IPI], dueDate: '2027-01-15', after: null, ...input });
  const titulo = async (saleId: string) => env.adapter.taxSupplementOf({ scope }, { saleId });
  return { env, vendas, porFora, service, confirmar, titulo, audits, desfeitos: () => desfeito };
}

describe('R27-B6 (PEND-146): imposto da nota que ficou fora da cobrança', () => {
  it('a prévia mostra só a venda com diferença, com nota, recebido e valores; não grava nada', async () => {
    const { service, titulo } = await bancada();
    const preview = await service.preview(scope, null);
    expect(preview).toMatchObject({ next: null, totals: { sales: 2, differenceCents: 8_250 }, items: [
      { saleId: COM_IPI, number: 1, customerName: 'Cliente SINTETICO', chargedCents: 100_000, noteCents: 105_000, differenceCents: 5_000, receivedCents: 0, noteIssued: true },
      { saleId: OUTRA, differenceCents: 3_250, noteIssued: false },
    ] });
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(await titulo(COM_IPI)).toBeNull();
  });

  it('confirmar cria um título só da diferença, fora da receita; a venda e o título de antes não mudam', async () => {
    const { env, vendas, service, confirmar, titulo, audits } = await bancada();
    const antes = JSON.stringify([vendas.get(COM_IPI), await env.adapter.statusForSale(scope, COM_IPI)]);
    const { previewHash } = await service.preview(scope, null);
    expect(await confirmar({ previewHash })).toEqual({ sales: 1, differenceCents: 5_000 });

    const novo = (await titulo(COM_IPI))!;
    expect(novo).toMatchObject({ amountCents: 5_000, dueDate: '2027-01-15', method: 'boleto' });
    const doc = (await env.ledger.findDocument(null, scope, novo.documentId))!;
    const categorias = await env.setup.listCategories(null, scope);
    expect(doc.document).toMatchObject({ direction: 'receber', partyId: CLIENTE, totalCents: 5_000, description: 'IPI e ICMS-ST da venda nº 1', ownerId: 'vendedor' });
    expect(doc.allocations.map((row) => categorias.find((entry) => entry.id === row.categoryId)!.systemKey)).toEqual(['ipi_st_cobrados']);
    expect(JSON.stringify([vendas.get(COM_IPI), await env.adapter.statusForSale(scope, COM_IPI)])).toBe(antes);
    expect(audits).toMatchObject([{ action: 'sales.uncollected_taxes.charge', after: { saleIds: [COM_IPI], differenceCents: 5_000, dueDate: '2027-01-15' } }]);
    // Não volta na prévia: a pessoa já decidiu.
    expect((await service.preview(scope, null)).items.map((item) => item.saleId)).toEqual([OUTRA]);
  });

  it('prévia velha, venda fora da prévia ou sem venda: nada é gravado', async () => {
    const { porFora, service, confirmar, titulo } = await bancada();
    const { previewHash } = await service.preview(scope, null);
    await expect(confirmar({ previewHash, saleIds: [SEM_IPI] })).rejects.toMatchObject({ code: 'SALES_UNCOLLECTED_TAXES_CHANGED', statusCode: 409 });
    await expect(confirmar({ previewHash, saleIds: [] })).rejects.toMatchObject({ code: 'SALES_UNCOLLECTED_TAXES_CHANGED' });
    porFora.set(COM_IPI, 5_001);
    await expect(confirmar({ previewHash })).rejects.toMatchObject({ code: 'SALES_UNCOLLECTED_TAXES_CHANGED' });
    expect(await titulo(COM_IPI)).toBeNull();
  });

  it('venda cancelada entre a prévia e a gravação: desfaz tudo', async () => {
    const { vendas, service, confirmar, titulo, desfeitos } = await bancada();
    const { previewHash } = await service.preview(scope, null);
    const pendente = confirmar({ previewHash, saleIds: [COM_IPI, OUTRA] });
    vendas.set(OUTRA, { ...vendas.get(OUTRA)!, status: 'cancelada' });
    await expect(pendente).rejects.toMatchObject({ code: 'SALES_UNCOLLECTED_TAXES_CHANGED' });
    expect([await titulo(OUTRA), desfeitos() <= 1]).toEqual([null, true]);
  });

  it('cancelar a venda cancela também o título da diferença em aberto', async () => {
    const { env, service, confirmar, titulo } = await bancada();
    await confirmar({ previewHash: (await service.preview(scope, null)).previewHash });
    expect(await env.adapter.cancelForSale({ scope }, { saleId: COM_IPI, reason: 'desistência' })).toEqual({ cancelled: 2, paid: 0 });
    expect(await titulo(COM_IPI)).toMatchObject({ status: 'cancelada' });
  });

  it('a nota que sair depois leva a parcela da diferença no pagamento; sem ela, só as parcelas da venda', async () => {
    let complemento: { dueDate: string; amountCents: number; method: string } | null = { dueDate: '2027-01-15', amountCents: 5_000, method: 'boleto' };
    const sources = { product: async () => null, party: async () => null, priceComposition: async () => null, taxSupplement: async () => complemento } as unknown as FiscalOriginSources<unknown>;
    const pagamento = async () => {
      const payload = await payloadFromSale(sources, null, scope, venda(COM_IPI, 1), { label: 'Venda nº 1', factDate: '2026-11-10', priceOrigin: { kind: 'venda', id: COM_IPI } });
      return [payload.totalCents, payload.installments, payload.paymentMethods];
    };
    const daVenda = { number: 1, dueDate: '2026-12-10', amountCents: 100_000 };
    expect(await pagamento()).toEqual([105_000, [daVenda, { number: 2, dueDate: '2027-01-15', amountCents: 5_000 }], ['boleto', 'boleto']]);
    complemento = null;
    expect(await pagamento()).toEqual([100_000, [daVenda], ['boleto']]);
  });

  it('lê em páginas: a próxima começa depois da última venda lida', async () => {
    const { service } = await bancada();
    const primeira = await service.preview(scope, null, 1);
    expect([primeira.items.map((item) => item.saleId), primeira.next]).toEqual([[COM_IPI], COM_IPI]);
    expect(await service.preview(scope, SEM_IPI, 1)).toMatchObject({ items: [{ saleId: OUTRA }], next: OUTRA });
    expect(await service.preview(scope, OUTRA, 1)).toMatchObject({ items: [], next: null });
  });
});
