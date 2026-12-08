import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { CashFlowService, LedgerCashFlowRepository } from '../api/src/finance/cash-flow/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { documentVisible, redactDocument, titleVisibilityFor } from '../api/src/finance/ledger/title-visibility.js';
import { FinanceTitlesService, InMemoryFinanceAttachmentStore, inMemoryFinanceTitlesBackend } from '../api/src/finance/ledger/titles.service.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { ChargesService, InMemoryChargesRepository } from '../api/src/payments/charges/index.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import { InMemoryPaymentWebhookRepository } from '../api/src/payments/webhooks/index.js';
import { BATCH_NOW, FakePartner, batchWorld } from './helpers/payment-batches-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DocumentAggregate } from '../api/src/finance/ledger/ledger.types.js';
import type { TitlesContext } from '../api/src/finance/ledger/titles.service.js';
import type { ChargeContext, ChargeInstallmentContext } from '../api/src/payments/charges/index.js';
import type { PartnerPaymentResult } from '../api/src/payments/partner/index.js';
import type { ChargeKind, CreateChargeInput, PaymentProvider, ProviderCharge } from '../api/src/payments/payment-provider.port.js';
import type { PaymentProviderRouter, ResolvedPaymentProvider } from '../api/src/payments/payment-router.js';

/*
 * F3-FIX3: pendências das ondas 4 e 5 (ledger "Para FIX3", auditoria Codex da onda 4, E5, E6, E8, FIX2).
 * Sem banco e sem rede (o Postgres está em f3-fix3.integration.test.ts). Cada bloco é um item do pedido.
 */

/* ================================================================================================
 * Cobranças (itens 1 e 5 e a conferência da E6)
 * ============================================================================================== */

const scope = { tenantId: 'tenant-fix3', companyId: 'company-a' };
const NOW = new Date('2026-12-03T15:00:00.000Z');
const SECRET = 's'.repeat(40);
const PARCELA = '22222222-2222-4222-8222-222222222222';
const payer = {
  name: 'Maria Souza Lima', document: { kind: 'cpf' as const, value: '52998224725' }, email: 'maria@cliente.test', phone: '11999990000',
  address: { street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', uf: 'SP', cep: '01001000' },
};

function installment(overrides: Partial<ChargeInstallmentContext> = {}): ChargeInstallmentContext {
  return {
    installmentId: PARCELA, documentId: '11111111-1111-4111-8111-111111111111', number: 2, installmentsCount: 3, dueDate: '2026-12-10',
    amountCents: 40_000, paidCents: 0, discountCents: 0, discountUntil: null, status: 'aberta', ownerId: 'user-vendedor',
    expectedBankAccountId: null, direction: 'receber', documentStatus: 'ativo', description: 'Venda nº 123', documentNumber: '123', fineBp: 200,
    interestMonthlyBp: 100, costCenterIds: [null], payer, ...overrides,
  };
}

/** Provedor falso: cria por id da cobrança (idempotente), pode cair depois de criar e recusa o Pix Automático como o adaptador real. */
class Provider implements PaymentProvider {
  readonly id = 'simulador' as const;
  readonly supports: readonly ChargeKind[] = ['boleto_pix', 'pix', 'cartao_link', 'pix_automatico'];
  readonly created = new Map<string, ProviderCharge>();
  readonly calls: CreateChargeInput[] = [];
  readonly cancelled: string[] = [];
  private failures: PaymentProviderError[] = [];
  createThenFail = false;
  gate: Promise<void> | null = null;

  failNext(code: PaymentProviderError['code'], status = 503) {
    this.failures.push(new PaymentProviderError(code, status, 'O parceiro está fora do ar agora.'));
  }

  async createCharge(input: CreateChargeInput): Promise<ProviderCharge> {
    this.calls.push(structuredClone(input));
    if (this.gate) await this.gate;
    if (input.kind === 'pix_automatico') {
      throw new PaymentProviderError('PAYMENT_PROVIDER_REJECTED', 422, 'A cobrança do Pix Automático é agendada pela recorrência autorizada (scheduleMandateCharge).');
    }
    const failure = this.failures.shift();
    if (failure && !this.createThenFail) throw failure;
    const charge = this.created.get(input.chargeId) ?? { providerChargeId: `pay_${input.chargeId.slice(0, 8)}`, status: 'ativa' as const,
      linhaDigitavel: '34191.79001 01043.510047 91020.150008 1 10010000040000', pixCopiaECola: '00020126BRCODE' };
    this.created.set(input.chargeId, charge);
    if (failure) throw failure;
    return { ...charge };
  }

  async getCharge(providerChargeId: string): Promise<ProviderCharge> {
    return { ...[...this.created.values()].find((item) => item.providerChargeId === providerChargeId)! };
  }

  async cancelCharge(providerChargeId: string): Promise<void> {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.cancelled.push(providerChargeId);
    for (const [key, item] of this.created) if (item.providerChargeId === providerChargeId) this.created.set(key, { ...item, status: 'cancelada' });
  }

  verifyWebhook(): never {
    throw new Error('não usado');
  }

  async healthCheck() {
    return { status: 'ok' as const, checkedAt: NOW.toISOString(), latencyMs: 1, message: 'ok' };
  }
}

function router(provider: Provider): PaymentProviderRouter {
  const resolved = async (): Promise<ResolvedPaymentProvider> => ({ key: 'parceiro_asaas', simulated: true, provider, release: async () => undefined });
  return {
    resolve: resolved, resolveByKey: resolved, forKind: async () => provider, byId: async () => provider,
    pixAutomatico: async () => { throw new Error('não usado'); }, partner: async () => { throw new Error('não usado'); },
  };
}

function chargesWorld() {
  let clock = NOW;
  const now = () => clock;
  const repository = new InMemoryChargesRepository({ now });
  repository.seedCompany(scope, 'Empresa A Ltda');
  repository.seedInstallment(scope, installment());
  const provider = new Provider();
  const service = new ChargesService({ backend: { repository, publicScope: repository, transaction: async (_scope, work) => work(undefined) }, router: router(provider),
    publicBaseUrl: 'https://app.dz23.test', tokenSecret: SECRET, now });
  const events: string[] = [];
  const context: ChargeContext = { actorId: 'user-financeiro', audit: async (event) => { events.push(event.action); }, authorize: () => undefined };
  return { repository, provider, service, events, context, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'sem-codigo');
  }
}

