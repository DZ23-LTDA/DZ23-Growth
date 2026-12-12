import { randomUUID } from 'node:crypto';

import { InMemoryAccountingEventStore } from '../../api/src/accounting-events/index.js';
import { InMemoryFinanceLedgerRepository } from '../../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, LedgerBankAccountProbe, inMemoryFinanceLedgerDeps } from '../../api/src/finance/ledger/ledger.service.js';
import { FinanceReturnService } from '../../api/src/finance/returns/return.service.js';
import { InMemoryFinanceSetupRepository, defaultBankAccountId, defaultCategoryId } from '../../api/src/finance/setup/index.js';
import { FinanceWithholdingService } from '../../api/src/finance/withholding/index.js';

import type { AuditEvent } from '../../api/src/audit-trail/index.js';
import type { FinanceActor } from '../../api/src/finance/ledger/ledger.service.js';
import type { FiscalTitleResolver } from '../../api/src/finance/returns/return.service.js';
import type { FinanceScope } from '../../api/src/finance/setup/index.js';

/*
 * F4-H4: o financeiro da F3 em memória (cadastros, razão, eventos contábeis e trilha) com as portas do contrato F3↔F4
 * (retenção e devolução). Dados SINTETICOS.
 */
export const SALE_ACTOR: FinanceActor = { actorId: 'sistema:venda-SINTETICO', access: 'system', via: 'venda' };
export const API_ACTOR: FinanceActor = { actorId: 'pessoa-SINTETICO', access: 'system', via: 'api' };

export function fiscalFinanceFixture(options: { titles?: FiscalTitleResolver<unknown> } = {}) {
  const now = () => new Date('2026-12-20T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledgerRepository = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const events = new InMemoryAccountingEventStore();
  const audit: Array<{ action: string; scope: FinanceScope }> = [];
  const ledger = new FinanceLedgerService(inMemoryFinanceLedgerDeps({
    ledger: ledgerRepository, setup, parties, now, events,
    audit: async (event: AuditEvent) => { audit.push({ action: event.action, scope: event.scope as FinanceScope }); },
  }));
  const titleMap = new Map<string, string[]>();
  const titles: FiscalTitleResolver<unknown> = options.titles ?? {
    async titlesOf(_tx, scope, fiscalDocumentId) {
      return titleMap.get(`${scope.companyId}:${fiscalDocumentId.toLowerCase()}`) ?? [];
    },
  };
  const withholding = new FinanceWithholdingService({ ledger, repository: ledgerRepository });
  const returns = new FinanceReturnService({ ledger, repository: ledgerRepository, setup, titles });
  const probe = new LedgerBankAccountProbe(ledgerRepository);

  async function freshScope(): Promise<FinanceScope> {
    const scope = { tenantId: randomUUID(), companyId: randomUUID() };
    await setup.provisionDefaults(scope);
    return scope;
  }

  /** Título a receber da venda (rateio em "Prestação de serviços"), com parcelas do valor pedido. */
  async function saleTitle(scope: FinanceScope, input: { installments: number[]; partyId?: string; competenceDate?: string; saleId?: string }) {
    const saleId = input.saleId ?? randomUUID();
    const total = input.installments.reduce((sum, value) => sum + value, 0);
    const view = await ledger.createDocument(undefined, SALE_ACTOR, scope, {
      direction: 'receber', description: 'Venda SINTETICO', competenceDate: input.competenceDate ?? '2026-12-20', origin: 'venda', originRef: saleId,
      ownerId: 'pessoa-SINTETICO', ...(input.partyId ? { partyId: input.partyId } : {}),
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: total }],
      installments: input.installments.map((amountCents, index) => ({ dueDate: `2027-0${index + 1}-10`, amountCents })),
      idempotencyKey: `venda-SINTETICO-${saleId}`,
    });
    return { document: view.document, installments: view.installments, saleId };
  }

  /** Baixa com caixa na conta padrão ("Caixa da empresa"). */
  async function settle(scope: FinanceScope, installmentId: string, input: { principalCents: number; discountCents?: number; paidOn?: string; key?: string }) {
    return ledger.settle(undefined, API_ACTOR, scope, {
      installmentId, paidOn: input.paidOn ?? '2026-12-20', bankAccountId: defaultBankAccountId(scope), method: 'pix',
      principalCents: input.principalCents, fineCents: 0, interestCents: 0, discountCents: input.discountCents ?? 0, source: 'manual',
      idempotencyKey: input.key ?? `baixa-SINTETICO-${randomUUID()}`,
    });
  }

  function linkTitles(scope: FinanceScope, fiscalDocumentId: string, documentIds: string[]): void {
    titleMap.set(`${scope.companyId}:${fiscalDocumentId.toLowerCase()}`, documentIds);
  }

  async function installment(scope: FinanceScope, id: string) {
    const [row] = await ledgerRepository.readInstallments(undefined, scope, [id]);
    return row!;
  }

  async function entries(scope: FinanceScope, documentId: string) {
    return ledgerRepository.listEntries(undefined, scope, { documentId });
  }

  return { now, setup, ledgerRepository, parties, events, audit, ledger, withholding, returns, probe, freshScope, saleTitle, settle, linkTitles, installment, entries };
}

export type FiscalFinanceFixture = ReturnType<typeof fiscalFinanceFixture>;
