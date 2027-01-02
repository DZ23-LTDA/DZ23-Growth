import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../../shared/src/business-date.js';
import { businessToday } from '../../../../shared/src/finance.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { PaymentProviderError } from '../payment-provider.port.js';
import { imputePayment } from '../../finance/ledger/settlement-imputation.js';
import { ledgerProviderFeePort, providerFeeCents } from './provider-fee.js';
import { isWebhookUuid, stoppedNoticeReason } from './unapplied-payments.repository.js';

import type { AmountDue, FinanceDirection, FinancePaymentMethod } from '../../../../shared/src/finance.js';
import type { AccountingEventRecordResult } from '../../accounting-events/index.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { AccountingEventRequest, FinanceActor, FinanceLedgerService, SettleInput } from '../../finance/ledger/ledger.service.js';
import type { FinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import type { PaymentImputation } from '../../finance/ledger/settlement-imputation.js';
import type { FinanceScope, FinanceSetupRepository } from '../../finance/setup/setup.repository.js';
import type { WebhookEventsRepository } from '../../integrations/webhook-events/index.js';
import type { ChargeKind, PaymentProvider, PaymentWebhookEvent } from '../payment-provider.port.js';
import type { ProviderFeePort, ProviderFeeRecord } from './provider-fee.js';
import type {
  ChargeLookup,
  NewUnappliedPayment,
  PaymentRecheck,
  PaymentRecheckResolution,
  PaymentWebhookOwners,
  PaymentWebhookRepository,
  RecheckFailureReason,
  RefundNotice,
  RefundNoticeReason,
  StoppedNoticeReason,
  StoppedPaymentNotice,
  StoppedRefundNotice,
  UnappliedListFilter,
  UnappliedPayment,
  UnappliedReason,
  UnappliedResolution,
  WebhookCharge,
} from './unapplied-payments.repository.js';

/**
 * F3-E5: webhooks de pagamento idempotentes e "cobrança paga baixa sozinha".
 *
 * `handle(provider, rawBody, headers)` (rotas públicas `/api/webhooks/payments/:provider`, sem sessão) e
 * `handlePix(token, rawBody, headers)` (`/api/webhooks/pix/:hookToken`):
 *   1. VERIFICA a origem — nada é gravado antes; inválido → 400 sem detalhe:
 *        stripe   HMAC-SHA256 com carimbo de tempo (segredo do endpoint de Connect, `verifyStripeSignature`);
 *        parceiro token fixo no cabeçalho `asaas-access-token`, comparado em tempo constante — o da
 *                 conexão da empresa da cobrança (ou o da plataforma), achada pelo id do recurso do aviso;
 *        pix      o padrão do BCB não assina o corpo: o token secreto de 32 bytes no CAMINHO (só o SHA-256
 *                 no banco, `fin_pix_webhook_hooks`) diz a empresa; token desconhecido → 404 sem detalhe.
 *   2. Para cada evento, `record(provedor, id do evento)` (D3, função SECURITY DEFINER): repetido →
 *      `duplicado`, sem efeito.
 *   3. A empresa vem de `find_charge_owner(provedor lógico, id do provedor)` (ou do `chargeId` que o
 *      Stripe devolve no metadata; o estorno também acha pelo PaymentIntent). Desconhecida → `ignorado`,
 *      guardado. No Pix, cobrança de OUTRA empresa que não a do token → `ignorado` (nada grava na outra).
 *   4. RECONSULTA antes da baixa: `getCharge` no provedor da empresa (Pix e parceiro sempre; Stripe na
 *      sessão de Checkout). Só segue se ele confirmar 'paga'; o valor e a data são os do provedor.
 *   5. Numa transação da empresa: trava a parcela; cobrança 'paga' (compare-and-set); baixa pelo serviço do
 *      razão (B3) com `source: 'cobranca'`, `sourceRef` = id do provedor (único no banco: a segunda
 *      tentativa não cria outra), `paidOn` = dia do pagamento em Brasília, conta = `charges_account_id` (ou a
 *      padrão, com aviso), o valor pago repartido contra o devido do dia (`amountDue`); pago a menor →
 *      juros, depois multa, depois principal (F3-ARRED, CC art. 354) — a parcela fica 'parcial', ou segue
 *      'aberta' se o pago nem cobriu os encargos (baixa só de encargos). O dinheiro
 *      NUNCA some: parcela já paga, cancelada ou renegociada, cobrança já encerrada (falhou, cancelada,
 *      expirada — o gatilho da 000600 recusa 'paga' nelas) e o excedente acima do devido viram
 *      `fin_unapplied_payments` (pendente, com trilha) para uma pessoa resolver. Trilha `charge.paid`,
 *      `charge.unapplied`, `charge.refunded`, ator `sistema:cobranca`, na mesma transação, que também fecha o
 *      evento (`finishInTransaction`). Falha → evento `falhou` e 500: o provedor repete e a repetição com o
 *      mesmo corpo é aceita. REQ-F3-020: e a cobrança entra na fila de reconsulta, para a baixa não depender só do reenvio.
 *   6. `expired`/`cancelled` só mudam a cobrança se ela não estiver 'paga' (fora de ordem não desfaz o
 *      pagamento). `refunded` não estorna sozinho: cria a pendência "estorno no provedor".
 *      REQ-F3-020: o aviso de estorno é guardado (`fin_refund_notices`) antes de ser registrado e só sai da fila registrado; a pendência leva
 *      só o que falta para o total que o provedor diz já ter estornado (parcial, segundo estorno, repetido e fora de ordem).
 *   7. Eventos `mandate.*` (E6) e `payment.*` (E8) seguem pelas portas `MandateEventsPort` e
 *      `PaymentExecutionEventsPort`; sem porta ligada → `ignorado`, guardado.
 *   8. F3-TARIFA (ADR-0001 L-10): o provedor informou o LÍQUIDO (`netCents`, da reconsulta quando houver) → a tarifa
 *      (bruto − líquido) vira título a pagar em "tarifas" baixado na conta da baixa, com o evento
 *      `payment.provider_fee.recorded`, na MESMA transação (`provider-fee.ts`). A baixa segue pelo bruto. Sem líquido,
 *      nada muda; líquido inválido não derruba a baixa (só o log). No estorno, a tarifa só volta se o provedor informar
 *      a devolução (`providerFeeRefundedCents`); senão fica, com trilha.
 *
 * A conciliação (D4) liga a linha do extrato à baixa que já existe (nunca baixa de novo).
 */
export const PAYMENT_WEBHOOK_SYSTEM_ACTOR = 'sistema:cobranca';
export const PAYMENT_WEBHOOK_MAX_BYTES = 256 * 1024;
/** F3-FIX4 (5.1): primeira reconsulta do aviso "pago" não confirmado; depois 15 min dobrando até 6 h; desiste em 30 dias. */
export const PAYMENT_RECHECK_FIRST_DELAY_MS = 5 * 60_000;
export const PAYMENT_RECHECK_MAX_AGE_MS = 30 * 24 * 3600_000;
export const PAYMENT_RECHECK_BATCH = 50;

export function recheckDelayMs(attempts: number): number {
  return Math.min(6 * 3600_000, 15 * 60_000 * 2 ** Math.max(0, Math.min(attempts - 1, 10)));
}
/** REQ-F3-020: resultado de "Tentar de novo". */
export interface NoticeRetryResult {
  state: 'pago' | 'encerrado' | 'parado' | 'tentando';
  reason: StoppedNoticeReason | null;
}

/** REQ-F3-020: resultado de "Tentar de novo" num aviso de estorno. */
export interface RefundRetryResult {
  state: 'registrado' | 'pendente';
  reason: RefundNoticeReason | null;
}

const NOTICE_STATE: Record<PaymentRecheckResolution, NoticeRetryResult['state']> = { paga: 'pago', encerrada: 'encerrado', prazo_esgotado: 'parado' };

const EXPIRED_SUMMARY: Record<StoppedNoticeReason, string> = {
  sem_resposta: 'Aviso de pagamento sem confirmação: o provedor não respondeu às reconsultas em 30 dias. Confira a cobrança no provedor.',
  nao_confirmado: 'Aviso de pagamento não confirmado pelo provedor em 30 dias: confira a cobrança no provedor.',
  sem_conta: 'Pagamento sem baixa há 30 dias: a empresa não tem conta bancária ativa para recebê-lo. Cadastre a conta e tente de novo em Cobranças.',
  sem_credencial: 'Aviso de pagamento sem confirmação em 30 dias: a conexão com o provedor está desligada. Ligue em Integrações e tente de novo em Cobranças.',
  falha: 'Aviso de pagamento sem baixa há 30 dias por falha no processamento. Tente de novo em Cobranças.',
};

function recheckFailureReason(error: unknown): RecheckFailureReason {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'PAYMENT_WEBHOOK_NO_ACCOUNT') return 'sem_conta';
  if (code === 'PAYMENT_PROVIDER_NOT_CONFIGURED') return 'sem_credencial';
  return error instanceof PaymentProviderError ? 'sem_resposta' : 'falha';
}

function refundFailureReason(error: unknown): RefundNoticeReason {
  const reason = recheckFailureReason(error);
  return reason === 'sem_conta' ? 'falha' : reason;
}

/** Prazo do estorno parcial sem valor ou em processamento. Depois dele o aviso continua aberto e sendo conferido, e quem conferiu no provedor pode encerrar. */
const REFUND_NOTICE_DEADLINE_MS = 7 * 24 * 3600_000;
/** Aviso encerrado por uma pessoa sem o valor do provedor: ele ainda é perguntado, de um dia dobrando até 30, durante 180 dias. */
const DAY_MS = 24 * 3600_000;
const REFUND_RECHECK_MS = 180 * DAY_MS;
const OVER_PAID = 'valor_maior_que_o_pago' satisfies RefundNoticeReason;

/** O que o provedor mostra agora dos estornos da cobrança. */
type RefundAnswer = { total?: number; pending?: boolean };
/** Por que o aviso continua aberto depois de uma tentativa. */
type OpenRefund = 'sem_valor' | 'em_processamento' | 'valor_maior_que_o_pago';

const brl = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

/** Token do caminho do webhook do Pix: 32 bytes em base64url. */
export const PIX_HOOK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export type PaymentWebhookRouteProvider = 'stripe' | 'parceiro' | 'simulador';
export type PaymentWebhookOutcome = 'processado' | 'duplicado' | 'ignorado';

/** Eventos `mandate.*` do Pix Automático (implementada pela E6; `ownerOf` usa `find_mandate_owner`). */
export interface MandateEventsPort {
  ownerOf(provider: string, providerRef: string): Promise<FinanceScope | null>;
  apply(tx: unknown, scope: FinanceScope, event: PaymentWebhookEvent): Promise<void>;
}

/** Eventos `payment.*` do pagamento em lote (implementada pela E8; `ownerOf` usa `find_batch_payment_owner`). */
export interface PaymentExecutionEventsPort {
  ownerOf(provider: string, providerRef: string): Promise<FinanceScope | null>;
  apply(tx: unknown, scope: FinanceScope, event: PaymentWebhookEvent): Promise<void>;
}

/** Adaptador emprestado (o do Pix prende um agente mTLS até o `release`). */
export interface WebhookProviderHandle {
  provider: PaymentProvider;
  release(): Promise<void>;
}

