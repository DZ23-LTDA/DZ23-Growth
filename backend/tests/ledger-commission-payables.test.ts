import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCommissionPayables } from '../api/src/commissions/commission-payables.adapter.js';
import { LedgerCommissionPayables } from '../api/src/commissions/ledger-commission-payables.adapter.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { codeOf } from './helpers/finance-ledger-service-contract.js';

import type { CommissionPayableInput } from '../api/src/commissions/commission-payables.adapter.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-C2: o título a pagar do pagamento de comissão nasce no razão (LedgerCommissionPayables), com o
 * MESMO contrato da porta da F2 (CommissionPayablesPort): createForPayout → id da parcela; statusOf lê
 * a parcela travada; cancel só sem baixa (com baixa → 409 INSTALLMENT_HAS_SETTLEMENTS). F3-C3: os títulos
 * antigos foram copiados para o razão com o MESMO id, então o adaptador antigo (workspace_records) saiu:
 * id que não é parcela → null (o serviço recusa com COMMISSION_PAYOUT_PAYABLE_MISSING).
 */
describe('F3-C2: LedgerCommissionPayables (razão em memória)', () => {
  const now = () => new Date('2027-03-12T15:00:00Z');
  let setup: InMemoryFinanceSetupRepository;
  let ledger: InMemoryFinanceLedgerRepository;
  let service: FinanceLedgerService<unknown>;
  let legacy: InMemoryCommissionPayables;
  let payables: LedgerCommissionPayables<unknown>;
  let actions: string[];
  let scope: FinanceScope;

  const api: FinanceActor = { actorId: 'financeiro-1', access: 'system', via: 'api' };
  const tx = 'tx-memoria';

  function payout(over: Partial<CommissionPayableInput> = {}): CommissionPayableInput {
    return {
      payoutId: randomUUID(),
      salespersonId: randomUUID(),
      salespersonName: 'Lucas Vendedor',
      totalCents: 150_000,
      dueDate: '2027-04-05',
      periodFrom: '2027-03-01',
      periodTo: '2027-03-31',
      ownerId: 'user-lucas',
      actorId: 'gerente-1',
      ...over,
    };
  }

  beforeEach(async () => {
    setup = new InMemoryFinanceSetupRepository({ now });
    ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    actions = [];
    service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({
      ledger, setup, parties: new InMemoryFinancePartyReader(), now,
      audit: async (event) => {
        actions.push(event.action);
      },
    }));
    legacy = new InMemoryCommissionPayables();
    payables = new LedgerCommissionPayables({ ledger: service, repository: ledger, setup, provision: (_tx, target) => setup.provisionDefaults(target) });
    scope = { tenantId: randomUUID(), companyId: randomUUID() };
  });

  it('pagamento de comissão de 1500,00 vira título a pagar no razão: origem comissão, categoria Comissões, uma parcela no vencimento', async () => {
    const input = payout();
    const { recordId } = await payables.createForPayout(tx, scope, input);

    const [installment] = await ledger.lockInstallments(tx, scope, [recordId]);
    expect(installment).toMatchObject({ id: recordId, number: 1, dueDate: '2027-04-05', amountCents: 150_000, status: 'aberta', ownerId: 'user-lucas' });
    const aggregate = (await ledger.findDocument(tx, scope, installment!.documentId))!;
    expect(aggregate.document).toMatchObject({
      direction: 'pagar', origin: 'comissao', originRef: input.payoutId, totalCents: 150_000, installmentsCount: 1, ownerId: 'user-lucas',
      competenceDate: '2027-03-31', fineBp: 0, interestMonthlyBp: 0, createdBy: 'gerente-1',
    });
    expect(aggregate.document.description).toBe('Comissão de Lucas Vendedor · 01/03/2027 a 31/03/2027');
    const comissoes = await setup.categoryBySystemKey(tx, scope, 'comissoes');
    expect(aggregate.allocations).toEqual([expect.objectContaining({ categoryId: comissoes.id, costCenterId: null, amountCents: 150_000 })]);
    // Competência lançada no razão (despesa negativa de 1500,00) e trilha na transação.
    const entries = await ledger.listEntries(tx, scope, { documentId: aggregate.document.id });
    expect(entries.filter((row) => row.basis === 'competencia').reduce((sum, row) => sum + row.amountCents, 0)).toBe(-150_000);
    expect(actions).toContain('finance.document.create');
    expect(legacy.records()).toHaveLength(0);
  });

  it('o mesmo pagamento duas vezes devolve o mesmo título (chave do pagamento)', async () => {
    const input = payout();
    const first = await payables.createForPayout(tx, scope, input);
    const second = await payables.createForPayout(tx, scope, input);
    expect(second.recordId).toBe(first.recordId);
    const titles = await ledger.listTitles(tx, scope, { origin: 'comissao' }, { costCenterIds: 'all', bankAccountIds: 'all' });
    expect(titles.total).toBe(1);
  });

  it('o título fica travado: o Financeiro não muda valor, rateio nem cancela; a baixa é livre', async () => {
    const { recordId } = await payables.createForPayout(tx, scope, payout());
    const [installment] = await ledger.lockInstallments(tx, scope, [recordId]);
    expect(await codeOf(service.cancelInstallments(tx, api, scope, { installmentIds: [recordId], reason: 'pelo financeiro' }))).toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
    const outra = await setup.categoryBySystemKey(tx, scope, 'tarifas');
    expect(await codeOf(service.updateDocument(tx, api, scope, installment!.documentId, { allocations: [{ categoryId: outra.id, amountCents: 150_000 }] })))
      .toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
    expect(await codeOf(service.reschedule(tx, api, scope, { installmentId: recordId, dueDate: '2027-05-05', reason: 'adiar' }))).toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
  });

  it('statusOf lê a parcela: aberta → parcial → paga; estorno volta para parcial', async () => {
    const { recordId } = await payables.createForPayout(tx, scope, payout());
    const caixa = (await setup.listBankAccounts(tx, scope)).find((account) => account.isDefault)!;
    expect(await payables.statusOf(tx, scope, recordId)).toBe('aberta');

    await service.settle(tx, api, scope, { installmentId: recordId, paidOn: '2027-03-12', bankAccountId: caixa.id, method: 'pix', principalCents: 50_000,
      fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `parcial-${randomUUID()}` });
    expect(await payables.statusOf(tx, scope, recordId)).toBe('parcial');
    const rest = await service.settle(tx, api, scope, { installmentId: recordId, paidOn: '2027-03-12', bankAccountId: caixa.id, method: 'pix',
      fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `resto-${randomUUID()}` });
    expect(await payables.statusOf(tx, scope, recordId)).toBe('paga');
    await service.reverseSettlement(tx, api, scope, { settlementId: rest.settlement.id, reason: 'pago em duplicidade', idempotencyKey: `estorno-${randomUUID()}` });
    expect(await payables.statusOf(tx, scope, recordId)).toBe('parcial');
  });

  it('cancelar o pagamento sem baixa cancela o título (situação cancelada, competência estornada)', async () => {
    const { recordId } = await payables.createForPayout(tx, scope, payout());
    await payables.cancel(tx, scope, recordId, { reason: 'período errado', actorId: 'gerente-1' });

    expect(await payables.statusOf(tx, scope, recordId)).toBe('cancelada');
    const [installment] = await ledger.lockInstallments(tx, scope, [recordId]);
    expect(installment).toMatchObject({ status: 'cancelada', cancelReason: 'Pagamento de comissão cancelado: período errado' });
    const aggregate = (await ledger.findDocument(tx, scope, installment!.documentId))!;
    expect(aggregate.document.status).toBe('cancelado');
    const entries = await ledger.listEntries(tx, scope, { documentId: aggregate.document.id });
    expect(entries.filter((row) => row.basis === 'competencia').reduce((sum, row) => sum + row.amountCents, 0)).toBe(0);
    expect(actions).toContain('finance.installment.cancel');
  });

  it('cancelar com baixa → 409 INSTALLMENT_HAS_SETTLEMENTS e nada muda', async () => {
    const { recordId } = await payables.createForPayout(tx, scope, payout());
    const caixa = (await setup.listBankAccounts(tx, scope)).find((account) => account.isDefault)!;
    await service.settle(tx, api, scope, { installmentId: recordId, paidOn: '2027-03-12', bankAccountId: caixa.id, method: 'pix', principalCents: 10_000,
      fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `parcial-${randomUUID()}` });

    const error = await payables.cancel(tx, scope, recordId, { reason: 'desistiu', actorId: 'gerente-1' }).then(() => null, (caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'INSTALLMENT_HAS_SETTLEMENTS', statusCode: 409 });
    expect((error as Error).message).toContain('Estorne o pagamento no Financeiro');
    expect(await payables.statusOf(tx, scope, recordId)).toBe('parcial');
  });

  it('empresa sem os padrões do financeiro: cria os padrões e lança (categoria Comissões existe depois)', async () => {
    const fresh = { tenantId: randomUUID(), companyId: randomUUID() };
    const { recordId } = await payables.createForPayout(tx, fresh, payout());
    expect(await payables.statusOf(tx, fresh, recordId)).toBe('aberta');
    expect((await setup.categoryBySystemKey(tx, fresh, 'comissoes')).systemKey).toBe('comissoes');
  });

  it('F3-C3: o adaptador antigo não é mais consultado (legado migrado com o mesmo id): id que não é parcela → null e cancelar não mexe nele', async () => {
    const old = await legacy.createForPayout(tx, scope, payout());
    // Mesmo que alguém ainda passe um adaptador antigo nas dependências, ele é ignorado.
    const deps = { ledger: service, repository: ledger, setup, provision: (_tx: unknown, target: FinanceScope) => setup.provisionDefaults(target), legacy };
    const withOld = new LedgerCommissionPayables<unknown>(deps);
    expect(await withOld.statusOf(tx, scope, old.recordId)).toBeNull();
    await withOld.cancel(tx, scope, old.recordId, { reason: 'antigo', actorId: 'gerente-1' });
    expect(legacy.records()).toEqual([expect.objectContaining({ id: old.recordId, status: 'aberta' })]);
    expect(await payables.statusOf(tx, scope, randomUUID())).toBeNull();
    expect(await payables.statusOf(tx, scope, 'nao-e-uuid')).toBeNull();
  });

  it('parcela de outra empresa não é vista (escopo do razão)', async () => {
    const { recordId } = await payables.createForPayout(tx, scope, payout());
    const other = { tenantId: scope.tenantId, companyId: randomUUID() };
    const strict = new LedgerCommissionPayables({ ledger: service, repository: ledger, setup, provision: (_tx, target) => setup.provisionDefaults(target) });
    expect(await strict.statusOf(tx, other, recordId)).toBeNull();
  });
});
