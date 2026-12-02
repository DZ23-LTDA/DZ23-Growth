import { describe, expect, it } from 'vitest';

import { InMemorySalesRepository, SalesError } from '../api/src/sales/index.js';
import { DEFAULT_SALES_SETTINGS } from '../shared/src/sales.js';

import type { SalesDocumentDraft } from '../api/src/sales/index.js';

/*
 * F2-C2: contrato do repositório de documentos de venda, no repositório em memória (o mesmo
 * contrato do Postgres, conferido em sales-documents.integration.test.ts): totais calculados na
 * gravação, número único por tipo, uma conversão ativa por origem, estados e edição travada,
 * histórico de estado, isolamento por empresa e transação que desfaz.
 */
const scopeA = { tenantId: 'tenant-c2', companyId: 'empresa-a' };
const scopeB = { tenantId: 'tenant-c2', companyId: 'empresa-b' };
const PARTY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ITEM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SELLER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const actor = 'user-dono';

function draft(overrides: Partial<SalesDocumentDraft> = {}): SalesDocumentDraft {
  return {
    kind: 'orcamento',
    number: 1,
    partyId: PARTY,
    issueDate: '2026-12-02',
    validUntil: '2026-12-31',
    ownerId: 'user-vendedor',
    items: [
      { itemId: ITEM, description: 'Camiseta', quantity: '3', unitPriceCents: 1000 },
      { itemId: ITEM, description: 'Brinde', quantity: '0.5', unitPriceCents: 99, costCents: 40 },
    ],
    discount: { type: 'percentual', value: 1000 },
    freightCents: 1500,
    installments: [
      { number: 1, dueDate: '2027-01-02', amountCents: 2123, method: 'pix' },
      { number: 2, dueDate: '2027-02-02', amountCents: 2122, method: 'pix' },
    ],
    ...overrides,
  };
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return (error as { code?: string }).code ?? 'SEM_CODE';
  }
  return 'NO_ERROR';
}