export interface PaymentWebhookProviders {
  /** Adaptador da empresa (credencial dela): verifica e reconsulta. `null` = não configurado. */
  forCompany(scope: FinanceScope, key: string): Promise<WebhookProviderHandle | null>;
  /** Verificação sem empresa (Stripe: segredo do endpoint de Connect; parceiro: token da plataforma). `null` = não configurado. */
  forPlatform(key: string): Promise<WebhookProviderHandle | null>;
}

/** Parcela vista pela baixa (travada: `SELECT … FOR UPDATE`). */
export interface WebhookInstallmentState {
  id: string;
  documentId: string;
  status: 'aberta' | 'parcial' | 'paga' | 'cancelada' | 'renegociada';
  amountCents: number;
  paidCents: number;
  direction: FinanceDirection;
  documentStatus: 'ativo' | 'cancelado' | 'renegociado';
}

/** O que a baixa usa do razão (B3). F3-TARIFA: e a tarifa do provedor (`ProviderFeePort`). */
export interface SettlementPort<Tx> extends ProviderFeePort<Tx> {
  installment(tx: Tx, scope: FinanceScope, installmentId: string): Promise<WebhookInstallmentState | null>;
  amountDue(tx: Tx, scope: FinanceScope, installmentId: string, payDate: string): Promise<AmountDue>;
  settle(tx: Tx, scope: FinanceScope, actor: FinanceActor, input: SettleInput): Promise<{ settlementId: string; installmentStatus: string }>;
  /** Conta das cobranças (`charges_account_id`) ou a padrão (`fallback: true`, com aviso). `null` sem nenhuma. */
  chargesAccount(tx: Tx, scope: FinanceScope): Promise<{ accountId: string; fallback: boolean } | null>;
  /** F3-AE: evento contábil do fato (pagamento sem título, estorno no provedor), na transação do aviso. */
  recordEvent(tx: Tx, scope: FinanceScope, request: AccountingEventRequest): Promise<AccountingEventRecordResult>;
  /** F3-FIX16 (A2): fuso de negócio da empresa, na transação (o dia do pagamento é o dela). Sem isto: America/Sao_Paulo. */
  timeZone?(tx: Tx, scope: FinanceScope): Promise<string>;
}

export interface PaymentWebhookServiceDeps<Tx> {
  repository: PaymentWebhookRepository<Tx>;
  owners: PaymentWebhookOwners;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  events: WebhookEventsRepository;
  ledger: SettlementPort<Tx>;
  providers: PaymentWebhookProviders;
  /** Grava na trilha, na transação da mudança (o evento já traz `scope`, `actorKind` e `actorId`). */
  audit(event: AuditEvent, tx: Tx): Promise<void>;
  mandates?: MandateEventsPort;
  executions?: PaymentExecutionEventsPort;
  /** Aceita a rota `/api/webhooks/payments/simulador` (só fora de produção, com o parceiro no simulador). */
  simulatorRoute?: boolean;
  now?: () => Date;
  /** F3-FIX7b (9): log estruturado das falhas que não derrubam o aviso (só campos fixos; nunca id, corpo ou mensagem). */
  logger?: PaymentWebhookLogger;
}

export interface PaymentWebhookLogger {
  warn(fields: Record<string, string>, message: string): void;
}

/** Código seguro para o log: SQLSTATE/código da aplicação; o resto (mensagem com SQL ou dado) vira `UNKNOWN`. */
function safeErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'UNKNOWN';
}

export type PaymentWebhookErrorCode =
  | 'PAYMENT_WEBHOOK_SIGNATURE_INVALID'
  | 'PAYMENT_WEBHOOK_PAYLOAD_TOO_LARGE'
  | 'PAYMENT_WEBHOOK_NOT_FOUND'
  | 'PAYMENT_PROVIDER_NOT_CONFIGURED'
  | 'PAYMENT_WEBHOOK_CHARGE_CONFLICT'
  | 'PAYMENT_WEBHOOK_NO_ACCOUNT'
  | 'PAYMENT_NOTICE_NOT_FOUND'
  | 'UNAPPLIED_PAYMENT_NOT_FOUND'
  | 'UNAPPLIED_PAYMENT_ALREADY_RESOLVED'
  | 'UNAPPLIED_INSTALLMENT_REQUIRED'
  | 'UNAPPLIED_INSTALLMENT_NOT_ALLOWED'
  | 'REFUND_NOTICE_TOO_EARLY'
  | 'UNKNOWN_REFUND_NOT_FOUND'
  | 'UNAPPLIED_REFUND_NOT_APPLICABLE'
  | 'UNAPPLIED_AMOUNT_EXCEEDS_DUE'
  | 'FINANCE_INSTALLMENT_NOT_FOUND'
  | 'INSTALLMENT_NOT_OPEN'
  | 'PIX_WEBHOOK_SETUP_FAILED';

const ERRORS: Record<PaymentWebhookErrorCode, { status: number; message: string }> = {
  PAYMENT_WEBHOOK_SIGNATURE_INVALID: { status: 400, message: 'Aviso recusado.' },
  PAYMENT_WEBHOOK_PAYLOAD_TOO_LARGE: { status: 413, message: 'Aviso maior que 256 KB.' },
  PAYMENT_WEBHOOK_NOT_FOUND: { status: 404, message: 'Route not found.' },
  PAYMENT_PROVIDER_NOT_CONFIGURED: { status: 503, message: 'Pronto, aguardando credencial: este provedor de pagamento não está ligado neste ambiente.' },
  PAYMENT_WEBHOOK_CHARGE_CONFLICT: { status: 409, message: 'A cobrança mudou enquanto o aviso era processado. O provedor vai repetir o aviso.' },
  PAYMENT_WEBHOOK_NO_ACCOUNT: { status: 409, message: 'A empresa não tem conta bancária ativa para receber a baixa da cobrança. Cadastre uma conta em Financeiro > Contas.' },
  PAYMENT_NOTICE_NOT_FOUND: { status: 404, message: 'Aviso de pagamento não encontrado nesta empresa. Atualize a lista.' },
  UNAPPLIED_PAYMENT_NOT_FOUND: { status: 404, message: 'Pagamento sem título não encontrado nesta empresa.' },
  UNAPPLIED_PAYMENT_ALREADY_RESOLVED: { status: 409, message: 'Este pagamento sem título já foi resolvido.' },
  UNAPPLIED_INSTALLMENT_REQUIRED: { status: 422, message: 'Escolha a parcela que vai receber este pagamento.' },
  UNAPPLIED_INSTALLMENT_NOT_ALLOWED: { status: 422, message: 'A parcela só vale para "aplicar em outra parcela". Tire a parcela ou mude a resolução.' },
  UNAPPLIED_REFUND_NOT_APPLICABLE: { status: 422, message: 'Este dinheiro já voltou ao cliente: não dá para aplicar em outra parcela. Marque como devolvido. Se voltou o valor todo, estorne também a baixa no Financeiro.' },
  UNKNOWN_REFUND_NOT_FOUND: { status: 404, message: 'Este estorno não está mais na lista. Atualize a página.' },
  REFUND_NOTICE_TOO_EARLY: { status: 409, message: 'O DZ23 ainda está conferindo este estorno com o provedor. Dá para encerrar à mão 7 dias depois do aviso.' },
  UNAPPLIED_AMOUNT_EXCEEDS_DUE: { status: 422, message: 'O valor recebido passa do que esta parcela deve hoje. Escolha outra parcela ou marque como crédito do cliente.' },
  FINANCE_INSTALLMENT_NOT_FOUND: { status: 404, message: 'Parcela não encontrada nesta empresa.' },
  INSTALLMENT_NOT_OPEN: { status: 409, message: 'Esta parcela não está em aberto: escolha uma parcela a receber em aberto ou paga em parte.' },
  PIX_WEBHOOK_SETUP_FAILED: { status: 502, message: 'O PSP do Pix não aceitou o endereço do aviso. Confira a conexão do Pix em Integrações e tente de novo.' },
};

export class PaymentWebhookError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: PaymentWebhookErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'PaymentWebhookError';
    this.statusCode = ERRORS[code].status;
  }
}

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const KEY_BY_ROUTE: Record<PaymentWebhookRouteProvider, string> = { stripe: 'stripe', parceiro: 'parceiro_asaas', simulador: 'parceiro_asaas' };
const METHOD_BY_KIND: Record<ChargeKind, FinancePaymentMethod> = { boleto_pix: 'boleto_pix', pix: 'pix', pix_automatico: 'pix_automatico', cartao_link: 'link_cartao' };

function sameScope(a: FinanceScope, b: FinanceScope): boolean {
  return a.tenantId === b.tenantId && a.companyId === b.companyId;
}

/**
 * Dia do pagamento no fuso de negócio da EMPRESA (F3-FIX16/A2; F3-FUSO, padrão America/Sao_Paulo) — data pura vem como
 * está — e o instante para gravar. Quem chama lê o fuso na transação da empresa (`SettlementPort.timeZone`).
 */
