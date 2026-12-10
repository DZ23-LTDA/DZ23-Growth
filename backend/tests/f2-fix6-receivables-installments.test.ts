import { describe, expect, it } from 'vitest';

import { inMemoryLedgerReceivables } from '../api/src/finance/ledger-receivables.adapter.js';
import { SalesError } from '../api/src/sales/index.js';
import { translateSalesError } from '../api/src/sales/sales.service.js';

import type { SalesDocument, SalesInstallment } from '../shared/src/sales.js';

/*
 * F2-FIX6 item 6 (MÉDIO, auditoria DeepSeek da onda 3): o adaptador de recebíveis confere as parcelas
 * ANTES de gravar — números de 1 a N sem repetir nem pular, data que existe, quantidade dentro do
 * limite e soma igual ao total. Antes, duas parcelas com o mesmo número passavam e o INSERT batia na
 * unicidade "venda+parcela" (500); agora é 422 SALES_INSTALLMENTS_INVALID e nada é gravado.
 * F3-C5: o adaptador antigo (títulos em JSON) saiu no corte; a mesma conferência vale no adaptador do razão
 * (`LedgerReceivablesAdapter`, F3-C1) — as asserções são as mesmas, o "título" é a parcela do razão (um vínculo
 * em sales_receivable_links por parcela).
 */
const scope = { tenantId: 'tenant-fix6', companyId: 'empresa-fix6' };
const tx = { scope };
const party = { id: '22222222-2222-4222-8222-222222222222', name: 'Cliente FIX6' };

function sale(installments: SalesInstallment[], totalCents = 10000): SalesDocument {
  return {
    id: '11111111-1111-4111-8111-111111111111', kind: 'venda', number: 1, status: 'confirmada', partyId: party.id, issueDate: '2026-12-01',
    items: [{ id: 'linha-1', itemId: 'item-1', description: 'Consultoria', quantity: '1', unitPriceCents: totalCents, lineTotalCents: totalCents, allocatedDiscountCents: 0 }],
    discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0,
    totals: { itemsCents: totalCents, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents },
    installments, origin: 'manual', ownerId: 'user-vendedor', isDemo: false,
    createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z',
  };
}

const p = (number: number, amountCents: number, dueDate = '2027-01-10'): SalesInstallment => ({ number, dueDate, amountCents, method: 'boleto' });

async function attempt(installments: SalesInstallment[], totalCents = 10000) {
  const env = inMemoryLedgerReceivables({ now: () => new Date('2026-12-01T15:00:00.000Z') });
  await env.setup.provisionDefaults(scope);
  env.parties.add(scope, { id: party.id, kind: 'pj', documentKind: 'cnpj' });
  env.store.setItemTypes(scope, { 'item-1': 'servico' });
  const error = await env.adapter.createForSale(tx, { sale: sale(installments, totalCents), party, effectKey: 'sale:fix6:receivables' }).then(() => null, (caught: unknown) => caught);
  return { error, records: env.store.linksOf(scope) };
}

describe('F2-FIX6 item 6: parcelas conferidas antes de gravar', () => {
  it.each([
    ['número repetido', [p(1, 5000), p(1, 5000)]],
    ['número pulado (1, 3)', [p(1, 5000), p(3, 5000)]],
    ['começa em 2', [p(2, 5000), p(3, 5000)]],
    ['data que não existe', [p(1, 5000, '2027-02-30'), p(2, 5000)]],
    ['data em outro formato', [p(1, 5000, '10/01/2027'), p(2, 5000)]],
    ['quantidade acima do limite (121)', Array.from({ length: 121 }, (_, index) => p(index + 1, index === 0 ? 10000 : 0))],
  ])('%s → SALES_INSTALLMENTS_INVALID (422) e nada gravado', async (_label, installments) => {
    const { error, records } = await attempt(installments);
    expect(error).toBeInstanceOf(SalesError);
    expect(error).toMatchObject({ code: 'SALES_INSTALLMENTS_INVALID' });
    expect(translateSalesError(error)).toMatchObject({ statusCode: 422, code: 'SALES_INSTALLMENTS_INVALID' });
    expect(records).toHaveLength(0);
  });

  it('soma diferente do total → SALES_INSTALLMENTS_MISMATCH (422)', async () => {
    const { error } = await attempt([p(1, 5000), p(2, 4000)]);
    expect(translateSalesError(error)).toMatchObject({ statusCode: 422, code: 'SALES_INSTALLMENTS_MISMATCH' });
  });

  it('parcelas fora de ordem mas completas (2, 1) passam e geram um título por parcela', async () => {
    const { error, records } = await attempt([p(2, 5000, '2027-02-10'), p(1, 5000)]);
    expect(error).toBeNull();
    expect(records).toHaveLength(2);
  });
});
