import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';

import { BillingGenerationGate, InMemoryGenerationPauses } from '../api/src/billing/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { RecurrencesService, inMemoryRecurrencesBackend } from '../api/src/finance/recurrences/recurrences.service.js';
import { InMemoryFinanceSetupRepository, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { MandateChargesScheduler } from '../api/src/payments/mandates/index.js';
import { InMemoryContractNotices, inMemoryAdjustmentLocks } from '../api/src/recurring-contracts/adjustment.service.js';
import { InMemoryBillingParties, InMemoryBillingRuns, RecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import { InMemoryHandCharges } from '../api/src/recurring-contracts/hand-charge.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { DIA, HORA, segBilling } from './helpers/billing-stripe-events.js';
import { buildSchedulerStores, FakePixAutomatico, fakeMandateRouter, MANDATE_NOW, MANDATE_SCOPE, MANDATE_SECRET } from './helpers/pix-mandates-fixtures.js';

import type { ContractBillingSaleInput } from '../api/src/recurring-contracts/billing.job.js';
import type { ContractInput, InMemoryContractsTransaction } from '../api/src/recurring-contracts/index.js';

/*
 * Rotinas agendadas e assinatura: sem assinatura nenhuma venda, título ou cobrança nova nasce sozinha; na volta, o que ficou
 * para trás só sai com a confirmação do dono. O que vence depois da volta segue normal.
 */
const scope = { tenantId: 'tenant-pausa', companyId: 'empresa-pausa' };
const at = (date: string) => new Date(`${date}T15:00:00.000Z`);

function porta() {
  const licenca: { allowed: boolean; endsAt?: string; waitingUntil?: string } = { allowed: true };
  const pauses = new InMemoryGenerationPauses();
  const gate = new BillingGenerationGate({ licenses: { generationAccess: async () => ({ ...licenca }) }, pauses });
  return { licenca, pauses, gate };
}
const avisos = (pauses: InMemoryGenerationPauses) => pauses.notices.map((item) => item.kind);

describe('contratos recorrentes', () => {
  function montar() {
    const p = porta();
    const store = inMemoryContractsStore();
    const sales: ContractBillingSaleInput[] = [];
    const job = new RecurringBillingJob<InMemoryContractsTransaction>({
      store, locks: inMemoryAdjustmentLocks, notices: new InMemoryContractNotices(), runs: new InMemoryBillingRuns(), parties: new InMemoryBillingParties(),
      sales: { createSale: async (_tx, _scope, input) => { sales.push(input); return { id: randomUUID(), number: sales.length, totalCents: input.amountCents }; } },
      indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }),
      handCharges: new InMemoryHandCharges(), companies: { list: async () => [scope] },
      lease: { run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }) },
      audit: async () => undefined, generation: p.gate,
    });
    const contrato = (number: number, dia = 10) => store.transaction(scope, (tx) => store.repository.create(tx, scope, {
      number, partyId: '00000000-0000-4000-8000-0000000000a1', status: 'ativo', ownerId: 'dona',
      items: [{ itemId: '00000000-0000-4000-8000-0000000000b1', description: 'Plano mensal', quantity: '1', unitPriceCents: 100_000 }],
      billing: { frequency: 'mensal', dayOfMonth: dia, startDate: `2027-01-${dia}`, end: { mode: 'sem_fim' }, paymentMethod: 'pix', generateDaysBefore: 0, installmentsPerBilling: 1 },
      adjustment: null, nextBillingDate: `2027-01-${dia}`, activatedAt: '2027-01-01T12:00:00.000Z',
    } as ContractInput, 'dona'));
    return { ...p, sales, job, contrato };
  }
  const meses = (sales: ContractBillingSaleInput[]) => sales.map((item) => item.competence);

  it('sem assinatura não gera venda; na volta fica retida até o dono confirmar aquele contrato', async () => {
    const f = montar();
    const [a, b] = [await f.contrato(1), await f.contrato(2)];
    await f.job.run({ now: at('2027-01-10') });
    expect(meses(f.sales)).toEqual(['2027-01', '2027-01']);

    f.licenca.allowed = false;
    await f.job.run({ now: at('2027-02-10') });
    await f.job.run({ now: at('2027-03-10') });
    expect(f.sales).toHaveLength(2);
    expect(avisos(f.pauses)).toEqual(['parou']); // um aviso só, por mais rodadas que passem

    f.licenca.allowed = true;
    const volta = await f.job.run({ now: at('2027-03-12') });
    expect(volta.companies[0]).toMatchObject({ generated: 0, failures: 0 });
    expect(avisos(f.pauses)).toEqual(['parou', 'voltou']);

    f.pauses.items = [a, b].map((item) => ({ kind: 'contrato' as const, id: item.id, label: `Contrato nº ${item.number}`, dueDate: '2027-02-10', generationDate: '2027-02-10' }));
    expect((await f.gate.list(scope, '2027-03-12')).items).toHaveLength(2);
    const outro = randomUUID();
    const depois = await f.gate.confirm(scope, { now: at('2027-03-12'), today: '2027-03-12', actorId: 'dona', items: [{ kind: 'contrato', id: a.id.toUpperCase() }, { kind: 'contrato', id: outro }] });
    expect(depois?.confirmed.map((item) => item.id)).toEqual([a.id]);
    expect(depois?.items.map((item) => item.id)).toEqual([b.id]);
    await f.job.run({ now: at('2027-03-12') });
    expect(f.sales.slice(2).map((item) => [item.contract.id, item.competence])).toEqual([[a.id, '2027-02'], [a.id, '2027-03']]);

    // Quem não decidiu continua sendo lembrado, uma vez por mês.
    await f.job.run({ now: at('2027-04-01') });
    await f.job.run({ now: at('2027-04-02') });
    expect(avisos(f.pauses)).toEqual(['parou', 'voltou', 'pendente']);
  });

  it('entre o fim do período e o aviso do pagamento não gera, mas também não retém: sai assim que o pagamento chega', async () => {
    const f = montar();
    await f.contrato(1);
    Object.assign(f.licenca, { allowed: false, waitingUntil: '2027-01-11T12:00:00.000Z' });
    expect((await f.job.run({ now: at('2027-01-10') })).companies[0]).toMatchObject({ generated: 0, failures: 0 });
    expect([f.sales, f.pauses.pauses, f.pauses.notices]).toEqual([[], [], []]);
    expect(await f.gate.confirm(scope, { now: at('2027-01-10'), today: '2027-01-10', actorId: 'dona', items: [] })).toBeUndefined();
    Object.assign(f.licenca, { allowed: true, waitingUntil: undefined });
    await f.job.run({ now: at('2027-01-10') });
    expect(meses(f.sales)).toEqual(['2027-01']);
    expect(avisos(f.pauses)).toEqual([]);
  });

  it('passada a folga sem pagamento, para como sempre; pausa já aberta não é encerrada pela folga', async () => {
    const f = montar();
    await f.contrato(1);
    f.licenca.allowed = false;
    await f.job.run({ now: at('2027-01-12') });
    expect([f.pauses.pauses.length, avisos(f.pauses)]).toEqual([1, ['parou']]);
    f.licenca.waitingUntil = '2027-02-11T12:00:00.000Z';
    await f.job.run({ now: at('2027-02-10') });
    expect([f.sales, f.pauses.pauses.length, f.pauses.pauses[0]!.resumedAt]).toEqual([[], 1, null]);
  });

  it('contrato que vence depois da volta e contrato novo seguem normais', async () => {
    const f = montar();
    await f.contrato(1, 20);
    f.licenca.allowed = false;
    await f.job.run({ now: at('2027-01-05') });
    f.licenca.allowed = true;
    await f.job.run({ now: at('2027-01-15') });
    await f.job.run({ now: at('2027-01-20') });
    expect(meses(f.sales)).toEqual(['2027-01']);
    expect((await f.gate.begin(scope, { now: at('2027-01-20'), today: '2027-01-20' }))
      .blocks({ kind: 'contrato', id: randomUUID(), generationDate: '2027-01-02', createdAt: '2027-01-18T10:00:00.000Z' })).toBe(false);
  });

  it('na tolerância tudo segue normal e o dono é avisado antes; sem nada para gerar, não há aviso', async () => {
    const f = montar();
    await f.contrato(1);
    f.licenca.endsAt = '2027-01-15T00:00:00.000Z';
    await f.job.run({ now: at('2027-01-10') });
    await f.job.run({ now: at('2027-01-11') });
    expect(meses(f.sales)).toEqual(['2027-01']);
    expect(avisos(f.pauses)).toEqual(['vai_parar']);
    expect(f.pauses.notices[0]!.message).toContain('15/01/2027');

    const vazia = porta();
    vazia.pauses.sources = false;
    vazia.licenca.allowed = false;
    await vazia.gate.begin(scope, { now: at('2027-01-10'), today: '2027-01-10' });
    expect([vazia.pauses.notices, vazia.pauses.pauses]).toEqual([[], []]);
  });

  it('se a assinatura não puder ser lida, nada é gerado e a empresa aparece com falha', async () => {
    const f = montar();
    await f.contrato(1);
    f.gate.begin = async () => { throw Object.assign(new Error('x'), { code: 'BANCO_FORA' }); };
    expect((await f.job.run({ now: at('2027-01-10') })).companies[0]).toMatchObject({ generated: 0, failures: 1 });
    expect(f.sales).toEqual([]);
  });
});