export function paymentDay(paidAt: string, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): { paidOn: string; paidAtIso: string } {
  if (DATE.test(paidAt)) return { paidOn: paidAt, paidAtIso: new Date(`${paidAt}T12:00:00.000-03:00`).toISOString() };
  const instant = new Date(paidAt);
  if (Number.isNaN(instant.getTime())) throw new PaymentWebhookError('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
  return { paidOn: businessToday(instant, timeZone), paidAtIso: instant.toISOString() };
}

/**
 * Repartição do valor pago contra o devido do dia (`amountDue`, já sem os encargos pagos adiantado). F3-ARRED
 * (CC art. 354; PEND-13): pago a menor → juros, depois multa, depois principal (`imputePayment`).
 */
export function splitPayment(paidCents: number, openCents: number, due: AmountDue): PaymentImputation {
  return imputePayment(paidCents, openCents, due);
}

function blockedReason(installment: WebhookInstallmentState): UnappliedReason | null {
  if (installment.status === 'cancelada' || installment.documentStatus === 'cancelado') return 'titulo_cancelado';
  if (installment.status === 'renegociada' || installment.documentStatus === 'renegociado') return 'titulo_renegociado';
  if (installment.status === 'paga' || installment.direction !== 'receber') return 'titulo_pago';
  return null;
}

const REASON_TEXT: Record<UnappliedReason, string> = {
  titulo_pago: 'a parcela já estava paga',
  titulo_cancelado: 'a parcela foi cancelada',
  titulo_renegociado: 'a parcela foi renegociada',
  valor_maior: 'o valor pago passou do devido',
  cobranca_encerrada: 'a cobrança já estava encerrada (falhou, cancelada ou expirada)',
  estorno_no_provedor: 'o pagamento foi estornado no provedor',
};

type ChargeEndEvent = Extract<PaymentWebhookEvent, { type: 'charge.cancelled' | 'charge.expired' | 'charge.refunded' }>;

type EventContext = {
  key: string;
  sha: string;
  /** Empresa do token do Pix: cobrança de outra empresa é ignorada. */
  fixedScope?: FinanceScope;
  /** Pix e parceiro não assinam com HMAC: reconsultar sempre. */
  reconsult: boolean;
  /** PaymentIntent da sessão de Checkout paga (Stripe), para achar o estorno sem chargeId. */
  paymentRef: string | null;
};

export class PaymentWebhookService<Tx = unknown> {
  constructor(private readonly deps: PaymentWebhookServiceDeps<Tx>) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /* ------------------------------------------------------------------------------ entrada pública */

  async handle(provider: string, rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): Promise<{ status: PaymentWebhookOutcome }> {
    if (provider !== 'stripe' && provider !== 'parceiro' && !(provider === 'simulador' && this.deps.simulatorRoute === true)) {
      throw new PaymentWebhookError('PAYMENT_WEBHOOK_NOT_FOUND');
    }
    this.assertSize(rawBody);
    const key = KEY_BY_ROUTE[provider];
    let handle: WebhookProviderHandle | null;
    if (provider === 'stripe') {
      handle = await this.deps.providers.forPlatform(key);
    } else {
      // O token do parceiro é da EMPRESA: acha a empresa pelo recurso do aviso (só leitura) antes de verificar.
      const owner = await this.peekPartnerOwner(key, rawBody);
      handle = (owner ? await this.deps.providers.forCompany(owner, key) : null) ?? await this.deps.providers.forPlatform(key);
    }
    if (!handle) throw new PaymentWebhookError('PAYMENT_PROVIDER_NOT_CONFIGURED');
    const events = await this.verify(handle, rawBody, headers);
    return this.processAll(events, {
      key, sha: sha256(rawBody), reconsult: provider !== 'stripe',
      paymentRef: provider === 'stripe' ? stripePaymentIntentOf(rawBody) : null,
    });
  }

  async handlePix(hookToken: string, rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): Promise<{ status: PaymentWebhookOutcome }> {
    if (typeof hookToken !== 'string' || !PIX_HOOK_TOKEN_PATTERN.test(hookToken)) throw new PaymentWebhookError('PAYMENT_WEBHOOK_NOT_FOUND');
    const scope = await this.deps.owners.pixHookOwner(sha256(hookToken));
    if (!scope) throw new PaymentWebhookError('PAYMENT_WEBHOOK_NOT_FOUND');
    this.assertSize(rawBody);
    const handle = await this.deps.providers.forCompany(scope, 'pix_bcb');
    if (!handle) throw new PaymentWebhookError('PAYMENT_PROVIDER_NOT_CONFIGURED');
    const events = await this.verify(handle, rawBody, headers);
    return this.processAll(events, { key: 'pix_bcb', sha: sha256(rawBody), fixedScope: scope, reconsult: true, paymentRef: null });
  }

  private assertSize(rawBody: Buffer): void {
    if (!Buffer.isBuffer(rawBody)) throw new PaymentWebhookError('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
    if (rawBody.length > PAYMENT_WEBHOOK_MAX_BYTES) throw new PaymentWebhookError('PAYMENT_WEBHOOK_PAYLOAD_TOO_LARGE');
  }

  private async verify(handle: WebhookProviderHandle, rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): Promise<PaymentWebhookEvent[]> {
    try {
      return handle.provider.verifyWebhook(rawBody, headers);
    } catch (error) {
      if (error instanceof PaymentProviderError && (error.code === 'PAYMENT_WEBHOOK_SIGNATURE_INVALID' || error.statusCode === 400)) {
        throw new PaymentWebhookError('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
      }
      throw error;
    } finally {
      await handle.release().catch(() => undefined);
    }
  }

  /** Empresa do recurso do aviso do parceiro (cobrança `payment.id`, pagamento `bill`/`transfer` pela E8). Só leitura. */
  private async peekPartnerOwner(key: string, rawBody: Buffer): Promise<FinanceScope | null> {
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return null;
    }
    if (!isRecord(body)) return null;
    const idOf = (value: unknown) => (isRecord(value) && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 255 ? value.id : null);
    const paymentId = idOf(body.payment);
    // F3-FIX6: falha na busca não derruba o aviso (cai na conexão da plataforma, como `ownerOf` abaixo).
    // F3-FIX7b (9): mas fica no log estruturado (provedor, tipo da busca e código; sem o id nem a mensagem).
    if (paymentId) return this.deps.owners.chargeOwner(key, paymentId).catch((error: unknown) => this.ownerLookupFailed(key, 'charge', error));
    const billId = idOf(body.bill);
    const transferId = idOf(body.transfer);
    const ref = billId ? `bill:${billId}` : transferId ? `transfer:${transferId}` : null;
    if (ref && this.deps.executions) return this.deps.executions.ownerOf(key, ref).catch((error: unknown) => this.ownerLookupFailed(key, 'execution', error));
    return null;
  }

  private ownerLookupFailed(provider: string, lookup: 'charge' | 'execution', error: unknown): null {
    try {
      this.deps.logger?.warn({ event: 'payment_webhook.owner_lookup_failed', provider, lookup, code: safeErrorCode(error) },
        'aviso de pagamento: falha ao achar a empresa do recurso; segue pela conexão da plataforma');
    } catch {
      // O log nunca derruba o aviso.
    }
    return null;
  }

  private async processAll(events: PaymentWebhookEvent[], context: EventContext): Promise<{ status: PaymentWebhookOutcome }> {
    const outcomes: PaymentWebhookOutcome[] = [];
    for (const event of events) outcomes.push(await this.processEvent(event, context));
    if (outcomes.includes('processado')) return { status: 'processado' };
    if (outcomes.length > 0 && outcomes.every((outcome) => outcome === 'duplicado')) return { status: 'duplicado' };
    return { status: 'ignorado' };
  }

  private async processEvent(event: PaymentWebhookEvent, context: EventContext): Promise<PaymentWebhookOutcome> {
    const recorded = await this.deps.events.record(context.key, event.eventId, context.sha);
    if (!recorded.inserted) return 'duplicado';
    try {
      switch (event.type) {
        case 'charge.paid':
          return await this.paid(event, context);
        case 'charge.cancelled':
        case 'charge.expired':
          return await this.ended(event, context);
        case 'charge.refunded':
          return await this.refunded(event, context);
        case 'mandate.authorized':
        case 'mandate.rejected':
        case 'mandate.cancelled':
          return await this.throughPort(this.deps.mandates, event.providerMandateId, event, context, 'MANDATE_UNKNOWN');
        case 'payment.executed':
        case 'payment.failed':
          return await this.throughPort(this.deps.executions, event.providerPaymentId, event, context, 'PAYMENT_UNKNOWN');
        default:
          return await this.ignore(context, (event as { eventId: string }).eventId, 'EVENT_NOT_HANDLED');
      }
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      await this.deps.events.finish(context.key, event.eventId, 'falhou', typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'WEBHOOK_PROCESSING_FAILED')
        .catch(() => undefined);
      if (event.type === 'charge.paid') {
        await this.keepForRecheck(event, context).catch((failure: unknown) => {
          this.deps.logger?.warn({ event: 'payment_webhook.recheck_enqueue_failed', provider: context.key, code: safeErrorCode(failure) },
            'aviso de pagamento: não deu para guardar a reconsulta; fica o reenvio do provedor');
        });
      }
      throw error;
    }
  }

  private async ignore(context: EventContext, eventId: string, code: string, scope?: FinanceScope): Promise<'ignorado'> {
    await this.deps.events.finish(context.key, eventId, 'ignorado', code, scope);
    return 'ignorado';
  }

  /** Empresa da cobrança do evento: pelo `chargeId` (Stripe) e depois pelo id do provedor (ou o PaymentIntent). */
  private async chargeScope(event: { providerChargeId: string; chargeId?: string }, context: EventContext): Promise<FinanceScope | null> {
    let scope: FinanceScope | null = null;
    if (event.chargeId && isWebhookUuid(event.chargeId)) scope = await this.deps.owners.chargeOwnerById(context.key, event.chargeId);
    scope ??= await this.deps.owners.chargeOwner(context.key, event.providerChargeId);
    if (scope && context.fixedScope && !sameScope(scope, context.fixedScope)) return null;
    return scope;
  }

  private lookupOf(event: { providerChargeId: string; chargeId?: string }, context: EventContext): ChargeLookup {
    return event.chargeId && isWebhookUuid(event.chargeId) ? { chargeId: event.chargeId.toLowerCase() } : { provider: context.key, providerRef: event.providerChargeId };
  }

  private auditEvent(scope: FinanceScope, event: Omit<AuditEvent, 'scope' | 'actorKind' | 'actorId'>): AuditEvent {
    return { ...event, scope, actorKind: 'system', actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR };
  }

  /* ------------------------------------------------------------------------------ pago */

  private async paid(event: Extract<PaymentWebhookEvent, { type: 'charge.paid' }>, context: EventContext): Promise<PaymentWebhookOutcome> {
    const scope = await this.chargeScope(event, context);
    if (!scope) return this.ignore(context, event.eventId, 'CHARGE_UNKNOWN');

    let paidCents = event.paidCents;
    let paidAt = event.paidAt;
    let netCents = event.netCents;
    if (context.reconsult || event.providerChargeId.startsWith('cs_')) {
      const handle = await this.deps.providers.forCompany(scope, context.key);
      if (!handle) throw new PaymentWebhookError('PAYMENT_PROVIDER_NOT_CONFIGURED');
      let found;
      try {
        found = await handle.provider.getCharge(event.providerChargeId);
      } finally {
        await handle.release().catch(() => undefined);
      }
      if (found.status !== 'paga') {
        // F3-FIX4 (5.1): o provedor ainda diz "ativa" — o aviso pode ter chegado antes da compensação. Fica
        // `ignorado` (nada de baixa sem a confirmação do provedor), mas a reconsulta é agendada: a rotina
        // `cobranca-reconsulta-pagamento` pergunta de novo e dá a baixa quando ele confirmar.
        if (found.status === 'ativa') return this.scheduleRecheck(scope, event, context);
        return this.ignore(context, event.eventId, 'PAYMENT_NOT_CONFIRMED', scope);
      }
      // F3-TARIFA: o líquido anda junto com o bruto: valor da reconsulta → líquido da reconsulta (ausente = não informado).
      netCents = found.paidCents !== undefined ? found.netCents : found.netCents ?? netCents;
      paidCents = found.paidCents ?? paidCents;
      paidAt = found.paidAt ?? paidAt;
    }
    return this.settleConfirmed(scope, event, context, paidCents, paidAt, netCents);
  }

  /** F3-FIX4 (5.1): grava a reconsulta (cobrança 'criando'/'ativa' desta empresa) e fecha o aviso como `ignorado`. */
  private async scheduleRecheck(scope: FinanceScope, event: Extract<PaymentWebhookEvent, { type: 'charge.paid' }>, context: EventContext): Promise<'ignorado'> {
    return this.deps.transaction(scope, async (tx) => {
      await this.queueRecheck(tx, scope, event, context);
      await this.deps.events.finishInTransaction(tx, context.key, event.eventId, 'ignorado', 'PAYMENT_NOT_CONFIRMED', scope);
      return 'ignorado' as const;
    });
  }

  /** Uma reconsulta por cobrança viva; encerrada ou paga não entra. */
  private async queueRecheck(tx: Tx, scope: FinanceScope, event: Extract<PaymentWebhookEvent, { type: 'charge.paid' }>, context: EventContext): Promise<void> {
    const at = this.now();
    const charge = await this.deps.repository.findCharge(tx, scope, this.lookupOf(event, context));
    if (!charge || (charge.status !== 'criando' && charge.status !== 'ativa')) return;
    await this.deps.repository.scheduleRecheck(tx, scope, { chargeId: charge.id, provider: context.key, providerChargeId: charge.providerChargeId ?? event.providerChargeId,
      at: at.toISOString(), nextCheckAt: new Date(at.getTime() + PAYMENT_RECHECK_FIRST_DELAY_MS).toISOString(), actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR });
  }

  /** REQ-F3-020: o aviso falhou ao ser aplicado; a rotina pergunta de novo ao provedor mesmo que ele não reenvie. */
  private async keepForRecheck(event: Extract<PaymentWebhookEvent, { type: 'charge.paid' }>, context: EventContext): Promise<void> {
    const scope = await this.chargeScope(event, context);
    if (scope) await this.deps.transaction(scope, (tx) => this.queueRecheck(tx, scope, event, context));
  }

  /**
   * F3-FIX4 (5.1): rotina `cobranca-reconsulta-pagamento`. Para cada reconsulta vencida da empresa: cobrança que já
   * não está viva → encerrada; o provedor confirma 'paga' → a MESMA baixa do aviso (trava a parcela, compare-and-set
   * da cobrança, chave `cobranca:<id>`: nunca em dobro, nem com o aviso atrasado); 'cancelada'/'expirada' →
   * encerrada; ainda 'ativa' → de novo mais tarde (15 min, dobrando até 6 h), até 30 dias do primeiro aviso. Falha
   * de uma não para as outras (fica para a próxima rodada).
   */
  async recheckPending(scope: FinanceScope, options: { limit?: number; checkpoint?: () => Promise<void> } = {}): Promise<{ checked: number; settled: number; failed: number; errors: string[] }> {
    const now = this.now();
    const due = await this.deps.transaction(scope, (tx) => this.deps.repository.listDueRechecks(tx, scope, now.toISOString(), options.limit ?? PAYMENT_RECHECK_BATCH));
    const report = { checked: 0, settled: 0, failed: 0, errors: [] as string[] };
    for (const item of due) {
      await options.checkpoint?.();
      try {
        if (await this.recheckOne(scope, item, now)) report.settled += 1;
        report.checked += 1;
      } catch (error) {
        report.failed += 1;
        const code = (error as { code?: unknown }).code;
        report.errors.push(typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'PAYMENT_RECHECK_FAILED');
        await this.recheckFailed(scope, item, now, error);
      }
    }
    return report;
  }

  /**
   * F3-FIX7b (1): o provedor falhando SEMPRE não pode deixar a reconsulta viva para sempre. Passado o prazo (30 dias do primeiro
   * aviso) ela encerra como `prazo_esgotado` (com trilha), como quando o provedor responde "ativa" até o fim; antes do prazo, tenta
   * de novo mais tarde. REQ-F3-020: o motivo fica gravado para quem acompanha os recebimentos.
   */
  private async recheckFailed(scope: FinanceScope, item: PaymentRecheck, now: Date, error: unknown): Promise<void> {
    const expired = now.getTime() - Date.parse(item.firstNoticeAt) >= PAYMENT_RECHECK_MAX_AGE_MS;
    const reason = recheckFailureReason(error);
    await this.deps.transaction(scope, async (tx) => {
      if (expired) {
        await this.expireRecheck(tx, scope, item, now, reason);
        return;
      }
      await this.deps.repository.updateRecheck(tx, scope, item.chargeId, {
        attempts: item.attempts + 1, lastProviderStatus: reason, nextCheckAt: new Date(now.getTime() + recheckDelayMs(item.attempts + 1)).toISOString(),
        actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR,
      });
    }).catch((failure: unknown) => {
      // F3-FIX9 (6): a gravação falhou (o item segue na fila e volta na próxima rodada); fica o sinal no log, só com
      // campos fixos (nunca id da cobrança, corpo ou mensagem do erro).
      this.deps.logger?.warn({ event: 'payment_webhook.recheck_update_failed', step: expired ? 'expirar' : 'reagendar', code: safeErrorCode(failure) },
        'reconsulta do pagamento: não deu para gravar o resultado da rodada');
    });
  }

  async listStoppedNotices(scope: FinanceScope): Promise<StoppedPaymentNotice[]> {
    return this.deps.transaction(scope, (tx) => this.deps.repository.listStoppedNotices(tx, scope));
  }

  /**
   * REQ-F3-020/022: "Tentar de novo" de uma pessoa autorizada. Não reaplica o corpo do aviso nem lança valor: pergunta ao provedor a
   * situação da cobrança, pelo mesmo caminho da rotina (a baixa é uma por cobrança, com clique duplo, rotina ou aviso atrasado junto).
   * O pedido vai para a trilha antes da pergunta. Já resolvida → devolve a situação, sem perguntar de novo.
   */
  async retryStoppedNotice(actor: { actorId: string; audit(event: Omit<AuditEvent, 'scope'>, tx: Tx): Promise<void> }, scope: FinanceScope, chargeId: string): Promise<NoticeRetryResult> {
    const now = this.now();
    const item = await this.deps.transaction(scope, async (tx) => {
      const row = await this.deps.repository.findRecheck(tx, scope, chargeId);
      if (!row) throw new PaymentWebhookError('PAYMENT_NOTICE_NOT_FOUND');
      if (row.resolution !== null && row.resolution !== 'prazo_esgotado') return null;
      // Se este processo parar no meio, a rotina retoma daqui a 15 minutos.
      await this.deps.repository.reopenRecheck(tx, scope, row.chargeId, { nextCheckAt: new Date(now.getTime() + recheckDelayMs(1)).toISOString(), actorId: actor.actorId });
      await actor.audit({
        action: 'charge.payment_recheck_retried', resource: 'charges', recordId: row.chargeId, summary: 'Pediu nova conferência do pagamento no provedor',
        before: { state: row.resolution === null ? 'tentando' : 'parado', reason: stoppedNoticeReason(row.lastProviderStatus), attempts: row.attempts },
      }, tx);
      return row;
    });
    if (item) {
      try {
        await this.recheckOne(scope, item, now);
      } catch (error) {
        await this.recheckFailed(scope, item, now, error);
      }
    }
    const [after, charge] = await this.deps.transaction(scope, async (tx) => [
      await this.deps.repository.findRecheck(tx, scope, chargeId), await this.deps.repository.findCharge(tx, scope, { chargeId })] as const);
    // Dois pedidos juntos: vale a cobrança já paga, não o motivo da tentativa que perdeu.
    const state = charge?.status === 'paga' ? 'pago' : after?.resolution ? NOTICE_STATE[after.resolution] : 'tentando';
    return { state, reason: state === 'parado' || state === 'tentando' ? stoppedNoticeReason(after?.lastProviderStatus ?? null) : null };
  }

  /**
   * Encerra a reconsulta como `prazo_esgotado` e grava a trilha, na mesma transação. F3-FIX9 (6): a tentativa desta
   * rodada é gravada no registro (`attempts + 1`), o mesmo número que a trilha mostra.
   */
  private async expireRecheck(tx: Tx, scope: FinanceScope, item: PaymentRecheck, now: Date, lastProviderStatus: string): Promise<void> {
    await this.deps.repository.updateRecheck(tx, scope, item.chargeId, { resolvedAt: now.toISOString(), resolution: 'prazo_esgotado', lastProviderStatus,
      attempts: item.attempts + 1, actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR });
    await this.deps.audit(this.auditEvent(scope, {
      action: 'charge.payment_recheck_expired', resource: 'charges', recordId: item.chargeId,
      summary: EXPIRED_SUMMARY[stoppedNoticeReason(lastProviderStatus)],
      after: { attempts: item.attempts + 1, firstNoticeAt: item.firstNoticeAt, lastProviderStatus },
    }), tx);
  }

  private async recheckOne(scope: FinanceScope, item: PaymentRecheck, now: Date): Promise<boolean> {
    const resolve = (resolution: PaymentRecheckResolution, lastProviderStatus: string | null) => this.deps.transaction(scope, (tx) => this.deps.repository.updateRecheck(tx, scope,
      item.chargeId, { resolvedAt: now.toISOString(), resolution, lastProviderStatus, actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR }));
    const charge = await this.deps.transaction(scope, (tx) => this.deps.repository.findCharge(tx, scope, { chargeId: item.chargeId }));
    if (!charge || (charge.status !== 'criando' && charge.status !== 'ativa')) {
      await resolve('encerrada', null);
      return false;
    }
    const handle = await this.deps.providers.forCompany(scope, item.provider);
    if (!handle) throw new PaymentWebhookError('PAYMENT_PROVIDER_NOT_CONFIGURED');
    let found;
    try {
      found = await handle.provider.getCharge(charge.providerChargeId ?? item.providerChargeId);
    } finally {
      await handle.release().catch(() => undefined);
    }
    if (found.status === 'paga') {
      await this.settleConfirmed(scope, { eventId: `recheck:${charge.id}`, providerChargeId: charge.providerChargeId ?? item.providerChargeId, chargeId: charge.id },
        { key: item.provider, sha: '', reconsult: true, paymentRef: null }, found.paidCents ?? charge.amountCents, found.paidAt ?? now.toISOString(),
        found.paidCents !== undefined ? found.netCents : undefined);
      await resolve('paga', 'paga');
      return true;
    }
    if (found.status !== 'ativa') {
      await resolve('encerrada', found.status);
      return false;
    }
    if (now.getTime() - Date.parse(item.firstNoticeAt) >= PAYMENT_RECHECK_MAX_AGE_MS) {
      await this.deps.transaction(scope, (tx) => this.expireRecheck(tx, scope, item, now, found.status));
      return false;
    }
    await this.deps.transaction(scope, (tx) => this.deps.repository.updateRecheck(tx, scope, item.chargeId, {
      attempts: item.attempts + 1, lastProviderStatus: found.status, nextCheckAt: new Date(now.getTime() + recheckDelayMs(item.attempts + 1)).toISOString(),
      actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR,
    }));
    return false;
  }

  /** F3-FIX16 (A2): fuso de negócio da empresa na transação dela (padrão America/Sao_Paulo). */
  private async zoneOf(tx: Tx, scope: FinanceScope): Promise<string> {
    return this.deps.ledger.timeZone ? this.deps.ledger.timeZone(tx, scope) : DEFAULT_BUSINESS_TIME_ZONE;
  }

  /** A baixa de um pagamento que o provedor confirmou (aviso ou reconsulta da rotina). */
  private async settleConfirmed(scope: FinanceScope, event: { eventId: string; providerChargeId: string; chargeId?: string }, context: EventContext,
    paidCents: number, paidAt: string, netCents?: number): Promise<PaymentWebhookOutcome> {
    if (!Number.isSafeInteger(paidCents) || paidCents < 1) throw new PaymentWebhookError('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
    paymentDay(paidAt); // valida o instante antes de abrir a transação (o dia sai no fuso da empresa, lá dentro).
    const feeCents = providerFeeCents(paidCents, netCents);
    // F3-FIX10: líquido 0 (tarifa = bruto) também é inválido. O log leva só o provedor e o código (nada de valor, id ou pessoa).
    if (feeCents === null) this.warn({ event: 'payment_webhook.provider_fee_invalid', provider: context.key, code: netCents === 0 ? 'NET_ZERO_OR_FULL_FEE' : 'NET_OUT_OF_RANGE' },
      'aviso de pagamento: líquido informado pelo provedor fora de 1..bruto; a baixa segue pelo bruto, sem tarifa');
    const fee = { grossCents: paidCents, netCents: netCents ?? paidCents, feeCents: feeCents ?? 0 };

    return this.deps.transaction(scope, async (tx) => {
      const { paidOn, paidAtIso } = paymentDay(paidAt, await this.zoneOf(tx, scope));
      const seen = await this.deps.repository.findCharge(tx, scope, this.lookupOf(event, context));
      if (!seen) {
        await this.deps.events.finishInTransaction(tx, context.key, event.eventId, 'ignorado', 'CHARGE_UNKNOWN', scope);
        return 'ignorado';
      }
      // A parcela é travada ANTES de reler a cobrança: dois avisos do mesmo pagamento esperam aqui.
      const installment = await this.deps.ledger.installment(tx, scope, seen.installmentId);
      const charge = (await this.deps.repository.findCharge(tx, scope, { chargeId: seen.id }))!;
      const providerChargeId = charge.providerChargeId ?? event.providerChargeId;
      const base = { chargeId: charge.id, installmentId: charge.installmentId, provider: context.key, providerChargeId, paidAt: paidAtIso, paidOn };

      if (charge.status === 'paga') {
        await this.deps.events.finishInTransaction(tx, context.key, event.eventId, 'ignorado', 'CHARGE_ALREADY_PAID', scope);
        return 'duplicado';
      }
      if (charge.status !== 'criando' && charge.status !== 'ativa') {
        // falhou/cancelada/expirada: o gatilho recusa 'paga'; o dinheiro vira pendência.
        const reason = (installment ? blockedReason(installment) : null) ?? 'cobranca_encerrada';
        await this.unapplied(tx, scope, { ...base, amountCents: paidCents, reason }, charge);
        await this.providerFee(tx, scope, charge, providerChargeId, context, paidOn, fee, null, null);
        await this.completeRefund(tx, scope, { ...base, paidCents }, charge);
        await this.deps.events.finishInTransaction(tx, context.key, event.eventId, 'processado', undefined, scope);
        return 'processado';
      }

      const marked = await this.deps.repository.markChargePaid(tx, scope, charge.id, charge.status, {
        paidAt: paidAtIso, paidCents, paymentRef: context.paymentRef, actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR,
      });
      if (!marked) throw new PaymentWebhookError('PAYMENT_WEBHOOK_CHARGE_CONFLICT');
      await this.deps.audit(this.auditEvent(scope, {
        action: 'charge.paid', resource: 'charges', recordId: charge.id, summary: `Cobrança paga no provedor (${context.key})`,
        before: { status: charge.status }, after: { status: 'paga', paidCents, paidOn, providerChargeId },
      }), tx);

      const blocked = installment ? blockedReason(installment) : 'titulo_cancelado';
      if (blocked || !installment) {
        await this.unapplied(tx, scope, { ...base, amountCents: paidCents, reason: blocked ?? 'titulo_cancelado' }, charge);
        await this.providerFee(tx, scope, charge, providerChargeId, context, paidOn, fee, null, null);
        await this.completeRefund(tx, scope, { ...base, paidCents }, charge);
        await this.deps.events.finishInTransaction(tx, context.key, event.eventId, 'processado', undefined, scope);
        return 'processado';
      }

      const openCents = installment.amountCents - installment.paidCents;
      const due = await this.deps.ledger.amountDue(tx, scope, installment.id, paidOn);
      const split = splitPayment(paidCents, openCents, due);
      const account = await this.deps.ledger.chargesAccount(tx, scope);
      if (!account) throw new PaymentWebhookError('PAYMENT_WEBHOOK_NO_ACCOUNT');
      const settled = await this.deps.ledger.settle(tx, scope, { actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR, access: 'system', via: 'cobranca' }, {
        installmentId: installment.id, paidOn, bankAccountId: account.accountId, method: METHOD_BY_KIND[charge.kind] ?? 'outro',
        principalCents: split.principalCents, fineCents: split.fineCents, interestCents: split.interestCents, discountCents: split.discountCents,
        source: 'cobranca', sourceRef: providerChargeId.slice(0, 200), idempotencyKey: `cobranca:${charge.id}`,
      });
      if (account.fallback) {
        await this.deps.audit(this.auditEvent(scope, {
          action: 'charge.paid.account_fallback', resource: 'charges', recordId: charge.id,
          summary: 'Baixa da cobrança na conta padrão: a empresa não tem conta de cobranças ativa configurada. Ajuste em Financeiro > Configurações.',
          after: { bankAccountId: account.accountId, settlementId: settled.settlementId },
        }), tx);
      }
      if (split.excessCents > 0) {
        await this.unapplied(tx, scope, { ...base, amountCents: split.excessCents, reason: 'valor_maior' }, charge);
      }
      await this.providerFee(tx, scope, charge, providerChargeId, context, paidOn, fee, settled.settlementId, account.accountId);
      await this.completeRefund(tx, scope, { ...base, paidCents }, charge);
      await this.deps.events.finishInTransaction(tx, context.key, event.eventId, 'processado', undefined, scope);
      return 'processado';
    });
  }

  private warn(fields: Record<string, string>, message: string): void {
    try {
      this.deps.logger?.warn(fields, message);
    } catch {
      // O log nunca derruba o aviso.
    }
  }

  /**
   * F3-TARIFA: a tarifa da liquidação (bruto − líquido > 0) como fato próprio, na transação da baixa: título a pagar em
   * "tarifas" baixado na conta da baixa (ou na conta das cobranças, quando o dinheiro virou pagamento sem título), evento
   * `payment.provider_fee.recorded` e trilha. Sem tarifa, não faz nada. Repetição devolve o que existe (sem trilha nova).
   */
  private async providerFee(tx: Tx, scope: FinanceScope, charge: WebhookCharge, providerChargeId: string, context: EventContext, paidOn: string,
    fee: { grossCents: number; netCents: number; feeCents: number }, chargeSettlementId: string | null, accountId: string | null): Promise<void> {
    if (fee.feeCents <= 0) return;
    const bankAccountId = accountId ?? (await this.deps.ledger.chargesAccount(tx, scope))?.accountId ?? null;
    if (!bankAccountId) {
      await this.deps.audit(this.auditEvent(scope, {
        action: 'charge.provider_fee.no_account', resource: 'charges', recordId: charge.id,
        summary: 'Tarifa do provedor não registrada: a empresa não tem conta bancária ativa. Lance a tarifa à mão ou pela conciliação do extrato.',
        after: { grossCents: fee.grossCents, netCents: fee.netCents, feeCents: fee.feeCents, paidOn },
      }), tx);
      return;
    }
    let recorded: ProviderFeeRecord;
    try {
      recorded = await this.deps.ledger.recordProviderFee(tx, scope, { provider: context.key, providerChargeId, chargeId: charge.id, grossCents: fee.grossCents,
        netCents: fee.netCents, feeCents: fee.feeCents, paidOn, bankAccountId, chargeSettlementId });
    } catch (error) {
      // F3-FIX10: empresa sem a categoria de sistema "tarifas" (fora do seed). A procura da categoria é a 1ª coisa que a
      // porta faz (nada foi gravado), então a transação segue: a baixa do cliente NÃO falha e a tarifa fica PENDENTE,
      // registrada na trilha com o que falta. Qualquer outro erro continua derrubando a transação inteira.
      if ((error as { code?: unknown } | null)?.code !== 'FINANCE_SYSTEM_CATEGORY_MISSING') throw error;
      this.warn({ event: 'payment_webhook.provider_fee_pending', provider: context.key, code: 'FINANCE_SYSTEM_CATEGORY_MISSING' },
        'tarifa do provedor pendente: a empresa não tem a categoria de sistema "tarifas"; a baixa seguiu pelo bruto');
      await this.deps.audit(this.auditEvent(scope, {
        action: 'charge.provider_fee.category_missing', resource: 'charges', recordId: charge.id,
        summary: 'Tarifa do provedor PENDENTE: a categoria "Tarifas bancárias" não existe nesta empresa. A baixa do cliente foi feita pelo bruto; '
          + 'recrie os padrões do financeiro (Financeiro > Configurações) e lance a tarifa à mão ou pela conciliação do extrato.',
        after: { grossCents: fee.grossCents, netCents: fee.netCents, feeCents: fee.feeCents, paidOn, bankAccountId, chargeSettlementId, status: 'pendente' },
      }), tx);
      return;
    }
    if (recorded.replayed) return;
    await this.deps.audit(this.auditEvent(scope, {
      action: 'charge.provider_fee', resource: 'fin_documents', recordId: recorded.documentId,
      summary: `Tarifa do provedor registrada (${context.key}): ${(fee.feeCents / 100).toFixed(2).replace('.', ',')} descontados do valor recebido.`,
      after: { chargeId: charge.id, grossCents: fee.grossCents, netCents: fee.netCents, feeCents: fee.feeCents, paidOn, bankAccountId,
        settlementId: recorded.settlementId, chargeSettlementId },
    }), tx);
  }

  /** F3-TARIFA: no estorno, a tarifa só volta se o provedor informar a devolução; senão fica e a trilha registra. */
  private async providerFeeOnRefund(tx: Tx, scope: FinanceScope, charge: WebhookCharge, providerChargeId: string, provider: string,
    informed: number | null, refundedOn: string): Promise<void> {
    const fee = await this.deps.ledger.findProviderFee(tx, scope, provider, providerChargeId);
    if (!fee || fee.refundSettlementId) return;
    if (informed === null || informed === 0) {
      await this.deps.audit(this.auditEvent(scope, {
        action: 'charge.provider_fee.kept', resource: 'fin_documents', recordId: fee.documentId,
        summary: 'Pagamento estornado no provedor: a tarifa foi mantida (o provedor não informou devolução da tarifa).',
        after: { chargeId: charge.id, feeCents: fee.feeCents, settlementId: fee.settlementId },
      }), tx);
      return;
    }
    const result = await this.deps.ledger.refundProviderFee(tx, scope, { provider, providerChargeId, chargeId: charge.id, refundedCents: informed, refundedOn });
    if (result.status === 'diferente_da_tarifa') {
      await this.deps.audit(this.auditEvent(scope, {
        action: 'charge.provider_fee.refund_rejected', resource: 'fin_documents', recordId: fee.documentId,
        summary: 'Estorno com devolução de tarifa diferente da tarifa registrada (parcial, maior ou inválida): a tarifa foi mantida. Confira no provedor e ajuste à mão.',
        after: { chargeId: charge.id, feeCents: fee.feeCents, informedCents: Number.isSafeInteger(informed) ? informed : null },
      }), tx);
      return;
    }
    if (result.replayed) return;
    await this.deps.audit(this.auditEvent(scope, {
      action: 'charge.provider_fee.refunded', resource: 'fin_documents', recordId: fee.documentId,
      summary: 'Tarifa devolvida pelo provedor junto com o estorno do pagamento: a baixa da tarifa foi estornada e a parcela cancelada.',
      after: { chargeId: charge.id, feeCents: fee.feeCents, refundedOn, settlementId: fee.settlementId, reversalId: result.refundSettlementId },
    }), tx);
  }

  private async unapplied(tx: Tx, scope: FinanceScope, row: Omit<NewUnappliedPayment, 'id' | 'createdBy'>, charge: WebhookCharge, again = false): Promise<void> {
    const key = [scope.tenantId, scope.companyId, row.provider, row.providerChargeId, row.reason];
    // `again`: a cobrança já tem um estorno registrado; este é outro, identificado pelo total a que chegou.
    const id = again ? deterministicUuid('dz23:fin-unapplied-refund:v1', [...key, String(row.refundTotalCents)]) : deterministicUuid('dz23:fin-unapplied:v1', key);
    const inserted = await this.deps.repository.insertUnapplied(tx, scope, { ...row, id, createdBy: PAYMENT_WEBHOOK_SYSTEM_ACTOR });
    if (!inserted) return;
    const refund = row.reason === 'estorno_no_provedor';
    // F3-AE: dinheiro que chegou sem virar baixa (ou saiu no provedor) é fato contábil; o aviso repetido não
    // chega aqui (o único da pendência barra antes) e, se chegasse, o evento é o mesmo (idempotente).
    await this.deps.ledger.recordEvent(tx, scope, {
      type: refund ? 'payment.provider_refund.recorded' : 'payment.unapplied.received', occurredOn: row.paidOn, competence: row.paidOn.slice(0, 7),
      source: { domain: 'payments', entity: 'fin_unapplied_payments', entityId: id, eventId: id }, direction: 'receber',
      lines: [{ role: refund ? 'estorno_provedor' : 'recebido_sem_titulo', amountCents: refund ? -row.amountCents : row.amountCents, basis: null, categoryId: null,
        costCenterId: null, bankAccountId: null, ledgerEntryId: null }],
      refs: { unappliedPaymentId: id, chargeId: charge.id, installmentIds: [row.installmentId], origin: row.provider.replace(/[^a-z0-9_]/gu, '_').slice(0, 80),
        reason: row.reason },
      correlation: { causationId: row.providerChargeId },
      actor: { actorId: PAYMENT_WEBHOOK_SYSTEM_ACTOR, actorKind: 'provider' }, auditAction: refund ? 'charge.refunded' : 'charge.unapplied',
    });
    const received = charge.paidCents ?? charge.amountCents;
    await this.deps.audit(this.auditEvent(scope, {
      action: refund ? 'charge.refunded' : 'charge.unapplied', resource: 'fin_unapplied_payments', recordId: id,
      summary: refund
        ? (row.refundTotalCents ?? received) < received
          ? `O provedor devolveu ao cliente ${brl(row.amountCents)} de ${brl(received)}. A baixa continua; marque a pendência como devolvida ao cliente.`
          : `O provedor devolveu ao cliente ${brl(row.amountCents)} e completou o valor todo: estorne a baixa no Financeiro e marque a pendência como devolvida ao cliente.`
        : `Pagamento sem título: ${REASON_TEXT[row.reason]}. Resolva em Cobranças > Pagamentos sem título.`,
      after: { chargeId: charge.id, installmentId: row.installmentId, amountCents: row.amountCents, reason: row.reason, paidOn: row.paidOn,
        ...(row.refundTotalCents === undefined ? {} : { refundTotalCents: row.refundTotalCents }) },
    }), tx);
  }

  /* ------------------------------------------------------------------------------ cancelada / expirada / estornada */

  private async ended(event: ChargeEndEvent, context: EventContext): Promise<PaymentWebhookOutcome> {
    const scope = await this.chargeScope(event, context);
    if (!scope) return this.ignore(context, event.eventId, 'CHARGE_UNKNOWN');
    const status = event.type === 'charge.cancelled' ? 'cancelada' : 'expirada';
    return this.deps.transaction(scope, async (tx) => {
      const charge = await this.deps.repository.findCharge(tx, scope, this.lookupOf(event, context));
      if (!charge || (charge.status !== 'criando' && charge.status !== 'ativa')) {
        // Paga (aviso fora de ordem) ou já encerrada: nada muda.
        await this.deps.events.finishInTransaction(tx, context.key, event.eventId, 'ignorado', charge ? 'CHARGE_NOT_ACTIVE' : 'CHARGE_UNKNOWN', scope);
        return 'ignorado';
      }
      const changed = await this.deps.repository.markChargeEnded(tx, scope, charge.id, charge.status, status, PAYMENT_WEBHOOK_SYSTEM_ACTOR);
      if (!changed) throw new PaymentWebhookError('PAYMENT_WEBHOOK_CHARGE_CONFLICT');
      await this.deps.audit(this.auditEvent(scope, {
        action: status === 'cancelada' ? 'charge.cancel' : 'charge.expire', resource: 'charges', recordId: charge.id,
        summary: status === 'cancelada' ? 'Cobrança cancelada no provedor' : 'Cobrança expirou no provedor', before: { status: charge.status }, after: { status },
      }), tx);
      await this.deps.events.finishInTransaction(tx, context.key, event.eventId, 'processado', undefined, scope);
      return 'processado';
    });
  }

  private async refunded(event: ChargeEndEvent, context: EventContext): Promise<PaymentWebhookOutcome> {
    const scope = await this.chargeScope(event, context);
    if (!scope) return this.unknownRefund(event, context);
    const id = deterministicUuid('dz23:fin-refund-notice:v1', [scope.tenantId, scope.companyId, context.key, event.eventId]);
    const total = event.refundedTotalCents;
    const known = typeof total === 'number' && Number.isSafeInteger(total) && total > 0;
    const pending = event.refundPending === true;
    // Com estorno em processamento o valor deste aviso ainda não é conhecido: o total muda quando o provedor concluir.
    const settled = known && !pending;
    const fee = event.providerFeeRefundedCents;
    // REQ-F3-020: primeiro guarda (transação própria), depois registra. Se o registro falhar, a rotina e a pessoa têm de onde retomar.
    const kept = await this.deps.transaction(scope, async (tx) => {
      const charge = await this.deps.repository.findCharge(tx, scope, this.lookupOf(event, context));
      if (!charge) return false;
      const { paidOn, paidAtIso } = paymentDay(event.occurredAt, await this.zoneOf(tx, scope));
      const now = this.now();
      await this.deps.repository.keepRefundNotice(tx, scope, {
        id, chargeId: charge.id, provider: context.key, providerChargeId: charge.providerChargeId ?? event.providerChargeId, eventId: event.eventId, payloadSha256: context.sha,
        refundTotalCents: settled ? total : null, totalUnknown: pending || (total !== undefined && !known), feeRefundedCents: fee !== undefined && Number.isSafeInteger(fee) && fee >= 0 ? fee : null,
        occurredAt: paidAtIso, occurredOn: paidOn, receivedAt: now.toISOString(), nextAttemptAt: new Date(now.getTime() + recheckDelayMs(1)).toISOString(),
        createdBy: PAYMENT_WEBHOOK_SYSTEM_ACTOR,
      });
      return true;
    });
    if (!kept) return this.unknownRefund(event, context);
    await this.applyRefundNotice(scope, id, PAYMENT_WEBHOOK_SYSTEM_ACTOR, pending ? { pending, ...(known ? { total } : {}) } : undefined);
    return 'processado';
  }

  /** Estorno de cobrança que o DZ23 não conhece: não há empresa a quem mostrar, então vai para a lista da administração master. */
  private async unknownRefund(event: ChargeEndEvent, context: EventContext): Promise<'ignorado'> {
    const total = event.refundedTotalCents;
    await this.deps.owners.keepUnknownRefund({ provider: context.key, providerChargeId: event.providerChargeId, eventId: event.eventId,
      refundTotalCents: typeof total === 'number' && Number.isSafeInteger(total) && total > 0 ? total : null });
    return this.ignore(context, event.eventId, 'CHARGE_UNKNOWN');
  }

  /**
   * Registra o aviso guardado, uma vez só: o aviso e a parcela ficam travados e só entra a diferença entre o total estornado no provedor e o que a
   * cobrança já tem registrado. `answer`: o que o provedor mostra agora, para o aviso parcial sem valor. Falha → o aviso segue na fila com o motivo,
   * e o erro sobe. `checked`: uma pessoa conferiu no provedor que não há mais nada (depois do prazo) ou o total maior que o pago.
   */
  private async applyRefundNotice(scope: FinanceScope, id: string, actorId: string, answer: RefundAnswer = {}, checked = false): Promise<'registrado' | OpenRefund> {
    try {
      return await this.deps.transaction(scope, async (tx) => {
        const notice = await this.deps.repository.findRefundNotice(tx, scope, id);
        if (!notice) throw new PaymentWebhookError('PAYMENT_NOTICE_NOT_FOUND');
        if (notice.status === 'pendente') {
          const open = await this.registerRefund(tx, scope, notice, answer, checked);
          if (open && open !== 'conferido') {
            await this.postpone(tx, scope, notice, open, actorId);
            await this.deps.events.finishInTransaction(tx, notice.provider, notice.eventId, 'processado', undefined, scope);
            return open;
          }
          const now = this.now().getTime();
          await this.deps.repository.closeRefundNotice(tx, scope, id, { at: new Date(now).toISOString(), actorId,
            ...(open ? { recheck: { until: new Date(now + REFUND_RECHECK_MS).toISOString(), nextAt: new Date(now + DAY_MS).toISOString() } } : {}) });
        }
        await this.deps.events.finishInTransaction(tx, notice.provider, notice.eventId, 'processado', undefined, scope);
        return 'registrado';
      });
    } catch (error) {
      await this.refundNoticeFailed(scope, id, error, actorId);
      throw error;
    }
  }

  /** Registra o que falta e diz por que o aviso ainda não pode fechar; `null` = pode, e `conferido` = pode só porque uma pessoa conferiu no provedor. */
  private async registerRefund(tx: Tx, scope: FinanceScope, notice: RefundNotice, answer: RefundAnswer, checked: boolean): Promise<OpenRefund | 'conferido' | null> {
    const seen = await this.deps.repository.findCharge(tx, scope, { chargeId: notice.chargeId });
    if (!seen) throw new PaymentWebhookError('PAYMENT_NOTICE_NOT_FOUND');
    // FIX-F6-RISCO: como no pagamento, trava a parcela e relê a cobrança. O estorno que chega junto com o pagamento espera por
    // ele e registra o que foi PAGO (e a tarifa que ele gravou), não o valor original da cobrança.
    await this.deps.ledger.installment(tx, scope, seen.installmentId);
    const charge = (await this.deps.repository.findCharge(tx, scope, { chargeId: seen.id }))!;
    const before = await this.deps.repository.refundedSoFar(tx, scope, charge.id);
    const paid = charge.paidCents ?? charge.amountCents;
    const informed = notice.totalUnknown ? answer.total ?? 0 : notice.lastReason === OVER_PAID ? answer.total ?? notice.refundTotalCents : notice.refundTotalCents;
    // Acima do que foi pago nada entra sem uma pessoa: o pagamento pode ainda não ter chegado, ou o valor do provedor está errado. Quem viu o motivo e
    // encerra confirma que tudo voltou: entra até o que foi pago.
    if (informed !== null && informed > paid && !(checked && notice.lastReason === OVER_PAID)) return OVER_PAID;
    const total = Math.min(informed ?? paid, paid);
    if (total > before.cents) {
      await this.unapplied(tx, scope, {
        chargeId: charge.id, installmentId: charge.installmentId, provider: notice.provider, providerChargeId: notice.providerChargeId, amountCents: total - before.cents,
        paidAt: notice.occurredAt, paidOn: notice.occurredOn, reason: 'estorno_no_provedor', ...(informed === null && before.count === 0 ? {} : { refundTotalCents: total }),
      }, charge, before.count > 0);
    }
    let closing: 'conferido' | null = null;
    if (notice.totalUnknown) {
      if (answer.pending === true) return 'em_processamento';
      // Só fecha com o estorno deste aviso visto: o total cresceu, ou o que estava em processamento terminou (entrou por outro aviso, ou foi cancelado).
      const seen = total > before.cents || (notice.lastReason === 'em_processamento' && answer.pending === false);
      if (!seen && !checked) return 'sem_valor';
      if (!seen && before.cents < paid) closing = 'conferido';
    }
    await this.providerFeeOnRefund(tx, scope, charge, notice.providerChargeId, notice.provider, notice.feeRefundedCents, notice.occurredOn);
    return closing;
  }

  /** Estorno do valor todo que chegou antes da baixa: quando o pagamento entra por um valor maior (multa, juros), completa até o que foi pago. */
  private async completeRefund(tx: Tx, scope: FinanceScope, paid: Omit<NewUnappliedPayment, 'id' | 'createdBy' | 'amountCents' | 'reason'> & { paidCents: number },
    charge: WebhookCharge): Promise<void> {
    const before = await this.deps.repository.refundedSoFar(tx, scope, charge.id);
    const { paidCents, ...row } = paid;
    if (!before.open || paidCents <= before.cents) return;
    await this.unapplied(tx, scope, { ...row, amountCents: paidCents - before.cents, reason: 'estorno_no_provedor', refundTotalCents: paidCents }, charge, true);
  }

  private async postpone(tx: Tx, scope: FinanceScope, notice: RefundNotice, reason: RefundNoticeReason, actorId: string): Promise<void> {
    await this.deps.repository.postponeRefundNotice(tx, scope, notice.id, { reason, nextAttemptAt: new Date(this.now().getTime() + recheckDelayMs(notice.attempts + 1)).toISOString(), actorId });
  }

  private async refundNoticeFailed(scope: FinanceScope, id: string, error: unknown, actorId: string): Promise<void> {
    await this.deps.transaction(scope, async (tx) => {
      const notice = await this.deps.repository.findRefundNotice(tx, scope, id);
      if (notice?.status === 'pendente') await this.postpone(tx, scope, notice, refundFailureReason(error), actorId);
    }).catch((failure: unknown) => {
      // O aviso segue guardado e pendente: aparece na tela e volta na próxima rodada. No log, só campos fixos.
      this.deps.logger?.warn({ event: 'payment_webhook.refund_notice_update_failed', code: safeErrorCode(failure) }, 'aviso de estorno: não deu para gravar o motivo da falha');
    });
  }

  /** O total já estornado no provedor e se há estorno esperando. */
  private async askRefund(scope: FinanceScope, notice: RefundNotice): Promise<RefundAnswer> {
    const handle = await this.deps.providers.forCompany(scope, notice.provider);
    if (!handle) throw new PaymentWebhookError('PAYMENT_PROVIDER_NOT_CONFIGURED');
    try {
      const { refundedCents: cents, refundPending: pending } = await handle.provider.getCharge(notice.providerChargeId);
      return { ...(cents !== undefined && Number.isSafeInteger(cents) && cents > 0 ? { total: cents } : {}), ...(pending === undefined ? {} : { pending }) };
    } finally {
      await handle.release().catch(() => undefined);
    }
  }

  /** Retoma um aviso guardado (rotina ou pessoa). O aviso parcial sem valor, ou com total maior que o pago, pergunta antes ao provedor. */
  private async resumeRefundNotice(scope: FinanceScope, notice: RefundNotice, actorId: string, checked = false): Promise<'registrado' | OpenRefund> {
    let answer: RefundAnswer = {};
    if (notice.totalUnknown || notice.lastReason === OVER_PAID) {
      try {
        answer = await this.askRefund(scope, notice);
      } catch (error) {
        // Conexão desligada ou provedor fora não prende o aviso de quem já conferiu lá, nem esconde o total que já se sabe maior que o pago.
        if (!checked && notice.totalUnknown) {
          await this.refundNoticeFailed(scope, notice.id, error, actorId);
          throw error;
        }
      }
    }
    return this.settleRefundNotice(scope, notice, actorId, answer, checked);
  }

  private async settleRefundNotice(scope: FinanceScope, notice: RefundNotice, actorId: string, answer: RefundAnswer, checked = false): Promise<'registrado' | OpenRefund> {
    // O evento que falhou volta a 'recebido' e fecha junto com o registro, como no reenvio do provedor.
    await this.deps.events.record(notice.provider, notice.eventId, notice.payloadSha256);
    try {
      return await this.applyRefundNotice(scope, notice.id, actorId, answer, checked);
    } catch (error) {
      await this.deps.events.finish(notice.provider, notice.eventId, 'falhou', safeErrorCode(error)).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Pergunta de novo ao provedor por um aviso que uma pessoa encerrou. Apareceu valor que ainda não foi registrado: o aviso volta para a fila, com
   * trilha, e segue o caminho de sempre. Senão, marca a próxima pergunta. Provedor fora conta como pergunta: o prazo é o mesmo.
   */
  private async recheckClosedRefund(scope: FinanceScope, notice: RefundNotice): Promise<'registrado' | OpenRefund | 'sem_novidade'> {
    let answer: RefundAnswer = {};
    let failure: unknown;
    try { answer = await this.askRefund(scope, notice); } catch (error) { failure = error; }
    const reopened = await this.deps.transaction(scope, async (tx) => {
      const current = await this.deps.repository.findRefundNotice(tx, scope, notice.id);
      if (!current?.recheckUntil) return null;
      const now = this.now().getTime();
      const actorId = PAYMENT_WEBHOOK_SYSTEM_ACTOR;
      const charge = (await this.deps.repository.findCharge(tx, scope, { chargeId: current.chargeId }))!;
      const before = await this.deps.repository.refundedSoFar(tx, scope, charge.id);
      if (Math.min(answer.total ?? 0, charge.paidCents ?? charge.amountCents) > before.cents) {
        await this.deps.repository.reopenRefundNotice(tx, scope, current.id, { at: new Date(now).toISOString(), actorId });
        await this.deps.audit(this.auditEvent(scope, {
          action: 'charge.refund_notice_reopened', resource: 'charges', recordId: charge.id,
          summary: 'O provedor mostrou um estorno que não estava registrado: o aviso encerrado por uma pessoa voltou para a fila',
          before: { noticeId: current.id, refundedCents: before.cents }, after: { refundTotalCents: answer.total },
        }), tx);
        return current;
      }
      const until = Date.parse(current.recheckUntil);
      const wait = Math.min(30 * DAY_MS, Math.max(DAY_MS, now - (until - REFUND_RECHECK_MS)));
      await this.deps.repository.scheduleRefundRecheck(tx, scope, current.id, { nextAt: now >= until ? null : new Date(now + wait).toISOString(), actorId });
      return null;
    });
    if (reopened) return this.settleRefundNotice(scope, reopened, PAYMENT_WEBHOOK_SYSTEM_ACTOR, answer);
    if (failure !== undefined) throw failure;
    return 'sem_novidade';
  }

  /** REQ-F3-020: a rotina de 15 min registra os estornos guardados e vencidos. Sem prazo final: o aviso só sai da fila registrado. */
  async reapplyRefundNotices(scope: FinanceScope, options: { limit?: number; checkpoint?: () => Promise<void> } = {}): Promise<{ checked: number; applied: number; failed: number; errors: string[] }> {
    const ids = await this.deps.transaction(scope, (tx) => this.deps.repository.listDueRefundNotices(tx, scope, this.now().toISOString(), options.limit ?? PAYMENT_RECHECK_BATCH));
    const report = { checked: 0, applied: 0, failed: 0, errors: [] as string[] };
    for (const id of ids) {
      await options.checkpoint?.();
      try {
        const notice = await this.deps.transaction(scope, (tx) => this.deps.repository.findRefundNotice(tx, scope, id));
        if (!notice || (notice.status !== 'pendente' && notice.recheckUntil === null)) continue;
        const outcome = await (notice.status === 'pendente' ? this.resumeRefundNotice(scope, notice, PAYMENT_WEBHOOK_SYSTEM_ACTOR) : this.recheckClosedRefund(scope, notice));
        if (outcome === 'registrado') report.applied += 1;
        report.checked += 1;
      } catch (error) {
        report.failed += 1;
        report.errors.push(safeErrorCode(error));
      }
    }
    return report;
  }

  private overdue(receivedAt: string): boolean {
    return this.now().getTime() - Date.parse(receivedAt) >= REFUND_NOTICE_DEADLINE_MS;
  }

  /** `overdue`: passou do prazo sem o provedor dizer o valor; quem conferir lá pode encerrar. */
  async listRefundNotices(scope: FinanceScope): Promise<Array<StoppedRefundNotice & { overdue: boolean }>> {
    const items = await this.deps.transaction(scope, (tx) => this.deps.repository.listStoppedRefunds(tx, scope, this.now().toISOString()));
    return items.map((item) => ({ ...item, overdue: item.amountCents === null && this.overdue(item.receivedAt) }));
  }

  /**
   * "Tentar de novo" de uma pessoa autorizada num aviso de estorno: o mesmo caminho da rotina. Já registrado → só devolve a situação.
   * `checked`: a pessoa conferiu no provedor que não há mais valor devolvido (depois do prazo) ou o total maior que o pago (na hora); o que o
   * provedor mostrar ainda entra antes de fechar.
   */
  async retryRefundNotice(actor: { actorId: string; audit(event: Omit<AuditEvent, 'scope'>, tx: Tx): Promise<void> }, scope: FinanceScope, id: string,
    { checked = false }: { checked?: boolean } = {}): Promise<RefundRetryResult> {
    const notice = await this.deps.transaction(scope, async (tx) => {
      const row = await this.deps.repository.findRefundNotice(tx, scope, id);
      if (!row) throw new PaymentWebhookError('PAYMENT_NOTICE_NOT_FOUND');
      if (row.status === 'pendente') {
        const overPaid = row.lastReason === OVER_PAID;
        if (checked && !overPaid && !(row.totalUnknown && this.overdue(row.receivedAt))) throw new PaymentWebhookError('REFUND_NOTICE_TOO_EARLY');
        await actor.audit({ action: checked ? 'charge.refund_notice_checked' : 'charge.refund_notice_retried', resource: 'charges', recordId: row.chargeId,
          summary: checked ? `Conferiu no provedor e pediu para encerrar um aviso de estorno ${overPaid ? 'com valor maior que o pago' : 'sem valor'}`
            : 'Pediu novo registro de um estorno avisado pelo provedor',
          before: { noticeId: row.id, reason: row.lastReason ?? 'falha', attempts: row.attempts, ...(overPaid ? { refundTotalCents: row.refundTotalCents } : {}) } }, tx);
      }
      return row;
    });
    if (notice.status === 'pendente') await this.resumeRefundNotice(scope, notice, actor.actorId, checked).catch(() => undefined);
    const after = await this.deps.transaction(scope, (tx) => this.deps.repository.findRefundNotice(tx, scope, id));
    return after?.status === 'registrado' ? { state: 'registrado', reason: null } : { state: 'pendente', reason: after?.lastReason ?? 'falha' };
  }

  /* ------------------------------------------------------------------------------ mandatos (E6) e lotes (E8) */

  private async throughPort(port: MandateEventsPort | PaymentExecutionEventsPort | undefined, ref: string, event: PaymentWebhookEvent, context: EventContext,
    unknownCode: string): Promise<PaymentWebhookOutcome> {
    if (!port) return this.ignore(context, event.eventId, 'PORT_NOT_CONNECTED');
    const scope = await port.ownerOf(context.key, ref);
    if (!scope || (context.fixedScope && !sameScope(scope, context.fixedScope))) return this.ignore(context, event.eventId, unknownCode);
    return this.deps.transaction(scope, async (tx) => {
      await port.apply(tx, scope, event);
      await this.deps.events.finishInTransaction(tx, context.key, event.eventId, 'processado', undefined, scope);
      return 'processado' as const;
    });
  }

  /* ------------------------------------------------------------------------------ pagamentos sem título (tela) */

  async listUnapplied(scope: FinanceScope, filter: UnappliedListFilter): Promise<{ items: UnappliedPayment[]; total: number; page: number; pageSize: number }> {
    const result = await this.deps.transaction(scope, (tx) => this.deps.repository.listUnapplied(tx, scope, filter));
    return { ...result, page: filter.page, pageSize: filter.pageSize };
  }

  async resolveUnapplied(actor: { actorId: string; access: EffectiveAccess | 'system'; audit(event: Omit<AuditEvent, 'scope'>, tx: Tx): Promise<void> }, scope: FinanceScope,
    id: string, input: { resolution: UnappliedResolution; installmentId?: string; note?: string }): Promise<UnappliedPayment> {
    return this.deps.transaction(scope, async (tx) => {
      const row = await this.deps.repository.findUnapplied(tx, scope, id, true);
      if (!row) throw new PaymentWebhookError('UNAPPLIED_PAYMENT_NOT_FOUND');
      if (row.status !== 'pendente') throw new PaymentWebhookError('UNAPPLIED_PAYMENT_ALREADY_RESOLVED');
      let settlementId: string | null = null;
      let installmentId: string | null = null;
      if (input.resolution === 'aplicar_em_outra_parcela') {
        if (!input.installmentId) throw new PaymentWebhookError('UNAPPLIED_INSTALLMENT_REQUIRED');
        if (row.reason === 'estorno_no_provedor') throw new PaymentWebhookError('UNAPPLIED_REFUND_NOT_APPLICABLE');
        if (!isWebhookUuid(input.installmentId)) throw new PaymentWebhookError('FINANCE_INSTALLMENT_NOT_FOUND');
        const installment = await this.deps.ledger.installment(tx, scope, input.installmentId.toLowerCase());
        if (!installment) throw new PaymentWebhookError('FINANCE_INSTALLMENT_NOT_FOUND');
        if (blockedReason(installment) !== null) throw new PaymentWebhookError('INSTALLMENT_NOT_OPEN');
        const due = await this.deps.ledger.amountDue(tx, scope, installment.id, row.paidOn);
        const split = splitPayment(row.amountCents, installment.amountCents - installment.paidCents, due);
        if (split.excessCents > 0) throw new PaymentWebhookError('UNAPPLIED_AMOUNT_EXCEEDS_DUE', { dueCents: due.totalCents, amountCents: row.amountCents });
        const account = await this.deps.ledger.chargesAccount(tx, scope);
        if (!account) throw new PaymentWebhookError('PAYMENT_WEBHOOK_NO_ACCOUNT');
        const charge = await this.deps.repository.findCharge(tx, scope, { chargeId: row.chargeId });
        const settled = await this.deps.ledger.settle(tx, scope, { actorId: actor.actorId, access: actor.access, via: 'cobranca', lateFacts: 'data_aberta' }, {
          installmentId: installment.id, paidOn: row.paidOn, bankAccountId: account.accountId, method: charge ? METHOD_BY_KIND[charge.kind] ?? 'outro' : 'outro',
          principalCents: split.principalCents, fineCents: split.fineCents, interestCents: split.interestCents, discountCents: split.discountCents,
          source: 'cobranca', sourceRef: `sem-titulo:${row.id}`, idempotencyKey: `sem-titulo:${row.id}`,
        });
        settlementId = settled.settlementId;
        installmentId = installment.id;
      } else if (input.installmentId !== undefined) {
        throw new PaymentWebhookError('UNAPPLIED_INSTALLMENT_NOT_ALLOWED');
      }
      const resolved = await this.deps.repository.resolveUnapplied(tx, scope, row.id, {
        resolution: input.resolution, resolutionInstallmentId: installmentId, resolutionSettlementId: settlementId,
        resolutionNote: input.note?.trim() ? input.note.trim().slice(0, 500) : null, resolvedBy: actor.actorId, resolvedAt: this.now().toISOString(),
      });
      if (!resolved) throw new PaymentWebhookError('UNAPPLIED_PAYMENT_ALREADY_RESOLVED');
      // F3-AE: a pendência sai do "recebido sem título" (aplicada numa parcela — a baixa tem o evento dela —,
      // devolvida ao cliente ou virou crédito do cliente). Resolve uma vez só (o banco barra a segunda).
      const refund = row.reason === 'estorno_no_provedor';
      await this.deps.ledger.recordEvent(tx, scope, {
        type: 'payment.unapplied.resolved', occurredOn: businessToday(this.now(), await this.zoneOf(tx, scope)), competence: row.paidOn.slice(0, 7),
        source: { domain: 'payments', entity: 'fin_unapplied_payments', entityId: row.id, eventId: `${row.id}:resolve` }, direction: 'receber',
        lines: [{ role: refund ? 'estorno_provedor' : 'recebido_sem_titulo', amountCents: refund ? row.amountCents : -row.amountCents, basis: null, categoryId: null,
          costCenterId: null, bankAccountId: null, ledgerEntryId: null }],
        refs: { unappliedPaymentId: row.id, chargeId: row.chargeId, installmentIds: [row.installmentId, ...(installmentId && installmentId !== row.installmentId ? [installmentId] : [])],
          reason: input.resolution, ...(settlementId ? { settlementId } : {}) },
        actor: { actorId: actor.actorId, access: actor.access, via: 'cobranca' }, auditAction: 'charge.unapplied.resolve',
      });
      await actor.audit({
        action: 'charge.unapplied.resolve', resource: 'fin_unapplied_payments', recordId: row.id, summary: 'Pagamento sem título resolvido',
        before: { status: 'pendente' }, after: { status: 'resolvido', resolution: input.resolution, installmentId, settlementId, amountCents: row.amountCents },
      }, tx);
      return resolved;
    });
  }

  /* ------------------------------------------------------------------------------ webhook do Pix (configurar) */

  /**
   * Gera o token do caminho (32 bytes; só o SHA-256 fica no banco), registra `{base}/api/webhooks/pix/<token>`
   * no PSP (`configureWebhooks`: Pix recebido, recorrência e cobrança recorrente) e só então ativa o token
   * novo, revogando o anterior — o PSP nunca aponta para um token revogado. O token não é devolvido.
   */
  async configurePixWebhook(actor: { actorId: string; audit(event: Omit<AuditEvent, 'scope'>, tx: Tx): Promise<void> }, scope: FinanceScope, publicBaseUrl: string)
    : Promise<{ configuredAt: string }> {
    const handle = await this.deps.providers.forCompany(scope, 'pix_bcb');
    if (!handle) throw new PaymentWebhookError('PAYMENT_PROVIDER_NOT_CONFIGURED', undefined, 'Pronto, aguardando credencial: cadastre o PSP Pix da empresa em Integrações antes de ligar o aviso.');
    const configure = (handle.provider as PaymentProvider & { configureWebhooks?: (url: string) => Promise<void> }).configureWebhooks;
    try {
      if (typeof configure !== 'function') throw new PaymentWebhookError('PAYMENT_PROVIDER_NOT_CONFIGURED');
      const token = randomBytes(32).toString('base64url');
      const id = randomUUID();
      await this.deps.transaction(scope, (tx) => this.deps.repository.insertPixHook(tx, scope, { id, tokenSha256: sha256(token), createdBy: actor.actorId }));
      try {
        await configure.call(handle.provider, `${publicBaseUrl.replace(/\/+$/u, '')}/api/webhooks/pix/${token}`);
      } catch (error) {
        await this.deps.transaction(scope, (tx) => this.deps.repository.revokePixHook(tx, scope, id, actor.actorId, this.now().toISOString())).catch(() => undefined);
        const detail = error instanceof PaymentProviderError && (error as { expose?: boolean }).expose !== false ? ` ${error.message}` : '';
        throw new PaymentWebhookError('PIX_WEBHOOK_SETUP_FAILED', undefined, `${ERRORS.PIX_WEBHOOK_SETUP_FAILED.message}${detail}`.slice(0, 500));
      }
      const at = this.now().toISOString();
      await this.deps.transaction(scope, async (tx) => {
        await this.deps.repository.activatePixHook(tx, scope, id, actor.actorId, at);
        await actor.audit({ action: 'integration.pix_webhook.configure', resource: 'fin_pix_webhook_hooks', recordId: id,
          summary: 'Aviso de Pix recebido registrado no PSP (token novo; o anterior foi revogado)', after: { activatedAt: at } }, tx);
      });
      return { configuredAt: at };
    } finally {
      await handle.release().catch(() => undefined);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** PaymentIntent (pi_…) da sessão de Checkout do evento do Stripe (já verificado), para achar o estorno sem chargeId. */
function stripePaymentIntentOf(rawBody: Buffer): string | null {
  try {
    const parsed: unknown = JSON.parse(rawBody.toString('utf8'));
    if (!isRecord(parsed) || !isRecord(parsed.data) || !isRecord(parsed.data.object)) return null;
    const object = parsed.data.object;
    if (object.object !== 'checkout.session') return null;
    const intent = object.payment_intent;
    return typeof intent === 'string' && /^pi_[A-Za-z0-9_]{1,250}$/u.test(intent) ? intent : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Porta do razão (B3) sobre o FinanceLedgerService
 * ---------------------------------------------------------------------------------------------- */

export function ledgerSettlementPort<Tx>(deps: { service: FinanceLedgerService<Tx>; ledger: FinanceLedgerRepository<Tx>; setup: FinanceSetupRepository<Tx> }): SettlementPort<Tx> {
  return {
    ...ledgerProviderFeePort(deps),
    async installment(tx, scope, installmentId) {
      if (!isWebhookUuid(installmentId)) return null;
      const [row] = await deps.ledger.lockInstallments(tx, scope, [installmentId.toLowerCase()]);
      if (!row) return null;
      const aggregate = await deps.ledger.findDocument(tx, scope, row.documentId);
      if (!aggregate) return null;
      return { id: row.id, documentId: row.documentId, status: row.status, amountCents: row.amountCents, paidCents: row.paidCents,
        direction: aggregate.document.direction, documentStatus: aggregate.document.status };
    },
    amountDue: (tx, scope, installmentId, payDate) => deps.service.amountDue(tx, scope, installmentId, payDate),
    async settle(tx, scope, actor, input) {
      const view = await deps.service.settle(tx, actor, scope, input);
      return { settlementId: view.settlement.id, installmentStatus: view.installment.status };
    },
    recordEvent: (tx, scope, request) => deps.service.recordAccountingEvent(tx, scope, request),
    timeZone: (tx, scope) => businessTimeZoneOf(deps.setup, tx, scope),
    async chargesAccount(tx, scope) {
      // Em sequência: as duas leituras usam a mesma conexão da transação.
      const settings = await deps.setup.getSettings(tx, scope);
      const accounts = await deps.setup.listBankAccounts(tx, scope);
      const configured = settings.chargesAccountId ? accounts.find((account) => account.id === settings.chargesAccountId && account.active) : undefined;
      if (configured) return { accountId: configured.id, fallback: false };
      const fallback = accounts.find((account) => account.isDefault && account.active) ?? accounts.find((account) => account.active);
      return fallback ? { accountId: fallback.id, fallback: true } : null;
    },
  };
}
