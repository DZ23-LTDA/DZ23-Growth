import { describe, expect, it } from 'vitest';

import { suggest } from '../api/src/banking/reconciliation/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { FinanceTitlesService, inMemoryFinanceTitlesBackend } from '../api/src/finance/ledger/titles.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { InMemoryFinanceAttachmentStore } from '../api/src/plugins/finance-titles.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * F3-FIX10 item 7 (pendências de backend das telas I1/I2/I3):
 *   - GET /api/finance/titles devolve `originRef` por linha (o selo "Veio da Venda nº 123" da lista vira link).
 */
const SCOPE = { tenantId: 'inquilino-fix10', companyId: 'empresa-fix10' };
const NOW = new Date('2026-12-10T15:00:00.000Z');
const OWNER: EffectiveAccess = { profileId: 'preset:dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const SALE_REF = '5f0d0d1e-0000-4000-8000-000000000123';

describe('F3-FIX10: lista de títulos com originRef por linha', () => {
  it('título da venda traz originRef (a referência da venda) na LISTA; título manual traz null', async () => {
    const setup = new InMemoryFinanceSetupRepository({ now: () => NOW });
    await setup.provisionDefaults(SCOPE);
    const parties = new InMemoryFinancePartyReader();
    const backend = inMemoryFinanceTitlesBackend({ setup, parties, now: () => NOW });
    const ledger = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger: backend.ledger, setup, parties, now: () => NOW, audit: async () => undefined }));
    const base = {
      direction: 'receber' as const, competenceDate: '2026-12-10', ownerId: 'vendedor-1', fineBp: 0, interestMonthlyBp: 0,
      allocations: [{ categoryId: defaultCategoryId(SCOPE, 'vendas_produtos'), amountCents: 10_000 }], installments: [{ dueDate: '2026-12-20', amountCents: 10_000 }],
    };
    await ledger.createDocument(undefined, { actorId: 'vendas', access: 'system', via: 'venda' }, SCOPE,
      { ...base, description: 'Venda nº 123', origin: 'venda', originRef: SALE_REF, documentNumber: '123', idempotencyKey: 'fix10-venda-123' });
    await ledger.createDocument(undefined, { actorId: 'dono', access: 'system', via: 'api' }, SCOPE,
      { ...base, description: 'Serviço avulso', origin: 'manual', idempotencyKey: 'fix10-manual-1' });

    const titles = new FinanceTitlesService({ backend, attachments: new InMemoryFinanceAttachmentStore(), charges: null, now: () => NOW });
    const list = await titles.list({ scope: SCOPE, actorId: 'dono', access: OWNER, audit: async () => undefined }, { direction: 'receber' });
    const byDescription = Object.fromEntries(list.items.map((item) => [item.description, item]));
    expect(byDescription['Venda nº 123']).toMatchObject({ origin: 'venda', originRef: SALE_REF, documentNumber: '123' });
    expect(byDescription['Serviço avulso']).toMatchObject({ origin: 'manual', originRef: null });
  });
});

describe('F3-FIX10: sugestão "baixa que já existe" com a origem em CAMPO (não só no texto)', () => {
  const line = { id: 'l1', bankAccountId: 'conta-1', postedOn: '2027-03-11', amountCents: -349, description: 'TARIFA COBRANCA', counterpartyName: null,
    counterpartyDocument: null, status: 'pendente' as const, duplicateOf: null, twinId: null };
  const candidate = (documentOrigin: 'cobranca' | 'venda', source: 'cobranca' | 'manual') => ({
    settlementId: `s-${documentOrigin}`, installmentId: 'i1', documentId: `d-${documentOrigin}`, direction: 'pagar' as const, bankAccountId: 'conta-1', paidOn: '2027-03-10',
    totalCents: 349, source, partyId: null, description: 'Tarifa do provedor de cobrança', documentOrigin, ownerId: 'x', expectedBankAccountId: null, costCenterIds: [],
  });

  it('tarifa do provedor: origin { source: cobranca, documentOrigin: cobranca, providerFee: true, paidOn, documentId }', () => {
    const [first] = suggest(line as never, { settlements: [candidate('cobranca', 'cobranca')], installments: [], transfers: [] } as never, []);
    expect(first).toMatchObject({ kind: 'baixa_existente', origin: { source: 'cobranca', documentOrigin: 'cobranca', providerFee: true, paidOn: '2027-03-10', documentId: 'd-cobranca' } });
  });

  it('baixa manual de um título da venda: providerFee false, origem do título venda', () => {
    const [first] = suggest(line as never, { settlements: [candidate('venda', 'manual')], installments: [], transfers: [] } as never, []);
    expect(first).toMatchObject({ kind: 'baixa_existente', origin: { source: 'manual', documentOrigin: 'venda', providerFee: false } });
  });
});