describe('lançamentos recorrentes', () => {
  it('sem assinatura não gera título; na volta só o confirmado', async () => {
    const p = porta();
    let clock = at('2027-01-01');
    const now = () => clock;
    const setup = new InMemoryFinanceSetupRepository({ now });
    const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    await setup.provisionDefaults(scope);
    const service = new RecurrencesService({ backend: inMemoryRecurrencesBackend({ setup, ledger, parties: new InMemoryFinancePartyReader(), now }), now });
    const { recurrence } = await service.create({
      scope, actorId: 'dona', audit: async () => undefined,
      access: { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } },
    }, {
      idempotencyKey: 'aluguel-pausa-0001', direction: 'pagar', description: 'Aluguel da loja', frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-01',
      end: { mode: 'sem_fim' }, template: { allocations: [{ categoryId: defaultCategoryId(scope, 'aluguel'), amountCents: 250_000 }] },
    });
    const rodar = (date: string) => { clock = at(date); return service.generateDue(scope, { now: clock, audit: async () => undefined, generation: p.gate }); };
    p.licenca.allowed = false;
    expect(await rodar('2027-02-10')).toMatchObject({ processed: 0, failed: 0 });
    p.licenca.allowed = true;
    expect(await rodar('2027-02-11')).toMatchObject({ processed: 0, failed: 0 });
    p.pauses.pauses[0]!.confirmedItems.push(`recorrencia:${recurrence.id}`);
    expect(await rodar('2027-02-11')).toMatchObject({ processed: 2, failed: 0 });
  });
});

