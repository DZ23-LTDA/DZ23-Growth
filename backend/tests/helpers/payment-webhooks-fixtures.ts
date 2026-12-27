import { randomUUID } from 'node:crypto';

import { FinanceLedgerService, InMemoryFinancePartyReader, LedgerBankAccountProbe, inMemoryFinanceLedgerDeps } from '../../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceLedgerRepository } from '../../api/src/finance/ledger/index.js';
import { InMemoryFinanceSetupRepository } from '../../api/src/finance/setup/index.js';
import { defaultBankAccountId, defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';
import { InMemoryWebhookEventsRepository } from '../../api/src/integrations/webhook-events/index.js';
import { PaymentProviderError } from '../../api/src/payments/payment-provider.port.js';
import { InMemoryPaymentWebhookRepository, PaymentWebhookService, ledgerSettlementPort } from '../../api/src/payments/webhooks/index.js';

import type { AuditEvent } from '../../api/src/audit-trail/index.js';
import type { FinanceScope } from '../../api/src/finance/setup/index.js';
import type { ChargeKind, CreateChargeInput, PaymentProvider, PaymentWebhookEvent, ProviderCharge } from '../../api/src/payments/payment-provider.port.js';
import type { MandateEventsPort, PaymentExecutionEventsPort, PaymentWebhookLogger, PaymentWebhookProviders, WebhookProviderHandle } from '../../api/src/payments/webhooks/index.js';

/*
 * F3-E5: fixtures dos webhooks de pagamento sem banco e sem rede — razão (B3) real em memória, eventos de
 * aviso (D3) em memória e um provedor falso que verifica por um cabeçalho e diz, na reconsulta, o que o
 * teste mandar.
 */
export const WEBHOOK_NOW = new Date('2026-12-03T15:00:00.000Z');
export const FAKE_WEBHOOK_TOKEN = 'token-do-provedor-falso';

/** Provedor falso: `x-fake-token` certo → eventos de `body.events`; `getCharge` devolve o que o teste pôs em `remote`. */
export class FakeWebhookProvider implements PaymentProvider {
  readonly id = 'simulador' as const;
  readonly supports: readonly ChargeKind[] = ['boleto_pix', 'pix', 'cartao_link', 'pix_automatico'];
  readonly remote = new Map<string, ProviderCharge>();
  readonly getChargeCalls: string[] = [];
  readonly configuredUrls: string[] = [];
  failConfigure = false;

  async createCharge(_input: CreateChargeInput): Promise<ProviderCharge> {
    throw new Error('não usado');
  }

  async getCharge(providerChargeId: string): Promise<ProviderCharge> {
    this.getChargeCalls.push(providerChargeId);
    const found = this.remote.get(providerChargeId);
    if (!found) throw new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'O provedor está fora do ar.');
    return { ...found };
  }

  async cancelCharge(): Promise<void> {
    return undefined;
  }

  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): PaymentWebhookEvent[] {
    if (headers['x-fake-token'] !== FAKE_WEBHOOK_TOKEN) throw new PaymentProviderError('PAYMENT_WEBHOOK_SIGNATURE_INVALID', 400, 'Assinatura do webhook inválida.');
    const body = JSON.parse(rawBody.toString('utf8')) as { events: PaymentWebhookEvent[] };
    return body.events;
  }

  async configureWebhooks(url: string): Promise<void> {
    if (this.failConfigure) throw new PaymentProviderError('PAYMENT_PROVIDER_UNAVAILABLE', 503, 'O PSP está fora do ar.');
    this.configuredUrls.push(url);
  }

  async healthCheck() {
    return { status: 'ok' as const, checkedAt: WEBHOOK_NOW.toISOString(), latencyMs: 1, message: 'ok' };
  }
}

export function webhookBody(events: PaymentWebhookEvent[], extra: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ ...extra, events }), 'utf8');
}

export const goodHeaders = { 'x-fake-token': FAKE_WEBHOOK_TOKEN };