/** Tentativa que caiu DEPOIS de criar no provedor: fica 'falhou' com dúvida (a cobrança existe lá). */
async function uncertainAttempt(world: ReturnType<typeof chargesWorld>) {
  world.provider.createThenFail = true;
  world.provider.failNext('PAYMENT_PROVIDER_UNAVAILABLE');
  const failed = await world.service.create(world.context, scope, { installmentId: PARCELA, kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' });
  world.provider.createThenFail = false;
  expect(failed.charge).toMatchObject({ status: 'falhou', outcomeUncertain: true });
  return failed.charge;
}

describe('F3-FIX3 item 1: cancelar a parcela resolve também a tentativa INCERTA', () => {
  it('a tentativa incerta que existe no provedor é reconsultada e cancelada lá (antes: nada, e o cliente podia pagar sem aviso)', async () => {
    const world = chargesWorld();
    const attempt = await uncertainAttempt(world);
    const result = await world.service.cancelForInstallment(world.context, scope, { installmentId: PARCELA, reason: 'Parcela cancelada: desistência' });
    expect(result).toMatchObject({ id: attempt.id, status: 'falhou', outcomeUncertain: false });
    expect(world.provider.cancelled).toEqual([`pay_${attempt.id.slice(0, 8)}`]);
    expect(world.repository.all().find((row) => row.id === attempt.id)).toMatchObject({ outcomeUncertain: false, sendingAt: null,
      providerChargeId: `pay_${attempt.id.slice(0, 8)}` });
    expect(world.events).toContain('charge.cancel');
  });

  it('provedor ainda sem resposta → erro (a rotina de retentativa tenta de novo); a dúvida continua gravada', async () => {
    const world = chargesWorld();
    const attempt = await uncertainAttempt(world);
    world.provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
    expect(await codeOf(world.service.cancelForInstallment(world.context, scope, { installmentId: PARCELA, reason: 'cancelada' }))).toBe('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
    expect(world.repository.all().find((row) => row.id === attempt.id)).toMatchObject({ outcomeUncertain: true, sendingAt: null });
  });

  it('a cobrança ATIVA continua sendo cancelada como antes; sem cobrança → null', async () => {
    const world = chargesWorld();
    expect(await world.service.cancelForInstallment(world.context, scope, { installmentId: PARCELA, reason: 'nada' })).toBeNull();
    const { charge } = await world.service.create(world.context, scope, { installmentId: PARCELA, kind: 'boleto_pix', idempotencyKey: 'cobranca-0009' });
    expect(await world.service.cancelForInstallment(world.context, scope, { installmentId: PARCELA, reason: 'Parcela reprogramada' }))
      .toMatchObject({ id: charge.id, status: 'cancelada' });
    expect(world.provider.cancelled).toEqual([charge.providerChargeId]);
  });

  it('a rotina de retentativa também acha a tentativa incerta da parcela cancelada (em memória)', async () => {
    const repository = new InMemoryPaymentWebhookRepository();
    const s = { tenantId: 't-fix3', companyId: 'c-fix3' };
    repository.seedCharge(s, { id: '11111111-1111-4111-8111-111111111111', installmentId: 'a1111111-1111-4111-8111-111111111111', provider: 'parceiro_asaas',
      amountCents: 100, status: 'falhou', outcomeUncertain: true, providerChargeId: null });
    repository.seedInstallmentState(s, 'a1111111-1111-4111-8111-111111111111', { status: 'cancelada', dueDate: '2026-12-10', documentStatus: 'ativo' });
    // Incerta de parcela ABERTA não é cancelamento pendente: ela é resolvida na próxima cobrança.
    repository.seedCharge(s, { id: '22222222-2222-4222-8222-222222222222', installmentId: 'a2222222-2222-4222-8222-222222222222', provider: 'parceiro_asaas',
      amountCents: 100, status: 'falhou', outcomeUncertain: true });
    repository.seedInstallmentState(s, 'a2222222-2222-4222-8222-222222222222', { status: 'aberta', dueDate: '2026-12-10', documentStatus: 'ativo' });
    // Falha sem dúvida não tem nada vivo no provedor.
    repository.seedCharge(s, { id: '33333333-3333-4333-8333-333333333333', installmentId: 'a3333333-3333-4333-8333-333333333333', provider: 'parceiro_asaas',
      amountCents: 100, status: 'falhou', outcomeUncertain: false });
    repository.seedInstallmentState(s, 'a3333333-3333-4333-8333-333333333333', { status: 'cancelada', dueDate: '2026-12-10', documentStatus: 'ativo' });
    expect(await repository.listCancelPending(undefined, s, 50)).toEqual([
      { chargeId: '11111111-1111-4111-8111-111111111111', installmentId: 'a1111111-1111-4111-8111-111111111111', reason: 'parcela_cancelada' }]);
  });
});

describe('F3-FIX3 item 5: a liberação da reconsulta só limpa a marca "em envio" se ela for dela', () => {
  it('processo A demora mais de 2 min, B pega a marca vencida; o fim de A NÃO apaga a marca de B', async () => {
    const world = chargesWorld();
    const attempt = await uncertainAttempt(world);
    let open!: () => void;
    world.provider.gate = new Promise((resolve) => { open = resolve; });
    world.provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
    const processA = world.service.create(world.context, scope, { installmentId: PARCELA, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(world.repository.all().find((row) => row.id === attempt.id)!.sendingAt).toBe(NOW.toISOString());
    // A marca de A venceu (3 min): o processo B a toma e ainda está reconsultando.
    world.advance(3 * 60_000);
    const markB = new Date(NOW.getTime() + 3 * 60_000).toISOString();
    expect(await world.repository.claimUncertain(undefined, scope, attempt.id, { at: markB, staleBefore: new Date(NOW.getTime() + 60_000).toISOString(), updatedBy: 'processo-b' }))
      .not.toBeNull();
    open();
    expect(await codeOf(processA)).toBe('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
    // Antes: A apagava a marca de B, e um terceiro processo reconsultava junto com B (2 chamadas ao provedor).
    expect(world.repository.all().find((row) => row.id === attempt.id)!.sendingAt).toBe(markB);
    expect(await codeOf(world.service.create(world.context, scope, { installmentId: PARCELA, kind: 'boleto_pix', idempotencyKey: 'cobranca-0003' })))
      .toBe('CHARGE_CREATION_IN_PROGRESS');
  });

  it('sem disputa a marca sai normalmente (a liberação ainda limpa a marca própria)', async () => {
    const world = chargesWorld();
    const attempt = await uncertainAttempt(world);
    world.provider.failNext('PAYMENT_PROVIDER_TIMEOUT', 504);
    expect(await codeOf(world.service.create(world.context, scope, { installmentId: PARCELA, kind: 'boleto_pix', idempotencyKey: 'cobranca-0002' })))
      .toBe('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
    expect(world.repository.all().find((row) => row.id === attempt.id)!.sendingAt).toBeNull();
  });
});

describe('F3-FIX3 (E6): boleto/Pix manual numa parcela com Pix Automático em "criando"', () => {
  const PIX_AUTO_ID = '99999999-9999-4999-8999-999999999999';
  const seedPixAuto = async (world: ReturnType<typeof chargesWorld>) => {
    await world.repository.insert(undefined, scope, { id: PIX_AUTO_ID, installmentId: PARCELA, kind: 'pix_automatico', provider: 'pix_bcb', simulated: true,
      amountCents: 40_000, dueDate: '2026-12-10', expiresAt: null, description: 'Venda nº 123 — parcela 2/3 — Pix Automático',
      terms: { fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 }, maxInstallments: null, payer,
      publicTokenHash: 'c'.repeat(64), replacesChargeId: null, idempotencyKey: `pix-automatico:${PARCELA}`, createdBy: 'sistema:pix-automatico' });
  };

  it('em andamento (menos de 2 min): recusado com 409 e nada vai ao provedor', async () => {
    const world = chargesWorld();
    await seedPixAuto(world);
    expect(await codeOf(world.service.create(world.context, scope, { installmentId: PARCELA, kind: 'boleto_pix', idempotencyKey: 'manual-0001' }))).toBe('CHARGE_CREATION_IN_PROGRESS');
    expect(world.provider.calls).toHaveLength(0);
  });

  it('parado há mais de 2 min (PSP sem resposta): continua recusado; o fluxo manual NÃO reenvia o Pix Automático pelo caminho genérico', async () => {
    const world = chargesWorld();
    await seedPixAuto(world);
    world.advance(3 * 60_000);
    // Antes: o fluxo manual "retomava" o pix_automatico pelo createCharge genérico, o PSP recusava (definitivo), a
    // tentativa virava 'falhou' e um boleto novo saía — com o agendamento do Pix Automático possivelmente vivo no PSP.
    expect(await codeOf(world.service.create(world.context, scope, { installmentId: PARCELA, kind: 'boleto_pix', idempotencyKey: 'manual-0002' }))).toBe('CHARGE_CREATION_IN_PROGRESS');
    expect(world.provider.calls).toHaveLength(0);
    expect(world.repository.all().map((row) => [row.kind, row.status])).toEqual([['pix_automatico', 'criando']]);
    // O "Atualizar" também não reenvia pelo caminho genérico.
    expect(await world.service.refresh(world.context, scope, PIX_AUTO_ID)).toMatchObject({ status: 'criando' });
    expect(world.provider.calls).toHaveLength(0);
  });
});

describe('F3-FIX3 item 7: a retentativa de cancelamento detecta a reprogramação para data ANTERIOR', () => {
  it('parcela reprogramada depois de gerada a cobrança, para antes do vencimento dela → cancelamento pendente', async () => {
    const repository = new InMemoryPaymentWebhookRepository();
    const s = { tenantId: 't-fix3', companyId: 'c-fix3-7' };
    const seed = (n: number, state: { dueDate: string; rescheduledAt?: string }, charge: { dueDate: string; createdAt: string; kind?: 'boleto_pix' | 'pix' | 'cartao_link' }) => {
      const id = `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}${n}`;
      const installmentId = `a${id.slice(1)}`;
      repository.seedCharge(s, { id, installmentId, provider: 'parceiro_asaas', providerChargeId: `pay_${n}`, amountCents: 100, dueDate: charge.dueDate,
        createdAt: charge.createdAt, ...(charge.kind ? { kind: charge.kind } : {}) });
      repository.seedInstallmentState(s, installmentId, { status: 'aberta', documentStatus: 'ativo', ...state });
      return id;
    };
    const earlier = seed(1, { dueDate: '2026-12-05', rescheduledAt: '2026-12-03T16:00:00.000Z' }, { dueDate: '2026-12-10', createdAt: '2026-12-03T15:00:00.000Z' });
    // Reprogramada ANTES da cobrança nascer: a cobrança já foi gerada com o vencimento novo (nada a cancelar).
    seed(2, { dueDate: '2026-12-05', rescheduledAt: '2026-12-02T10:00:00.000Z' }, { dueDate: '2026-12-07', createdAt: '2026-12-03T15:00:00.000Z' });
    // Vencida cobrada hoje (vencimento da cobrança depois do da parcela), sem reprogramação: não é pendência.
    seed(3, { dueDate: '2026-11-03' }, { dueDate: '2026-12-03', createdAt: '2026-12-03T15:00:00.000Z' });
    const pending = await repository.listCancelPending(undefined, s, 50);
    expect(pending).toEqual([{ chargeId: earlier, installmentId: `a${earlier.slice(1)}`, reason: 'parcela_reprogramada' }]);
  });
});

/* ================================================================================================
 * Títulos: item 2 ("só os seus" depois da troca de dono) e item 8 (detalhe × lista com conta fora)
 * ============================================================================================== */

const COMERCIAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONTA_X = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CONTA_Y = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function access(partial: Partial<EffectiveAccess>): EffectiveAccess {
  return { profileId: 'p', profileName: 'Perfil', isOwner: false, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, ...partial };
}
const vendedor = access({ grants: [{ resource: 'finance_receivables', actions: ['view', 'create', 'edit'], ownOnly: true }] });
const financeiroConta = (accounts: string[]) => access({ grants: [{ resource: 'finance_receivables', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false }],
  scopes: { bankAccountIds: accounts, costCenterIds: 'all' } });
const dono = access({ isOwner: true });

describe('F3-FIX3 itens 2 e 8: o que o detalhe do título mostra', () => {
  it('redação: em "só os seus" só as parcelas do ator e as baixas delas; conta esperada fora do escopo some a parcela (como na lista)', () => {
    const own = titleVisibilityFor('novo', vendedor, 'receber')!;
    const aggregate = {
      installments: [{ id: 'i1', ownerId: 'antigo', expectedBankAccountId: null }, { id: 'i2', ownerId: 'novo', expectedBankAccountId: null }] as DocumentAggregate['installments'],
      settlements: [{ id: 's1', installmentId: 'i1', bankAccountId: CONTA_X }, { id: 's2', installmentId: 'i2', bankAccountId: CONTA_X }] as DocumentAggregate['settlements'],
    };
    const mine = redactDocument(aggregate, own);
    expect(mine.installments.map((row) => row.id)).toEqual(['i2']);
    expect(mine.settlements.map((row) => row.id)).toEqual(['s2']);

    const scoped = titleVisibilityFor('u1', financeiroConta([CONTA_X]), 'receber')!;
    const accounts = redactDocument({
      installments: [{ id: 'i1', ownerId: 'x', expectedBankAccountId: CONTA_Y }, { id: 'i2', ownerId: 'x', expectedBankAccountId: CONTA_X },
        { id: 'i3', ownerId: 'x', expectedBankAccountId: null }] as DocumentAggregate['installments'],
      settlements: [{ id: 's1', installmentId: 'i1', bankAccountId: CONTA_X }, { id: 's2', installmentId: 'i2', bankAccountId: CONTA_Y },
        { id: 's3', installmentId: 'i3', bankAccountId: CONTA_X }] as DocumentAggregate['settlements'],
    }, scoped);
    expect(accounts.installments.map((row) => row.id)).toEqual(['i2', 'i3']);
    // s1: parcela escondida; s2: conta da baixa fora do escopo.
    expect(accounts.settlements.map((row) => row.id)).toEqual(['s3']);
  });

  it('documento com TODA parcela em conta fora do escopo não aparece (404 como na lista); com uma parcela visível, aparece', () => {
    const scoped = titleVisibilityFor('u1', financeiroConta([CONTA_X]), 'receber')!;
    const doc = (accounts: Array<string | null>) => ({
      document: { ownerId: 'x' } as DocumentAggregate['document'],
      allocations: [{ documentId: 'd', line: 1, categoryId: 'c', costCenterId: COMERCIAL, amountCents: 100 }],
      installments: accounts.map((expectedBankAccountId, index) => ({ id: `i${index}`, ownerId: 'x', expectedBankAccountId }) as DocumentAggregate['installments'][number]),
    });
    expect(documentVisible(doc([CONTA_Y, CONTA_Y]), scoped)).toBe(false);
    expect(documentVisible(doc([CONTA_Y, CONTA_X]), scoped)).toBe(true);
    expect(documentVisible(doc([CONTA_Y, null]), scoped)).toBe(true);
    expect(documentVisible(doc([CONTA_Y]), titleVisibilityFor('u1', financeiroConta([CONTA_X, CONTA_Y]), 'receber')!)).toBe(true);
  });

  async function titlesWorld() {
    const now = () => new Date('2026-12-10T15:00:00.000Z');
    const setup = new InMemoryFinanceSetupRepository({ now });
    const s = { tenantId: 'tenant-fix3-titulos', companyId: `empresa-${randomUUID().slice(0, 8)}` };
    await setup.provisionDefaults(s);
    const banco = (await setup.saveBankAccount(undefined, s, { name: 'Banco X', kind: 'corrente', openingDate: '2026-12-01' }, 'teste')).id;
    const parties = new InMemoryFinancePartyReader();
    const backend = inMemoryFinanceTitlesBackend({ setup, parties, now });
    const titles = new FinanceTitlesService({ backend, attachments: new InMemoryFinanceAttachmentStore(), charges: null, now });
    const ledger = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger: backend.ledger, setup, parties, now, audit: async () => undefined }));
    const ctx = (actorId: string, profile: EffectiveAccess): TitlesContext => ({ scope: s, actorId, access: profile, audit: async () => undefined });
    return { s, banco, titles, ledger, ctx };
  }

  it('"só os seus" depois da troca de dono: o novo dono não vê a parcela paga (nem a baixa) do antigo; o antigo só vê a dele', async () => {
    const w = await titlesWorld();
    const created = await w.titles.createDocument(w.ctx('dono', dono), { direction: 'receber', description: 'Venda nº 77', competenceDate: '2026-12-10', ownerId: 'vendedor-antigo',
      allocations: [{ categoryId: defaultCategoryId(w.s, 'vendas_produtos'), amountCents: 90_000 }], installments: { count: 3, firstDueDate: '2026-12-15', every: 'mes' },
      idempotencyKey: 'fix3-titulo-0001' });
    const [first] = created.installments;
    await w.titles.settle(w.ctx('dono', dono), first!.id, { paidOn: '2026-12-10', bankAccountId: defaultBankAccountId(w.s), method: 'pix', idempotencyKey: 'fix3-baixa-0001' });
    // Venda passa para outro vendedor (H3): abertas mudam de dono, a paga fica com o antigo.
    await w.ledger.transferOwner(undefined, { actorId: 'dono', access: 'system', via: 'api' }, w.s, { documentIds: [created.document.id], ownerId: 'vendedor-novo' });

    const novo = await w.titles.getDocument(w.ctx('vendedor-novo', vendedor), created.document.id);
    expect(novo.installments.map((row) => row.number)).toEqual([2, 3]);
    expect(novo.settlements).toEqual([]);
    const list = await w.titles.list(w.ctx('vendedor-novo', vendedor), { direction: 'receber' });
    expect(list.items.map((item) => item.number)).toEqual([2, 3]);

    const antigo = await w.titles.getDocument(w.ctx('vendedor-antigo', vendedor), created.document.id);
    expect(antigo.installments.map((row) => row.number)).toEqual([1]);
    expect(antigo.settlements).toHaveLength(1);
    // Quem vê tudo continua vendo as 3 e a baixa.
    const all = await w.titles.getDocument(w.ctx('dono', dono), created.document.id);
    expect(all.installments).toHaveLength(3);
    expect(all.settlements).toHaveLength(1);
  });

  it('conta esperada fora do escopo: a lista não mostra e o detalhe responde 404 (antes: 200 com a conta trocada por null)', async () => {
    const w = await titlesWorld();
    const created = await w.titles.createDocument(w.ctx('dono', dono), { direction: 'receber', description: 'Recebimento no Banco X', competenceDate: '2026-12-10', ownerId: 'dono',
      allocations: [{ categoryId: defaultCategoryId(w.s, 'vendas_produtos'), amountCents: 50_000 }], installments: [{ dueDate: '2026-12-20', amountCents: 50_000 }],
      expectedBankAccountId: w.banco, idempotencyKey: 'fix3-titulo-0002' });
    const caixa = financeiroConta([defaultBankAccountId(w.s)]);
    const list = await w.titles.list(w.ctx('financeiro', caixa), { direction: 'receber' });
    expect(list.items.map((item) => item.documentId)).not.toContain(created.document.id);
    expect(await codeOf(w.titles.getDocument(w.ctx('financeiro', caixa), created.document.id))).toBe('FINANCE_DOCUMENT_NOT_FOUND');
    expect((await w.titles.getDocument(w.ctx('financeiro', financeiroConta([w.banco])), created.document.id)).installments).toHaveLength(1);
  });
});

/* ================================================================================================
 * Item 3: conta do caixa do PDV / das cobranças não é desativada
 * ============================================================================================== */

describe('F3-FIX3 item 3: desativar conta configurada no financeiro é recusado com erro claro', () => {
  it('pos_cash_account_id, pos_card_account_id e charges_account_id travam a desativação (409); fora da configuração, desativa', async () => {
    const setup = new InMemoryFinanceSetupRepository({ now: () => NOW });
    const s = { tenantId: 'tenant-fix3-pdv', companyId: `empresa-${randomUUID().slice(0, 8)}` };
    await setup.provisionDefaults(s);
    const conta = async (name: string) => (await setup.saveBankAccount(undefined, s, { name, kind: 'caixa', openingDate: '2026-12-01' }, 'dono')).id;
    const dinheiro = await conta('Caixa da loja');
    const cartao = await conta('Maquininha');
    const cobrancas = await conta('Conta das cobranças');
    const solta = await conta('Conta solta');
    await setup.saveSettings(undefined, s, { posCashAccountId: dinheiro, posCardAccountId: cartao, chargesAccountId: cobrancas }, 'dono');

    for (const [id, label] of [[dinheiro, /dinheiro do PDV/u], [cartao, /cartão do PDV/u], [cobrancas, /cobranças/u]] as const) {
      const error = await setup.saveBankAccount(undefined, s, { id, active: false }, 'dono').then(() => null, (caught: unknown) => caught as { code: string; statusCode: number; message: string });
      expect(error).toMatchObject({ code: 'FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS', statusCode: 409 });
      expect(error!.message).toMatch(label);
      expect((await setup.listBankAccounts(undefined, s)).find((row) => row.id === id)!.active).toBe(true);
    }
    expect((await setup.saveBankAccount(undefined, s, { id: solta, active: false }, 'dono')).active).toBe(false);
    // Renomear a conta configurada continua livre; tirando da configuração, desativa.
    expect((await setup.saveBankAccount(undefined, s, { id: dinheiro, name: 'Caixa 1' }, 'dono')).name).toBe('Caixa 1');
    await setup.saveSettings(undefined, s, { posCashAccountId: null }, 'dono');
    expect((await setup.saveBankAccount(undefined, s, { id: dinheiro, active: false }, 'dono')).active).toBe(false);
  });
});

/* ================================================================================================
 * Item 4: saldo antes da abertura da conta
 * ============================================================================================== */

describe('F3-FIX3 item 4: saldo da conta em data anterior à abertura é zero', () => {
  it('saldo inicial só vale a partir da data de abertura', async () => {
    const now = () => new Date('2027-03-12T15:00:00Z');
    const setup = new InMemoryFinanceSetupRepository({ now });
    const { InMemoryFinanceLedgerRepository } = await import('../api/src/finance/ledger/index.js');
    const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    const s = { tenantId: 'tenant-fix3-saldo', companyId: `empresa-${randomUUID().slice(0, 8)}` };
    await setup.provisionDefaults(s);
    const account = await setup.saveBankAccount(undefined, s, { name: 'Banco aberto em março', kind: 'corrente', openingDate: '2027-03-01', openingBalanceCents: 50_000 }, 'dono');
    const service = new CashFlowService({ repository: new LedgerCashFlowRepository({ ledger, setup }), now });
    const visibility = { bankAccountIds: 'all' as const, costCenterIds: 'all' as const, directions: { receber: {}, pagar: {} } };
    const before = await service.balances(undefined, s, visibility, { date: '2027-02-28' });
    expect(before.accounts.find((row) => row.bankAccountId === account.id)?.balanceCents ?? 0).toBe(0);
    expect(before.totalCents).toBe(0);
    const on = await service.balances(undefined, s, visibility, { date: '2027-03-01' });
    expect(on.accounts.find((row) => row.bankAccountId === account.id)!.balanceCents).toBe(50_000);
    expect(on.totalCents).toBe(50_000);
  });
});

/* ================================================================================================
 * Item 6 (E8): reconsulta dos itens de lote agendados
 * ============================================================================================== */

/** Parceiro com consulta por id (GET /v3/bill/{id} ou /v3/transfers/{id}); o estado lá é escolhido pelo teste. */
class RecheckPartner extends FakePartner {
  readonly lookups: string[] = [];
  readonly remote = new Map<string, PartnerPaymentResult['status']>();
  readonly paidOn = new Map<string, string>();
  lookupFailure: PaymentProviderError | null = null;

  async getPayment(providerPaymentId: string): Promise<PartnerPaymentResult & { paidOn?: string }> {
    this.lookups.push(providerPaymentId);
    if (this.lookupFailure) throw this.lookupFailure;
    const paidOn = this.paidOn.get(providerPaymentId);
    return { providerPaymentId, status: this.remote.get(providerPaymentId) ?? 'agendado', ...(paidOn ? { paidOn } : {}) };
  }
}

describe('F3-FIX3 item 6 (E8): reconsulta dos itens de lote agendados', () => {
  async function sentBatch(partner: RecheckPartner, clock: { at: Date }) {
    const world = await batchWorld({ partner, now: () => clock.at });
    const items = [];
    for (const amount of [300_000, 200_000]) {
      items.push({ installmentId: await world.payable(amount), method: 'pix_chave' as const, target: `fornecedor${amount}@exemplo.test` });
    }
    const created = await world.service.create(world.context('montador'), { bankAccountId: world.account, scheduledFor: '2026-12-10', items, idempotencyKey: 'fix3-lote-0001' });
    await world.service.submit(world.context('montador'), created.detail.batch.id);
    await world.service.approve(world.context('aprovador1'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash });
    await world.service.approve(world.context('aprovador2'), created.detail.batch.id, { itemsHash: created.detail.batch.itemsHash }).catch(() => undefined);
    const sent = await world.service.send(world.context('aprovador1'), created.detail.batch.id);
    expect(sent.detail.items.map((item) => item.status)).toEqual(['agendado', 'agendado']);
    return { world, id: created.detail.batch.id, items: sent.detail.items };
  }

  it('o aviso "executado" que chegou antes do id gravado foi ignorado; a reconsulta acha pago → baixa uma vez; falhou → item falhou', async () => {
    const partner = new RecheckPartner();
    const clock = { at: BATCH_NOW };
    const { world, id, items } = await sentBatch(partner, clock);
    const [first, second] = items;
    // Antes da data do pagamento: nada a reconsultar (nenhuma chamada ao parceiro).
    expect(await world.service.recheckScheduled(world.scope)).toEqual({ checked: 0, paid: 0, failed: 0, errors: [] });
    expect(partner.lookups).toHaveLength(0);

    clock.at = new Date('2026-12-10T18:00:00.000Z');
    partner.remote.set(first!.providerPaymentId!, 'pago');
    partner.paidOn.set(first!.providerPaymentId!, '2026-12-10');
    partner.remote.set(second!.providerPaymentId!, 'falhou');
    const report = await world.service.recheckScheduled(world.scope);
    expect(report).toEqual({ checked: 2, paid: 1, failed: 1, errors: [] });
    const detail = await world.service.get(world.context('aprovador1'), id);
    expect(detail.items.map((item) => item.status)).toEqual(['pago', 'falhou']);
    expect(detail.batch.status).toBe('parcial');
    const installment = (await world.ledger.lockInstallments(undefined, world.scope, [first!.installmentId]))[0]!;
    const settlements = (await world.ledger.findDocument(undefined, world.scope, installment.documentId))!.settlements;
    expect(settlements).toHaveLength(1);
    expect(settlements[0]).toMatchObject({ source: 'lote', sourceRef: first!.providerPaymentId, paidOn: '2026-12-10', principalCents: 300_000 });
    expect(world.audits.filter((entry) => entry.action === 'payment.batch.item_paid').map((entry) => entry.actorId)).toEqual(['sistema:lote']);

    // Rodar de novo não muda nada nem consulta de novo os itens resolvidos.
    const lookups = partner.lookups.length;
    expect(await world.service.recheckScheduled(world.scope)).toEqual({ checked: 0, paid: 0, failed: 0, errors: [] });
    expect(partner.lookups).toHaveLength(lookups);
  });

  it('parceiro fora do ar na reconsulta: o item continua agendado e o erro vai no relatório; ainda agendado lá → nada muda', async () => {
    const partner = new RecheckPartner();
    const clock = { at: BATCH_NOW };
    const { world, id } = await sentBatch(partner, clock);
    clock.at = new Date('2026-12-10T18:00:00.000Z');
    partner.lookupFailure = new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'fora do ar');
    expect(await world.service.recheckScheduled(world.scope)).toMatchObject({ checked: 2, paid: 0, failed: 0, errors: ['PAYMENT_PROVIDER_UNAVAILABLE', 'PAYMENT_PROVIDER_UNAVAILABLE'] });
    partner.lookupFailure = null;
    expect(await world.service.recheckScheduled(world.scope)).toEqual({ checked: 2, paid: 0, failed: 0, errors: [] });
    expect((await world.service.get(world.context('aprovador1'), id)).items.map((item) => item.status)).toEqual(['agendado', 'agendado']);
    // Nenhum pagamento novo foi criado pela reconsulta (só consulta por id).
    expect(partner.calls).toHaveLength(2);
  });

  it('parceiro sem consulta por id: a rotina não faz nada (nunca repete o pagamento para "descobrir" o estado)', async () => {
    const partner = new FakePartner();
    const world = await batchWorld({ partner, now: () => new Date('2026-12-10T18:00:00.000Z') });
    expect(await world.service.recheckScheduled(world.scope)).toEqual({ checked: 0, paid: 0, failed: 0, errors: [] });
    expect(partner.calls).toHaveLength(0);
  });
});

describe('F3-FIX3 item 6: consulta por id no parceiro (contrato do Asaas contra o simulador) e a rotina do worker', () => {
  it('getPayment só LÊ (GET /v3/bill/{id} e /v3/transfers/{id}): agendado → pago com o dia, falhou; id estranho recusado sem rede', async () => {
    const { AsaasAdapter } = await import('../api/src/payments/partner/index.js');
    const { startPartnerSimulator } = await import('../scripts/simuladores/parceiro-simulador.js');
    const simulator = await startPartnerSimulator({ apiKey: 'chave-fix3', webhookToken: 'token-fix3' });
    try {
      const adapter = new AsaasAdapter({ baseUrl: simulator.url, network: 'loopback', apiKey: 'chave-fix3', webhookToken: 'token-fix3' });
      const bill = await adapter.payBoleto({ paymentId: '00000000-0000-4000-8000-00000000f301', linhaDigitavel: simulator.sampleLinhaDigitavel({ amountCents: 5_000, dueDate: '2027-04-10' }),
        amountCents: 5_000, scheduledFor: '2027-04-10', description: 'Conta sintética' });
      const before = simulator.requests.length;
      expect(await adapter.getPayment(bill.providerPaymentId)).toEqual({ providerPaymentId: bill.providerPaymentId, status: 'agendado' });
      await simulator.executePayment(bill.providerPaymentId.slice('bill:'.length));
      expect(await adapter.getPayment(bill.providerPaymentId)).toEqual({ providerPaymentId: bill.providerPaymentId, status: 'pago', paidOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u) });
      const pix = await adapter.payPix({ paymentId: '00000000-0000-4000-8000-00000000f302', pixKey: 'fornecedor@exemplo.test', amountCents: 7_000, scheduledFor: '2027-04-10',
        description: 'Pix sintético' });
      await simulator.failPayment(pix.providerPaymentId.slice('transfer:'.length));
      expect(await adapter.getPayment(pix.providerPaymentId)).toEqual({ providerPaymentId: pix.providerPaymentId, status: 'falhou' });
      const reads = simulator.requests.slice(before).filter((request) => !request.path.startsWith('/__sim'));
      expect(reads.filter((request) => request.method === 'GET' && /^\/v3\/(bill|transfers)\/[^/]+$/u.test(request.path))).toHaveLength(3);
      // Só o Pix novo foi criado nesse intervalo: a consulta nunca cria pagamento.
      expect(reads.filter((request) => request.method === 'POST').map((request) => request.path)).toEqual(['/v3/transfers']);
      const count = simulator.requests.length;
      expect(await codeOf(adapter.getPayment('outro:abc'))).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(await codeOf(adapter.getPayment('bill:../../v3/finance'))).toBe('PAYMENT_PROVIDER_REJECTED');
      expect(simulator.requests.length).toBe(count);
    } finally {
      await simulator.close();
    }
  });

  it('rotina `lote-reconsulta-agendados`: a cada 30 min, sem parceiro não faz nada; com parceiro devolve o resumo e repassa o checkpoint', async () => {
    const { BATCH_RECHECK_JOB, createBatchRecheckJob } = await import('../api/src/payments/batches/batch-recheck.job.js');
    const ctx = { now: BATCH_NOW, scope: { tenantId: 't', companyId: 'c' }, database: {} as never, logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      checkpoint: async () => undefined } as unknown as Parameters<ReturnType<typeof createBatchRecheckJob>['run']>[0];
    const idle = createBatchRecheckJob(() => null);
    expect(idle).toMatchObject({ name: BATCH_RECHECK_JOB, everyMs: 30 * 60 * 1000 });
    expect(idle.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/u);
    expect(await idle.run(ctx)).toEqual({ processed: 0, failed: 0 });
    const seen: unknown[] = [];
    const busy = createBatchRecheckJob(() => ({ recheckScheduled: async (scopeArg, options) => {
      seen.push(scopeArg, typeof options.checkpoint);
      return { checked: 3, paid: 1, failed: 1, errors: ['PAYMENT_PROVIDER_UNAVAILABLE'] };
    } }));
    expect(await busy.run(ctx)).toEqual({ processed: 2, failed: 1 });
    expect(seen).toEqual([{ tenantId: 't', companyId: 'c' }, 'function']);
    const broken = createBatchRecheckJob(() => { throw new Error('PARTNER_SIMULATOR_IN_PRODUCTION'); });
    await expect(broken.run(ctx)).rejects.toMatchObject({ code: 'PARTNER_SIMULATOR_IN_PRODUCTION' });
  });
});

describe('F3-FIX3 item 3 na API: POST /api/finance/bank-accounts/:id/deactivate', () => {
  it('conta do caixa do PDV → 409 FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS com a próxima ação; nada muda e nada vai para a trilha', async () => {
    const { vi } = await import('vitest');
    const { PRESET_PROFILES } = await import('../api/src/access-control/presets.js');
    const { inMemoryFinanceSetupBackend } = await import('../api/src/finance/setup/setup.service.js');
    const { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } = await import('./helpers/access-members.js');
    const { buildTestApp } = await import('./helpers/app.js');
    const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
    const backend = inMemoryFinanceSetupBackend({ now: () => new Date('2026-12-10T15:00:00.000Z') });
    await backend.memory.repository.provisionDefaults(SCOPE);
    const events: string[] = [];
    const context = await buildTestApp({}, { ...accessTestMemberData(), financeSetup: { backend, audit: { record: async (_request, event) => { events.push(event.action); } },
      today: () => '2026-12-10' } });
    try {
      await context.app.ready();
      const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS['financeiro-1'].preset];
      const spy = vi.spyOn(context.app.access, 'forRequest').mockResolvedValue({ profileId: 'preset:financeiro-1', profileName: profile.name, isOwner: profile.isOwner,
        grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
      const send = (method: 'POST' | 'PATCH', url: string, payload: unknown) => sendAs(context.app, 'financeiro-1', { method, url, payload });
      const created = await send('POST', '/api/finance/bank-accounts', { idempotencyKey: 'fix3-conta-caixa-0001', name: 'Caixa da loja', kind: 'caixa', openingDate: '2026-12-01' });
      expect(created.statusCode, created.body).toBe(201);
      const id = JSON.parse(created.body).data.bankAccount.id as string;
      expect((await send('PATCH', '/api/finance/settings', { posCashAccountId: id })).statusCode).toBe(200);
      const before = events.length;
      const blocked = await send('POST', `/api/finance/bank-accounts/${id}/deactivate`, {});
      expect(blocked.statusCode).toBe(409);
      expect(errorCode(blocked.body)).toBe('FINANCE_BANK_ACCOUNT_IN_USE_BY_SETTINGS');
      expect(JSON.parse(blocked.body).error.message).toMatch(/dinheiro do PDV.*Escolha outra conta/u);
      expect(events.length).toBe(before);
      expect((await backend.memory.repository.listBankAccounts(undefined, SCOPE)).find((row) => row.id === id)!.active).toBe(true);
      spy.mockRestore();
    } finally {
      await context.close();
    }
  });
});