describe('a assinatura que a rotina lê', () => {
  it('na tolerância e no teste grátis tem acesso com data para acabar; cancelada, não tem', async () => {
    const now = new Date();
    const fim = new Date(now.getTime() + 3 * DIA).toISOString();
    const ler = (options: Parameters<typeof segBilling>[0]) => {
      const { billing, subscription } = segBilling(options);
      return billing.licenses.generationAccess({ tenantId: subscription.tenantId, companyId: subscription.companyId, now });
    };
    expect(await ler({})).toEqual({ allowed: true });
    expect(await ler({ status: 'past_due', extra: { gracePeriodEndsAt: fim } })).toEqual({ allowed: true, endsAt: fim });
    expect(await ler({ status: 'trialing', extra: { trialEndsAt: fim } })).toEqual({ allowed: true, endsAt: fim });
    expect(await ler({ extra: { cancelAtPeriodEnd: true, currentPeriodEnd: fim } })).toEqual({ allowed: true, endsAt: fim });
    for (const options of [{ status: 'canceled' as const }, { semAssinatura: true }, { status: 'past_due' as const, extra: { gracePeriodEndsAt: new Date(now.getTime() - DIA).toISOString() } }]) {
      expect(await ler(options)).toEqual({ allowed: false });
    }
  });
});

describe('folga entre o fim do período e o aviso do pagamento', () => {
  it('24 horas, só para quem ainda pode estar com o pagamento a caminho', async () => {
    const now = new Date();
    const ha = (horas: number) => new Date(now.getTime() - horas * HORA).toISOString();
    const ler = (options: Parameters<typeof segBilling>[0]) => {
      const { billing, subscription } = segBilling(options);
      return billing.licenses.generationAccess({ tenantId: subscription.tenantId, companyId: subscription.companyId, now });
    };
    const ate = (horas: number) => new Date(now.getTime() + horas * HORA).toISOString();
    expect(await ler({ extra: { currentPeriodEnd: ha(1) } })).toEqual({ allowed: false, waitingUntil: ate(23) });
    expect(await ler({ status: 'trialing', extra: { trialEndsAt: ha(2) } })).toEqual({ allowed: false, waitingUntil: ate(22) });
    const semFolga: Array<Parameters<typeof segBilling>[0]> = [
      { extra: { currentPeriodEnd: ha(25) } },
      { status: 'trialing', extra: { trialEndsAt: ha(25) } },
      { extra: { currentPeriodEnd: ha(1), cancelAtPeriodEnd: true } },
      { extra: { currentPeriodEnd: ha(1), paymentReversedAt: ha(3) } },
      { status: 'canceled', extra: { currentPeriodEnd: ha(1) } },
      { status: 'paused', extra: { currentPeriodEnd: ha(1) } },
      { status: 'past_due', extra: { currentPeriodEnd: ha(1), gracePeriodEndsAt: ha(1) } },
    ];
    for (const options of semFolga) expect(await ler(options), JSON.stringify(options)).toEqual({ allowed: false });
  });
});