describe('InMemorySalesRepository', () => {
  it('cria com totais calculados, rateio, parcelas, estado inicial e evento de criação', async () => {
    const repository = new InMemorySalesRepository();
    const created = await repository.transaction((tx) => repository.create(tx, scopeA, draft(), actor));
    expect(created).toEqual(expect.objectContaining({
      kind: 'orcamento', number: 1, status: 'rascunho', origin: 'manual', isDemo: false, partyId: PARTY,
      totals: { itemsCents: 3050, discountCents: 305, freightCents: 1500, otherCostsCents: 0, totalCents: 4245 },
    }));
    expect(created.items.map((item) => [item.description, item.quantity, item.lineTotalCents, item.allocatedDiscountCents, item.costCents]))
      .toEqual([['Camiseta', '3', 3000, 300, undefined], ['Brinde', '0.5', 50, 5, 40]]);
    expect(created.items.every((item) => typeof item.id === 'string' && item.id.length > 0)).toBe(true);
    expect(await repository.get(scopeA, created.id)).toEqual(created);
    expect(await repository.listEvents(scopeA, created.id)).toEqual([
      expect.objectContaining({ documentId: created.id, toStatus: 'rascunho', actorId: actor }),
    ]);
    expect((await repository.listEvents(scopeA, created.id))[0]).not.toHaveProperty('fromStatus');
  });

  it('parcelas que não somam o total → SALES_INSTALLMENTS_MISMATCH e nada é gravado', async () => {
    const repository = new InMemorySalesRepository();
    const code = await codeOf(repository.transaction((tx) => repository.create(tx, scopeA, draft({
      installments: [{ number: 1, dueDate: '2027-01-02', amountCents: 4244, method: 'pix' }],
    }), actor)));
    expect(code).toBe('SALES_INSTALLMENTS_MISMATCH');
    expect((await repository.list(scopeA, {})).total).toBe(0);
  });

  it('número único por empresa e tipo; outro tipo ou outra empresa pode repetir', async () => {
    const repository = new InMemorySalesRepository();
    await repository.transaction((tx) => repository.create(tx, scopeA, draft(), actor));
    expect(await codeOf(repository.transaction((tx) => repository.create(tx, scopeA, draft(), actor)))).toBe('SALES_NUMBER_DUPLICATE');
    await repository.transaction((tx) => repository.create(tx, scopeA, draft({ kind: 'venda' }), actor));
    await repository.transaction((tx) => repository.create(tx, scopeB, draft(), actor));
    expect((await repository.list(scopeA, {})).total).toBe(2);
  });

  it('uma conversão ativa por origem e tipo; depois de cancelada, a origem pode ser convertida de novo', async () => {
    const repository = new InMemorySalesRepository();
    const quote = await repository.transaction((tx) => repository.create(tx, scopeA, draft(), actor));
    const sale = await repository.transaction((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', number: 1, sourceDocumentId: quote.id }), actor));
    expect(sale.status).toBe('confirmada');
    expect(await repository.findActiveBySource(scopeA, quote.id, 'venda')).toEqual(sale);
    expect(await codeOf(repository.transaction((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', number: 2, sourceDocumentId: quote.id }), actor))))
      .toBe('SALES_SOURCE_ALREADY_CONVERTED');
    await repository.transaction((tx) => repository.create(tx, scopeA, draft({ kind: 'pedido', number: 1, sourceDocumentId: quote.id }), actor));
    await repository.transaction((tx) => repository.transition(tx, scopeA, sale.id, 'cancelada', actor, 'Cliente desistiu'));
    expect(await repository.findActiveBySource(scopeA, quote.id, 'venda')).toBeNull();
    const again = await repository.transaction((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', number: 2, sourceDocumentId: quote.id }), actor));
    expect(again.sourceDocumentId).toBe(quote.id);
  });

  it('transições: permitida grava evento com motivo; proibida → SALES_TRANSITION_INVALID', async () => {
    const repository = new InMemorySalesRepository();
    const quote = await repository.transaction((tx) => repository.create(tx, scopeA, draft(), actor));
    const sent = await repository.transaction((tx) => repository.transition(tx, scopeA, quote.id, 'enviado', actor));
    expect(sent.before.status).toBe('rascunho');
    expect(sent.after.status).toBe('enviado');
    await repository.transaction((tx) => repository.transition(tx, scopeA, quote.id, 'convertido', actor, 'Virou venda'));
    expect(await codeOf(repository.transaction((tx) => repository.transition(tx, scopeA, quote.id, 'aprovado', actor)))).toBe('SALES_TRANSITION_INVALID');
    expect((await repository.listEvents(scopeA, quote.id)).map((event) => [event.fromStatus ?? null, event.toStatus, event.reason ?? null])).toEqual([
      [null, 'rascunho', null],
      ['rascunho', 'enviado', null],
      ['enviado', 'convertido', 'Virou venda'],
    ]);
  });

  it('edição: orçamento editável recalcula totais; venda confirmada só muda observações (F2-FIX16: vendedor não)', async () => {
    const repository = new InMemorySalesRepository();
    const quote = await repository.transaction((tx) => repository.create(tx, scopeA, draft({ installments: [] }), actor));
    const edited = await repository.transaction((tx) => repository.update(tx, scopeA, quote.id, {
      items: [{ itemId: ITEM, description: 'Camiseta', quantity: '2', unitPriceCents: 1000 }],
      discount: { type: 'valor', value: 0 },
      freightCents: 0,
    }, 'user-editor'));
    expect(edited.before.totals.totalCents).toBe(4245);
    expect(edited.after.totals).toEqual({ itemsCents: 2000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 2000 });
    expect(edited.after.validUntil).toBe('2026-12-31');

    const cleared = await repository.transaction((tx) => repository.update(tx, scopeA, quote.id, { validUntil: null, notes: 'Entrega rápida' }, actor));
    expect(cleared.after).not.toHaveProperty('validUntil');
    expect(cleared.after.notes).toBe('Entrega rápida');

    const sale = await repository.transaction((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', installments: [] }), actor));
    const notes = await repository.transaction((tx) => repository.update(tx, scopeA, sale.id, { notes: 'Ligar antes', internalNotes: 'VIP' }, actor));
    expect(notes.after).toEqual(expect.objectContaining({ notes: 'Ligar antes', internalNotes: 'VIP', totals: sale.totals }));
    // F2-FIX16: venda confirmada SEM vendedor aceita ligar um (o PDV liga e gera a comissão junto); trocar depois, não.
    const attached = await repository.transaction((tx) => repository.update(tx, scopeA, sale.id, { salespersonId: SELLER }, actor));
    expect(attached.after.salespersonId).toBe(SELLER);
    expect(await codeOf(repository.transaction((tx) => repository.update(tx, scopeA, sale.id, { salespersonId: SELLER }, actor)))).toBe('SALE_LOCKED');
    expect(await codeOf(repository.transaction((tx) => repository.update(tx, scopeA, sale.id, { salespersonId: null }, actor)))).toBe('SALE_LOCKED');
    expect(await codeOf(repository.transaction((tx) => repository.update(tx, scopeA, sale.id, { freightCents: 0 }, actor)))).toBe('SALE_LOCKED');
    expect(await codeOf(repository.transaction((tx) => repository.update(tx, scopeA, sale.id, { notes: 'x', partyId: PARTY }, actor)))).toBe('SALE_LOCKED');
  });

  it('isolamento por empresa: B não lê, não lista, não muda documento da A', async () => {
    const repository = new InMemorySalesRepository();
    const quote = await repository.transaction((tx) => repository.create(tx, scopeA, draft(), actor));
    expect(await repository.get(scopeB, quote.id)).toBeNull();
    expect((await repository.list(scopeB, {})).total).toBe(0);
    expect(await repository.listEvents(scopeB, quote.id)).toEqual([]);
    expect(await codeOf(repository.transaction((tx) => repository.transition(tx, scopeB, quote.id, 'enviado', actor)))).toBe('SALES_DOCUMENT_NOT_FOUND');
    expect(await codeOf(repository.transaction((tx) => repository.update(tx, scopeB, quote.id, { notes: 'x' }, actor)))).toBe('SALES_DOCUMENT_NOT_FOUND');
  });

  it('lista com filtros (tipo, estado, pessoa, "só os seus", busca pelo número) e página', async () => {
    const repository = new InMemorySalesRepository();
    for (let number = 1; number <= 5; number += 1) {
      await repository.transaction((tx) => repository.create(tx, scopeA, draft({
        number, ownerId: number % 2 === 0 ? 'user-a' : 'user-b', ...(number === 3 ? { notes: 'Orçamento da feira' } : {}),
      }), actor));
    }
    await repository.transaction((tx) => repository.create(tx, scopeA, draft({ kind: 'venda', number: 9, installments: [], isDemo: true }), actor));
    const all = await repository.list(scopeA, { kind: 'orcamento', pageSize: 2 });
    expect(all.total).toBe(5);
    expect(all.items.map((item) => item.number)).toEqual([5, 4]);
    expect(all.items[0]).toEqual(expect.objectContaining({ itemCount: 2, totals: expect.objectContaining({ totalCents: 4245 }) }));
    expect(all.items[0]).not.toHaveProperty('items');
    expect((await repository.list(scopeA, { kind: 'orcamento', page: 3, pageSize: 2 })).items.map((item) => item.number)).toEqual([1]);
    expect((await repository.list(scopeA, { ownerIds: ['user-a'] })).items.map((item) => item.number)).toEqual([4, 2]);
    expect((await repository.list(scopeA, { ownerIds: [] })).total).toBe(0);
    expect((await repository.list(scopeA, { search: 'feira' })).items.map((item) => item.number)).toEqual([3]);
    expect((await repository.list(scopeA, { search: '9' })).items.map((item) => item.number)).toEqual([9]);
    expect((await repository.list(scopeA, { status: ['confirmada'] })).items.map((item) => item.kind)).toEqual(['venda']);
    expect((await repository.list(scopeA, { includeDemo: false })).total).toBe(5);
    expect((await repository.list(scopeA, { partyId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' })).total).toBe(0);
  });

  it('transação que falha desfaz tudo (documento e evento)', async () => {
    const repository = new InMemorySalesRepository();
    await codeOf(repository.transaction(async (tx) => {
      await repository.create(tx, scopeA, draft(), actor);
      throw new Error('auditoria falhou');
    }));
    expect((await repository.list(scopeA, {})).total).toBe(0);
  });

  it('recusa forma inválida: id de pessoa, data, validade antes da emissão, origem e tamanho de texto', async () => {
    const repository = new InMemorySalesRepository();
    const create = (overrides: Partial<SalesDocumentDraft>) => codeOf(repository.transaction((tx) => repository.create(tx, scopeA, draft(overrides), actor)));
    expect(await create({ partyId: 'nao-e-uuid' })).toBe('SALES_INVALID');
    expect(await create({ issueDate: '2026-02-30' })).toBe('SALES_DATE_INVALID');
    expect(await create({ validUntil: '2026-12-01' })).toBe('SALES_DATE_INVALID');
    expect(await create({ status: 'confirmada' })).toBe('SALES_INVALID');
    expect(await create({ number: 0 })).toBe('SALES_INVALID');
    expect(await create({ notes: 'x'.repeat(5001) })).toBe('SALES_INVALID');
    expect(await create({ items: [{ itemId: ITEM, description: ' ', quantity: '1', unitPriceCents: 1 }] })).toBe('SALES_INVALID');
    expect((await repository.list(scopeA, {})).total).toBe(0);
  });

  it('configurações: padrão quando não há linha; gravar devolve antes e depois e isola por empresa', async () => {
    const repository = new InMemorySalesRepository();
    expect(await repository.getSettings(scopeA)).toEqual(DEFAULT_SALES_SETTINGS);
    const saved = await repository.transaction((tx) => repository.saveSettings(tx, scopeA, { maxDiscountBp: 1500, quoteFooter: 'Validade de 10 dias' }, actor));
    expect(saved.before).toEqual(DEFAULT_SALES_SETTINGS);
    expect(saved.after).toEqual({ ...DEFAULT_SALES_SETTINGS, maxDiscountBp: 1500, quoteFooter: 'Validade de 10 dias' });
    const cleared = await repository.transaction((tx) => repository.saveSettings(tx, scopeA, { quoteFooter: null }, actor));
    expect(cleared.after).toEqual({ ...DEFAULT_SALES_SETTINGS, maxDiscountBp: 1500 });
    expect(await repository.getSettings(scopeB)).toEqual(DEFAULT_SALES_SETTINGS);
    expect(await codeOf(repository.transaction((tx) => repository.saveSettings(tx, scopeA, { maxDiscountBp: 10001 }, actor)))).toBe('SALES_SETTINGS_INVALID');
    expect(await codeOf(repository.transaction((tx) => repository.saveSettings(tx, scopeA, { defaultInstallments: 0 }, actor)))).toBe('SALES_SETTINGS_INVALID');
  });

  it('erro é SalesError e cópias devolvidas não mexem no guardado', async () => {
    const repository = new InMemorySalesRepository();
    const quote = await repository.transaction((tx) => repository.create(tx, scopeA, draft(), actor));
    quote.items[0]!.description = 'alterado fora';
    quote.totals.totalCents = 1;
    const fresh = await repository.get(scopeA, quote.id);
    expect(fresh?.items[0]?.description).toBe('Camiseta');
    expect(fresh?.totals.totalCents).toBe(4245);
    try {
      await repository.transaction((tx) => repository.transition(tx, scopeA, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'enviado', actor));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SalesError);
    }
  });
});
