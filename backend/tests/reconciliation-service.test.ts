import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryReconciliationRepository, ReconciliationService, inMemoryReconciliationDeps, reconciliationStatementHooks } from '../api/src/banking/reconciliation/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { restrictedAccess } from './helpers/finance-ledger-service-contract.js';
import { reconActor, reconciliationServiceContract } from './helpers/reconciliation-service-contract.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ReconciliationHarness } from './helpers/reconciliation-service-contract.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-D4: serviço de conciliação sobre os repositórios em memória (app de teste), com o MESMO contrato do
 * Postgres (helpers/reconciliation-service-contract.ts), mais o gancho da importação (D1).
 */
describe('F3-D4: serviço de conciliação em memória', () => {
  const now = () => new Date('2027-04-20T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const events: Array<{ scope: FinanceScope; action: string; actorId: string }> = [];
  const audit = async (event: AuditEvent, _tx: unknown, actor: { actorId: string }) => {
    events.push({ scope: event.scope as FinanceScope, action: event.action, actorId: actor.actorId });
  };
  const ledgerService = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, audit }));
  const store = new InMemoryReconciliationRepository({ ledger, now });
  const service = new ReconciliationService(inMemoryReconciliationDeps({ store, ledgerRepository: ledger, ledger: ledgerService, audit, now }));
  const tenant = randomUUID();

  const harness: ReconciliationHarness = {
    service,
    ledgerService,
    ledger,
    setup,
    store,
    run: (_scope, work) => work('tx-memoria'),
    freshScope: async () => {
      const scope = { tenantId: tenant, companyId: randomUUID() };
      await setup.provisionDefaults(scope);
      return scope;
    },
    addParty: async (scope, document) => {
      const id = randomUUID();
      parties.add(scope, { id, kind: 'pj', documentKind: 'cnpj' });
      store.putParty(scope, { id, name: 'Acme Ltda', document });
      return id;
    },
    addTransaction: async (scope, input) => store.putTransaction(scope, {
      id: randomUUID(), bankAccountId: input.bankAccountId, postedOn: input.postedOn, amountCents: input.amountCents, description: input.description,
      counterpartyName: null, counterpartyDocument: input.counterpartyDocument ?? null, duplicateOf: input.duplicateOf ?? null,
    }),
    transactionStatus: async (scope, id) => (await store.lockTransactions('tx', scope, [id]))[0]!.status,
    auditActions: async (scope) => events.filter((event) => event.scope.tenantId === scope.tenantId && event.scope.companyId === scope.companyId).map((event) => event.action),
  };

  reconciliationServiceContract(() => harness);

  it('gancho da importação (D1): onNewTransactions roda a conciliação automática com os ids novos', async () => {
    const scope = await harness.freshScope();
    const account = await setup.saveBankAccount(null, scope, { name: 'Banco', kind: 'corrente', openingDate: '2027-01-01' }, 'u');
    const tarifas = (await setup.listCategories(null, scope, { kind: 'despesa' })).find((category) => category.name === 'Tarifas bancárias')!;
    const first = await harness.addTransaction(scope, { bankAccountId: account.id, postedOn: '2027-03-05', amountCents: -990, description: 'TARIFA DOC' });
    await service.createTitleAndReconcile('tx', reconActor, scope, { transactionId: first, categoryId: tarifas.id, description: 'Tarifa', learnRule: true, idempotencyKey: `k-${randomUUID()}` });
    const [rule] = await store.listRules('tx', scope);
    await store.updateRule('tx', scope, rule!.id, { action: 'conciliar_automatico', updatedBy: 'u' });
    const next = await harness.addTransaction(scope, { bankAccountId: account.id, postedOn: '2027-04-05', amountCents: -990, description: 'TARIFA DOC' });
    const hooks = reconciliationStatementHooks(service);
    await hooks.onNewTransactions!('tx', scope, [next]);
    expect(await harness.transactionStatus(scope, next)).toBe('conciliada');
    expect(events.at(-1)).toMatchObject({ action: 'reconciliation.auto', actorId: 'sistema:conciliacao' });
  });

  it('F3-FIX5: perfil que vê só algumas contas aprende a regra PRESA à conta da linha (não global); quem vê todas aprende regra global', async () => {
    const scope = await harness.freshScope();
    const account = await setup.saveBankAccount(null, scope, { name: 'Banco restrito', kind: 'corrente', openingDate: '2027-01-01' }, 'u');
    const tarifas = (await setup.listCategories(null, scope, { kind: 'despesa' })).find((category) => category.name === 'Tarifas bancárias')!;
    const restricted = { actorId: 'usuario-restrito', access: restrictedAccess([], [account.id]) };
    // Sem centro no escopo, o título vai sem centro: o perfil precisa do escopo de centro "todos".
    restricted.access.scopes = { costCenterIds: 'all', bankAccountIds: [account.id] };
    const first = await harness.addTransaction(scope, { bankAccountId: account.id, postedOn: '2027-03-05', amountCents: -990, description: 'TARIFA MANUTENCAO' });
    await service.createTitleAndReconcile('tx', restricted, scope, { transactionId: first, categoryId: tarifas.id, description: 'Tarifa', learnRule: true, idempotencyKey: `k-${randomUUID()}` });
    const [learned] = await store.listRules('tx', scope);
    expect(learned).toMatchObject({ matchText: 'tarifa manutencao', bankAccountId: account.id.toLowerCase(), action: 'sugerir' });

    const second = await harness.addTransaction(scope, { bankAccountId: account.id, postedOn: '2027-03-06', amountCents: -500, description: 'TARIFA EXTRATO' });
    await service.createTitleAndReconcile('tx', reconActor, scope, { transactionId: second, categoryId: tarifas.id, description: 'Tarifa', learnRule: true, idempotencyKey: `k-${randomUUID()}` });
    const global = (await store.listRules('tx', scope)).find((rule) => rule.matchText === 'tarifa extrato');
    expect(global).toMatchObject({ bankAccountId: null });
  });

  it('automático: com baixa já existente para o dinheiro, não cria título pela regra (fica para a pessoa)', async () => {
    const scope = await harness.freshScope();
    const account = await setup.saveBankAccount(null, scope, { name: 'Banco', kind: 'corrente', openingDate: '2027-01-01' }, 'u');
    const tarifas = (await setup.listCategories(null, scope, { kind: 'despesa' })).find((category) => category.name === 'Tarifas bancárias')!;
    const first = await harness.addTransaction(scope, { bankAccountId: account.id, postedOn: '2027-03-05', amountCents: -990, description: 'TARIFA DOC' });
    await service.createTitleAndReconcile('tx', reconActor, scope, { transactionId: first, categoryId: tarifas.id, description: 'Tarifa', learnRule: true, idempotencyKey: `k-${randomUUID()}` });
    const [rule] = await store.listRules('tx', scope);
    await store.updateRule('tx', scope, rule!.id, { action: 'conciliar_automatico', updatedBy: 'u' });
    // Alguém já baixou a tarifa à mão (título manual pago na conta), e a linha chega depois.
    await ledgerService.createDocument('tx', { actorId: 'u', access: 'system', via: 'api' }, scope, { direction: 'pagar', description: 'Tarifa paga à mão', competenceDate: '2027-04-05',
      origin: 'manual', ownerId: 'u', allocations: [{ categoryId: tarifas.id, amountCents: 990 }], installments: [{ dueDate: '2027-04-05', amountCents: 990 }],
      idempotencyKey: `t-${randomUUID()}`, settleNow: { paidOn: '2027-04-05', bankAccountId: account.id, method: 'debito_automatico' } });
    const next = await harness.addTransaction(scope, { bankAccountId: account.id, postedOn: '2027-04-05', amountCents: -990, description: 'TARIFA DOC' });
    expect(await service.autoReconcile('tx', scope, [next])).toEqual({ reconciled: 0 });
    expect((await service.suggestions('tx', scope, 'all', [next])).get(next)![0]!.kind).toBe('baixa_existente');
  });
});