export async function buildWebhookHarness(options: { mandates?: MandateEventsPort; executions?: PaymentExecutionEventsPort; now?: () => Date;
  logger?: PaymentWebhookLogger } = {}) {
  const now = options.now ?? (() => WEBHOOK_NOW);
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledgerRepository = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const audits: AuditEvent[] = [];
  const ledger = new FinanceLedgerService(inMemoryFinanceLedgerDeps({
    ledger: ledgerRepository, setup, parties, now,
    audit: async (event) => {
      audits.push(event);
    },
  }));
  const repository = new InMemoryPaymentWebhookRepository({ now });
  const events = new InMemoryWebhookEventsRepository({ now });
  const provider = new FakeWebhookProvider();
  const notConfigured = new Set<string>();
  const handle = (): WebhookProviderHandle => ({ provider, release: async () => undefined });
  const providers: PaymentWebhookProviders = {
    forCompany: async (scope, key) => (notConfigured.has(`${scope.companyId}|${key}`) ? null : handle()),
    forPlatform: async (key) => (notConfigured.has(`plataforma|${key}`) ? null : handle()),
  };
  const service = new PaymentWebhookService<unknown>({
    repository, owners: repository, transaction: (_scope, work) => repository.atomically(() => work('tx-memoria')), events,
    ledger: ledgerSettlementPort({ service: ledger, ledger: ledgerRepository, setup }), providers,
    audit: async (event) => {
      audits.push(event);
    },
    ...(options.mandates ? { mandates: options.mandates } : {}),
    ...(options.executions ? { executions: options.executions } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    simulatorRoute: true,
    now,
  });
  const tenant = randomUUID();
  const scopes = { a: { tenantId: tenant, companyId: randomUUID() }, b: { tenantId: tenant, companyId: randomUUID() } };
  for (const scope of Object.values(scopes)) await setup.provisionDefaults(scope);
  const party = randomUUID();
  for (const scope of Object.values(scopes)) parties.add(scope, { id: party, kind: 'pj', documentKind: 'cnpj' });

  /** Título a receber com as parcelas dadas (centavos, vencimentos); devolve os ids das parcelas. */
  async function receivable(scope: FinanceScope, installments: Array<{ dueDate: string; amountCents: number }>): Promise<string[]> {
    const total = installments.reduce((sum, item) => sum + item.amountCents, 0);
    const view = await ledger.createDocument('tx-memoria', { actorId: 'usuario-e5', access: 'system', via: 'api' }, scope, {
      direction: 'receber', partyId: party, description: 'Venda nº 555', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'usuario-e5',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: total }], installments, fineBp: 200, interestMonthlyBp: 100,
      idempotencyKey: `titulo-${randomUUID()}`,
    });
    return view.installments.map((row) => row.id);
  }

  /** Cobrança 'ativa' da parcela, como a E1 teria gravado. */
  function charge(scope: FinanceScope, installmentId: string, over: { provider?: string; providerChargeId?: string; amountCents?: number; kind?: ChargeKind;
    status?: 'criando' | 'ativa' | 'cancelada' | 'expirada' | 'falhou' | 'paga'; dueDate?: string } = {}): { id: string; providerChargeId: string; provider: string } {
    const id = randomUUID();
    const provider = over.provider ?? 'parceiro_asaas';
    const providerChargeId = over.providerChargeId ?? `pay_${id.slice(0, 12)}`;
    repository.seedCharge(scope, { id, installmentId, provider, providerChargeId, amountCents: over.amountCents ?? 40_000, kind: over.kind ?? 'boleto_pix',
      status: over.status ?? 'ativa', dueDate: over.dueDate ?? null });
    return { id, providerChargeId, provider };
  }

  async function installment(scope: FinanceScope, id: string) {
    const [row] = await ledgerRepository.lockInstallments('tx-memoria', scope, [id]);
    return row!;
  }

  async function settlements(scope: FinanceScope, installmentId: string) {
    const found = await installment(scope, installmentId);
    const aggregate = await ledgerRepository.findDocument('tx-memoria', scope, found.documentId);
    return aggregate!.settlements.filter((row) => row.installmentId === installmentId);
  }

  async function accountBalance(scope: FinanceScope, accountId = defaultBankAccountId(scope)): Promise<number> {
    return (await new LedgerBankAccountProbe(ledgerRepository).cashSummary('tx-memoria', scope, accountId)).movementCents;
  }

  return { service, repository, events, provider, providers, parties, notConfigured, audits, ledger, ledgerRepository, setup, scopes, receivable, charge, installment, settlements, accountBalance };
}

export type WebhookHarness = Awaited<ReturnType<typeof buildWebhookHarness>>;