describe('prazo do Pix Automático retido', () => {
  const pix = (id: string, dueDate: string) => ({ kind: 'pix_automatico' as const, id, label: `Pix Automático do contrato nº ${id}`, dueDate, generationDate: '2027-01-01' });

  it('a lista diz até que dia vale confirmar, e o dono recebe um aviso por prazo, nos últimos dias', async () => {
    const p = porta();
    p.licenca.allowed = false;
    await p.gate.begin(scope, { now: at('2027-01-02'), today: '2027-01-02' });
    p.licenca.allowed = true;
    p.pauses.items = [pix('1', '2027-01-10'), pix('2', '2027-01-10'), pix('3', '2027-01-12')];
    await p.gate.begin(scope, { now: at('2027-01-03'), today: '2027-01-03' });
    expect((await p.gate.list(scope, '2027-01-03')).items.map((item) => item.confirmBy)).toEqual(['2027-01-07', '2027-01-07', '2027-01-09']);
    expect(avisos(p.pauses)).toEqual(['parou', 'voltou']); // ainda há tempo

    for (const dia of ['2027-01-04', '2027-01-05']) await p.gate.begin(scope, { now: at(dia), today: dia });
    const prazo = p.pauses.notices.filter((item) => item.kind === 'pix_prazo');
    expect(prazo).toHaveLength(1);
    expect(prazo[0]!.message).toMatch(/07\/01\/2027.*contrato nº 1.*contrato nº 2/u);
    expect(prazo[0]!.message).not.toContain('contrato nº 3');
  });

  it('com a empresa ainda parada também avisa; o confirmado não gera aviso; contrato não tem prazo', async () => {
    const p = porta();
    p.licenca.allowed = false;
    p.pauses.items = [pix('1', '2027-01-06'), { kind: 'contrato', id: 'c', label: 'Contrato nº 9', dueDate: '2027-01-05', generationDate: '2027-01-01' }];
    await p.gate.begin(scope, { now: at('2027-01-02'), today: '2027-01-02' });
    expect(avisos(p.pauses)).toEqual(['parou', 'pix_prazo']);
    expect((await p.gate.list(scope, '2027-01-02')).items.map((item) => item.confirmBy)).toEqual(['2027-01-03', undefined]);

    const q = porta();
    q.licenca.allowed = false;
    await q.gate.begin(scope, { now: at('2027-01-02'), today: '2027-01-02' });
    q.licenca.allowed = true;
    await q.gate.begin(scope, { now: at('2027-01-02'), today: '2027-01-02' });
    q.pauses.items = [pix('1', '2027-01-06')];
    q.pauses.pauses[0]!.confirmedItems.push('pix_automatico:1');
    await q.gate.begin(scope, { now: at('2027-01-02'), today: '2027-01-02' });
    expect(avisos(q.pauses)).toEqual(['parou', 'voltou']);
  });
});

describe('a lista e a confirmação pela API', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
  afterEach(async () => { await context?.close(); context = undefined; });
  const contrato = randomUUID();

  /** Quem cuida da assinatura: dono-1 com o papel de dono no vínculo e no acesso (o ajudante comum só dá papel de gerente). */
  async function comoDono(app: NonNullable<typeof context>['app'], pedido: { method: 'GET' | 'POST'; url: string; payload?: Record<string, unknown> }) {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      tenantId: ACCESS_TEST_TENANT, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [{ companyId: ACCESS_TEST_COMPANY, tenantId: ACCESS_TEST_TENANT }],
    }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('dono-1').setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    return app.inject({ ...pedido, headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID() } });
  }
  function membros() {
    const data = accessTestMemberData();
    const promover = <T extends { actorId: string }>(item: T) => (item.actorId === 'dono-1' ? { ...item, role: 'tenant_owner' } : item);
    return { ...data, membershipFallbackData: { tenantMemberships: data.membershipFallbackData.tenantMemberships.map(promover), companyMemberships: data.membershipFallbackData.companyMemberships.map(promover) } };
  }

  async function abrir(options: Parameters<typeof segBilling>[0], pauses = new InMemoryGenerationPauses()) {
    if (pauses.pauses.length === 0) {
      await pauses.open(scope, new Date(Date.now() - 5 * DIA));
      pauses.items = [{ kind: 'contrato', id: contrato, label: 'Contrato nº 7', dueDate: '2020-01-10', generationDate: '2020-01-10' }];
    }
    context = await buildTestApp({}, { billing: segBilling(options).billing, licenseGate: { generationPauses: pauses }, ...membros() });
    await context.app.ready();
    return { app: context.app, pauses };
  }
  const url = '/api/billing/paused-generation';
  const confirmar = { method: 'POST' as const, url: `${url}/confirm`, payload: { items: [{ kind: 'contrato', id: contrato }] } };

  it('sem assinatura o dono vê o que parou, mas não consegue mandar gerar; com ela, confirma uma vez', async () => {
    const parada = await abrir({ status: 'canceled' });
    const lista = await comoDono(parada.app, { method: 'GET', url });
    expect([lista.statusCode, (lista.json() as { data: unknown }).data]).toMatchObject([200, { paused: true, items: [{ id: contrato, label: 'Contrato nº 7' }] }]);
    expect((await comoDono(parada.app, confirmar)).statusCode).toBe(402);
    expect(parada.pauses.pauses[0]!.confirmedItems).toEqual([]);
    await context?.close();

    const { app, pauses } = await abrir({}, parada.pauses);
    for (const payload of [{ items: [] }, { items: [{ kind: 'outro', id: contrato }] }, { items: [{ kind: 'contrato', id: 'x' }] }, {}]) {
      expect((await comoDono(app, { ...confirmar, payload })).statusCode, JSON.stringify(payload)).toBe(400);
    }
    const feito = await comoDono(app, confirmar);
    expect([feito.statusCode, (feito.json() as { data: unknown }).data]).toMatchObject([200, { paused: false, items: [] }]);
    expect(pauses.pauses[0]!.confirmedItems).toEqual([`contrato:${contrato}`]);
    await comoDono(app, confirmar);
    expect(pauses.pauses[0]!.confirmedItems).toHaveLength(1);
  });

  it('quem não cuida da assinatura não vê nem confirma', async () => {
    const { app, pauses } = await abrir({});
    for (const pedido of [{ method: 'GET' as const, url }, confirmar]) {
      const response = await sendAs(app, 'vendedor-1', pedido);
      expect(response.statusCode, `${errorCode(response.body)}`).toBe(403);
    }
    expect(pauses.pauses[0]!.confirmedItems).toEqual([]);
  });
});

describe('Pix Automático', () => {
  it('sem assinatura não agenda; na volta só o confirmado, e confirmar o contrato vale para as parcelas dele', async () => {
    const p = porta();
    let clock = MANDATE_NOW;
    const stores = buildSchedulerStores(() => clock);
    const [mandato, contrato, automatico] = [randomUUID(), '55555555-5555-4555-8555-555555555555', new FakePixAutomatico()];
    await stores.mandates.insert(undefined, MANDATE_SCOPE, { id: mandato, contractId: contrato, partyId: 'aaaaaaaa-0000-4000-8000-000000000001', provider: 'pix_bcb', simulated: true,
      frequency: 'mensal', startDate: '2026-12-03', endDate: null, fixedAmountCents: null, maxAmountCents: null, idempotencyKey: 'mandato-pausa', createdBy: 'user-fin' });
    await stores.mandates.update(undefined, MANDATE_SCOPE, mandato, 'criando', { status: 'aguardando_autorizacao', providerMandateId: 'RR12345678202612030001', authorizationPayload: '00020101BRCODE', updatedBy: 'user-fin' });
    await stores.mandates.update(undefined, MANDATE_SCOPE, mandato, 'aguardando_autorizacao', { status: 'ativa', authorizedAt: MANDATE_NOW.toISOString(), updatedBy: 'sistema' });
    stores.seedInstallment('09090909-0909-4909-8909-090909090909', '2026-12-12');
    const scheduler = new MandateChargesScheduler<unknown>({
      mandates: stores.mandates, charges: stores.charges, transaction: stores.transaction, router: fakeMandateRouter(automatico),
      tokenSecret: MANDATE_SECRET, simulated: true, audit: async () => undefined, now: () => clock, generation: p.gate,
    });
    p.licenca.allowed = false;
    await scheduler.run(MANDATE_SCOPE);
    p.licenca.allowed = true;
    clock = new Date(MANDATE_NOW.getTime() + 86_400_000);
    await scheduler.run(MANDATE_SCOPE);
    expect(automatico.scheduled).toHaveLength(0);
    p.pauses.pauses[0]!.confirmedItems.push(`contrato:${contrato}`);
    await scheduler.run(MANDATE_SCOPE);
    expect(automatico.scheduled).toHaveLength(1);
  });
});
