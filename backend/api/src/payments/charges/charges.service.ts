import { nextBankingDay } from '../../../../shared/src/banking-calendar.js';
import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { MAX_CONSUMER_FINE_BP, businessToday, computeAmountDue } from '../../../../shared/src/finance.js';
import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../../shared/src/business-date.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { applyChargesCredit, chargesCredit } from '../../finance/ledger/settlement-imputation.js';
import { PaymentProviderError } from '../payment-provider.port.js';
import { chargePublicToken, chargePublicUrl, chargeTokenHash, CHARGE_PUBLIC_TOKEN_PATTERN, toPublicChargeView } from './public-charge.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ChargeTerms } from '../../../../shared/src/finance.js';
import type { ChargeKind, ChargePayer, CreateChargeInput, ProviderCharge } from '../payment-provider.port.js';
import type { PaymentProviderRouter, ResolvedPaymentProvider } from '../payment-router.js';
import type {
  ChargeInstallmentContext,
  ChargeListFilter,
  ChargeListRow,
  ChargePatch,
  ChargePublicScopeResolver,
  ChargeRecord,
  ChargeStatus,
  ChargesRepository,
  ChargeVisibility,
  NewCharge,
} from './charges.repository.js';
import type { PublicChargeView } from './public-charge.js';

/**
 * F3-E1: cobranças de uma parcela a receber — criar, cancelar, reemitir, atualizar e a página pública.
 *
 * FLUXO DE CRIAÇÃO (o provedor fica FORA da transação do banco):
 *   tx1 grava a tentativa 'criando' com o RETRATO do pedido (valor, vencimento, validade, condições,
 *   descrição, pagador) + trilha `charge.create`; chamada ao provedor com o id da cobrança (chave de
 *   idempotência no provedor); tx2 grava 'ativa' com o id do provedor e os dados (linha, Pix, link) — ou
 *   'falhou' com a mensagem em português + trilha `charge.fail`.
 *
 * IDEMPOTÊNCIA DURÁVEL (Asaas e createMandate do Pix não têm chave de idempotência): toda nova tentativa
 * reusa o MESMO id e o MESMO retrato (o Asaas procura pelo externalReference antes de criar; o Pix usa o
 * txid derivado do id; o Stripe recebe a mesma Idempotency-Key com o corpo idêntico, inclusive o
 * `expiresAt` gravado). O id do provedor é gravado assim que ele responde. Falha sem certeza (prazo,
 * fora do ar, resposta estranha) vira 'falhou' com `outcomeUncertain`: antes de QUALQUER outra cobrança da
 * parcela, a tentativa duvidosa é reconsultada (o mesmo pedido de novo) e, se existir no provedor, é
 * cancelada lá e o id fica gravado nela; se o provedor continuar sem responder, nada novo é criado (503).
 * Cobrança 'criando' há mais de 2 min (processo caiu no meio) é reconsultada antes de outra tentativa.
 *
 * SÓ UM PROCESSO CHAMA O PROVEDOR (F3-FIX2, ALTO da auditoria Codex da onda 3: dois POST no Asaas, que não
 * tem chave de idempotência): a reserva é atômica no banco ANTES da chamada. Tentativa 'criando' →
 * compare-and-set do `attempted_at` lido; tentativa incerta → marca "em envio" (`sending_at`, vence em
 * 2 min se o processo cair). Quem não reserva não chama o provedor: recebe 409
 * `CHARGE_CREATION_IN_PROGRESS` ou o estado atual. O banco ainda recusa outra tentativa viva enquanto
 * houver uma incerta na parcela.
 *
 * Valor: o aberto da parcela (valor − pago). Em dia: vencimento no próximo dia útil, multa e juros do
 * título e o desconto vigente como condição (o provedor aplica até a data). Vencida: o devido hoje
 * (`computeAmountDue`: aberto + multa + juros) com novo vencimento no próximo dia útil e só juros dali em
 * diante (a multa já está no valor). Pessoa física: multa limitada a 2 % (CDC art. 52 § 1º). Pix sem
 * CPF/CNPJ e cartão: o devido hoje, sem condições. Só parcela 'aberta'/'parcial' de título a receber ativo.
 */
export type ChargeAction = 'view' | 'create' | 'edit' | 'delete';

export interface ChargeContext {
  actorId: string;
  /** Grava o evento da trilha na transação (falhou → nada fica gravado). */
  audit: (event: Omit<AuditEvent, 'scope'>, transaction: unknown) => Promise<void>;
  /** Decide o acesso à parcela (dono "só os seus", escopo de centro de custo e conta); lança se negar. */
  authorize: (installment: ChargeInstallmentContext, action: ChargeAction) => void;
}

/**
 * F3-FIX11: tarifa do provedor registrada para (provedor, id do pagamento) — o título a pagar da F3-TARIFA (origem
 * `cobranca`). `refunded`: o provedor devolveu a tarifa (a baixa dela foi estornada). Sem registro → null.
 */
export interface ChargeProviderFeeReader<Tx = unknown> {
  /** Uma resposta por cobrança pedida, na mesma ordem: a lista inteira é lida junto. */
  find(tx: Tx, scope: FinanceScope, charges: ReadonlyArray<{ provider: string; providerChargeId: string }>): Promise<Array<{ feeCents: number; refunded: boolean } | null>>;
}

export interface ChargesBackend<Tx = unknown> {
  repository: ChargesRepository<Tx>;
  publicScope: ChargePublicScopeResolver;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** F3-FIX11: leitura da tarifa do provedor (padrão Postgres: o razão). Sem ela, `providerFeeCents`/`netCents` saem null. */
  providerFees?: ChargeProviderFeeReader<Tx>;
}

/** F3-FIX11: tipos de cobrança sob demanda que o provedor da empresa atende agora (sem nome de provedor nem credencial). */
export type ChargeAvailability = Record<'boleto_pix' | 'pix' | 'cartao_link', boolean>;

export interface ChargeView {
  id: string;
  installmentId: string;
  kind: ChargeKind;
  provider: string;
  simulated: boolean;
  status: ChargeStatus;
  amountCents: number;
  dueDate: string | null;
  expiresAt: string | null;
  description: string;
  terms: ChargeTerms;
  maxInstallments: number | null;
  payer: { name: string; documentKind: 'cpf' | 'cnpj' | null };
  providerChargeId: string | null;
  txid: string | null;
  pixCopiaECola: string | null;
  linhaDigitavel: string | null;
  barcode: string | null;
  checkoutUrl: string | null;
  publicUrl: string;
  paidAt: string | null;
  paidCents: number | null;
  failureCode: string | null;
  failureMessage: string | null;
  outcomeUncertain: boolean;
  cancelReason: string | null;
  cancelledAt: string | null;
  replacesChargeId: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  /** F3-FIX11: primeira abertura da página pública por um navegador (null: ainda não aberta). */
  viewedAt: string | null;
  /**
   * F3-FIX11: só em cobrança PAGA, na lista e no detalhe. Tarifa que o provedor descontou (título da F3-TARIFA; devolvida
   * → 0) e o líquido (`paidCents − tarifa`). null: não paga, ou o provedor não informou tarifa (a tela mostra só o pago).
   */
  providerFeeCents: number | null;
  netCents: number | null;
  /** Só no "Atualizar": o que o provedor disse agora (a baixa de 'paga' é da E5). */
  providerStatus?: ProviderCharge['status'];
  providerPaidCents?: number;
  providerPaidAt?: string;
}

export type ChargeListItem = ChargeView & Pick<ChargeListRow, 'installmentNumber' | 'installmentsCount' | 'documentId' | 'partyId' | 'ownerId'>;

export type ChargeErrorCode =
  | 'CHARGE_NOT_FOUND'
  | 'FINANCE_INSTALLMENT_NOT_FOUND'
  | 'INSTALLMENT_NOT_CHARGEABLE'
  | 'CHARGE_ALREADY_ACTIVE'
  | 'CHARGE_CREATION_IN_PROGRESS'
  | 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED'
  | 'CHARGE_KIND_NOT_SUPPORTED'
  | 'CHARGE_MAX_INSTALLMENTS_INVALID'
  | 'CHARGE_PAYER_DATA_REQUIRED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'CHARGE_ALREADY_PAID'
  | 'CHARGE_NOT_CANCELLABLE'
  | 'CHARGE_NOT_REISSUABLE'
  | 'CHARGE_REISSUE_DATE_INVALID'
  | 'CHARGE_PROVIDER_ERROR';

const ERRORS: Record<Exclude<ChargeErrorCode, 'CHARGE_PROVIDER_ERROR'>, { status: number; message: string }> = {
  CHARGE_NOT_FOUND: { status: 404, message: 'Cobrança não encontrada nesta empresa.' },
  FINANCE_INSTALLMENT_NOT_FOUND: { status: 404, message: 'Parcela não encontrada nesta empresa.' },
  INSTALLMENT_NOT_CHARGEABLE: { status: 409, message: 'Esta parcela não pode ser cobrada: só parcela a receber em aberto (ou paga em parte) de título ativo. Confira se ela já foi paga, cancelada ou renegociada.' },
  CHARGE_ALREADY_ACTIVE: { status: 409, message: 'Esta parcela já tem uma cobrança ativa. Use a cobrança existente ou cancele-a antes de gerar outra.' },
  CHARGE_CREATION_IN_PROGRESS: { status: 409, message: 'A cobrança desta parcela está sendo gerada agora. Aguarde alguns segundos e atualize.' },
  CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED: { status: 503, message: 'O provedor ainda não confirmou a tentativa anterior desta parcela, então nada novo foi gerado (para não cobrar em dobro). Tente de novo em alguns minutos.' },
  CHARGE_KIND_NOT_SUPPORTED: { status: 422, message: 'Tipo de cobrança inválido: use boleto_pix, pix ou cartao_link. O Pix Automático é ligado pelo contrato recorrente.' },
  CHARGE_MAX_INSTALLMENTS_INVALID: { status: 422, message: 'Parcelas no cartão: de 1 a 12, só no link de cartão.' },
  CHARGE_PAYER_DATA_REQUIRED: { status: 422, message: 'Faltam dados do pagador para esta cobrança. Complete o cadastro da pessoa e gere de novo.' },
  IDEMPOTENCY_KEY_REUSED: { status: 422, message: 'Esta chave de idempotência já foi usada com outro pedido. Gere uma chave nova.' },
  CHARGE_ALREADY_PAID: { status: 409, message: 'Esta cobrança já foi paga: não dá para cancelar. Para devolver, estorne a baixa no Financeiro.' },
  CHARGE_NOT_CANCELLABLE: { status: 409, message: 'Esta cobrança não está ativa (já foi cancelada, expirou ou falhou).' },
  CHARGE_NOT_REISSUABLE: { status: 409, message: 'Esta cobrança não pode ser reemitida: link de cartão gera-se de novo; cobrança paga ou em geração não se reemite.' },
  CHARGE_REISSUE_DATE_INVALID: { status: 422, message: 'O novo vencimento precisa ser hoje ou depois (AAAA-MM-DD).' },
};

export class ChargeError extends Error {
  readonly statusCode: number;
  /** Mensagens feitas para a pessoa (inclusive nas 5xx do provedor). */
  readonly expose = true;

  constructor(readonly code: ChargeErrorCode, readonly details: Record<string, unknown> = {}, override?: { status: number; message: string }) {
    const known = code === 'CHARGE_PROVIDER_ERROR' ? undefined : ERRORS[code];
    super(override?.message ?? known?.message ?? code);
    this.statusCode = override?.status ?? known?.status ?? 502;
    this.name = 'ChargeError';
  }
}

export const CHARGE_KINDS_ON_DEMAND = ['boleto_pix', 'pix', 'cartao_link'] as const;
const STALE_MS = 2 * 60_000;
const CARD_LINK_TTL_MS = 23 * 3600_000;
/** Janela que o Stripe aceita para o link (o adaptador confere de novo, antes da chamada). */
const CARD_LINK_MIN_MS = 30 * 60_000;
const CARD_LINK_MAX_MS = 24 * 3600_000;
const PIX_IMMEDIATE_TTL_SECONDS = 24 * 3600;
const SYSTEM_ACTOR = 'sistema:cobranca';
/** Recusa definitiva do provedor (nada ficou lá): as outras são dúvida e pedem reconsulta. */
const DEFINITIVE_CODES = new Set(['PAYMENT_PROVIDER_REJECTED', 'PAYMENT_PROVIDER_AUTH', 'PAYMENT_PROVIDER_NOT_CONFIGURED', 'PIX_AUTOMATICO_WINDOW']);

type Draft = { amountCents: number; dueDate: string | null; expiresAt: string | null; terms: ChargeTerms; payer: ChargePayer; description: string };

const NO_TERMS: ChargeTerms = Object.freeze({ fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 });

function providerMessage(error: unknown): { code: string; message: string; uncertain: boolean } {
  if (error instanceof PaymentProviderError) {
    return { code: error.code, message: (error.message || 'O provedor recusou a cobrança.').slice(0, 500), uncertain: !DEFINITIVE_CODES.has(error.code) };
  }
  return { code: 'PAYMENT_PROVIDER_UNAVAILABLE', message: 'O provedor não respondeu como esperado. Nada foi confirmado; tente de novo em alguns minutos.', uncertain: true };
}

function wrapProviderError(error: unknown): unknown {
  if (error instanceof ChargeError) return error;
  if (error instanceof PaymentProviderError) {
    return new ChargeError('CHARGE_PROVIDER_ERROR', { providerCode: error.code }, { status: error.statusCode, message: error.message });
  }
  return error;
}

export class ChargesService<Tx = unknown> {
  private readonly now: () => Date;

  constructor(private readonly options: {
    backend: ChargesBackend<Tx>;
    router: PaymentProviderRouter;
    /** Raiz pública do app (`APP_PUBLIC_URL`): a página é `{raiz}/cobranca/<token>`. */
    publicBaseUrl: string;
    /** Segredo do servidor (≥ 32 bytes) de onde o token público é derivado. */
    tokenSecret: string;
    now?: () => Date;
  }) {
    if (Buffer.byteLength(options.tokenSecret, 'utf8') < 32) throw new Error('CHARGE_PUBLIC_TOKEN_SECRET_WEAK');
    this.now = options.now ?? (() => new Date());
  }

  private get repo(): ChargesRepository<Tx> {
    return this.options.backend.repository;
  }

  private tx<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.options.backend.transaction(scope, work);
  }

  private tokenOf(chargeId: string): string {
    return chargePublicToken(this.options.tokenSecret, chargeId);
  }

  private publicUrlOf(chargeId: string): string {
    return chargePublicUrl(this.options.publicBaseUrl, this.tokenOf(chargeId));
  }

  view(charge: ChargeRecord): ChargeView {
    return {
      id: charge.id, installmentId: charge.installmentId, kind: charge.kind, provider: charge.provider, simulated: charge.simulated, status: charge.status,
      amountCents: charge.amountCents, dueDate: charge.dueDate, expiresAt: charge.expiresAt, description: charge.description, terms: charge.terms,
      maxInstallments: charge.maxInstallments, payer: { name: charge.payer.name, documentKind: charge.payer.document?.kind ?? null },
      providerChargeId: charge.providerChargeId, txid: charge.txid, pixCopiaECola: charge.pixCopiaECola, linhaDigitavel: charge.linhaDigitavel,
      barcode: charge.barcode, checkoutUrl: charge.checkoutUrl, publicUrl: this.publicUrlOf(charge.id), paidAt: charge.paidAt, paidCents: charge.paidCents,
      failureCode: charge.failureCode, failureMessage: charge.failureMessage, outcomeUncertain: charge.outcomeUncertain, cancelReason: charge.cancelReason,
      cancelledAt: charge.cancelledAt, replacesChargeId: charge.replacesChargeId, createdAt: charge.createdAt, updatedAt: charge.updatedAt,
      createdBy: charge.createdBy, viewedAt: charge.viewedAt, providerFeeCents: null, netCents: null,
    };
  }

  /** F3-FIX11: tarifa e líquido da cobrança paga (na transação de quem chama). */
  private async withFees<V extends ChargeView>(tx: Tx, scope: FinanceScope, views: readonly V[]): Promise<V[]> {
    const reader = this.options.backend.providerFees;
    const paid = views.flatMap((view) => (view.status === 'paga' && view.paidCents !== null && view.providerChargeId !== null
      ? [{ id: view.id, provider: view.provider, providerChargeId: view.providerChargeId }] : []));
    if (!reader || paid.length === 0) return [...views];
    const found = await reader.find(tx, scope, paid);
    const fees = new Map(paid.map((charge, index) => [charge.id, found[index]] as const));
    return views.map((view) => {
      const fee = fees.get(view.id);
      if (!fee) return view;
      const providerFeeCents = fee.refunded ? 0 : fee.feeCents;
      return { ...view, providerFeeCents, netCents: view.paidCents! - providerFeeCents };
    });
  }

  /* ---------------------------------------------------------------------------------- leitura */

  async list(scope: FinanceScope, filter: ChargeListFilter, visibility: ChargeVisibility): Promise<{ items: ChargeListItem[]; total: number; page: number; pageSize: number }> {
    return this.tx(scope, async (tx) => {
      const result = await this.repo.list(tx, scope, filter, visibility);
      const items = await this.withFees(tx, scope, result.items.map((row): ChargeListItem => ({ ...this.view(row), installmentNumber: row.installmentNumber,
        installmentsCount: row.installmentsCount, documentId: row.documentId, partyId: row.partyId, ownerId: row.ownerId })));
      return { items, total: result.total, page: filter.page, pageSize: filter.pageSize };
    });
  }

  async get(context: ChargeContext, scope: FinanceScope, chargeId: string): Promise<ChargeView> {
    const { charge } = await this.loadAuthorized(context, scope, chargeId, 'view');
    return this.tx(scope, async (tx) => (await this.withFees(tx, scope, [this.view(charge)]))[0]!);
  }

  /**
   * F3-FIX11: o que dá para cobrar agora, por tipo, sem expor provedor nem credencial (para a tela já desabilitar
   * "Boleto com Pix", "Pix" ou "Cartão" antes de tentar). Só confere a configuração (não chama o provedor).
   */
  async availability(scope: FinanceScope): Promise<ChargeAvailability> {
    const result: ChargeAvailability = { boleto_pix: false, pix: false, cartao_link: false };
    for (const kind of Object.keys(result) as Array<keyof ChargeAvailability>) {
      try {
        const resolved = await this.options.router.resolve(scope, kind);
        await resolved.release().catch(() => undefined);
        result[kind] = true;
      } catch (error) {
        if (!(error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED')) throw error;
      }
    }
    return result;
  }

  private async loadAuthorized(context: ChargeContext, scope: FinanceScope, chargeId: string, action: ChargeAction): Promise<{ charge: ChargeRecord; installment: ChargeInstallmentContext }> {
    const found = await this.tx(scope, async (tx) => {
      const charge = await this.repo.findById(tx, scope, chargeId);
      if (!charge) return null;
      const installment = await this.repo.installmentContext(tx, scope, charge.installmentId);
      return installment ? { charge, installment } : null;
    });
    if (!found) throw new ChargeError('CHARGE_NOT_FOUND');
    context.authorize(found.installment, action);
    return found;
  }

  /* ---------------------------------------------------------------------------------- criar */

  async create(context: ChargeContext, scope: FinanceScope, input: { installmentId: string; kind: ChargeKind; maxInstallments?: number; idempotencyKey: string }): Promise<{ charge: ChargeView; replayed: boolean }> {
    if (!(CHARGE_KINDS_ON_DEMAND as readonly string[]).includes(input.kind)) throw new ChargeError('CHARGE_KIND_NOT_SUPPORTED');
    const maxInstallments = input.kind === 'cartao_link' ? input.maxInstallments ?? 1 : null;
    if (input.kind !== 'cartao_link' && input.maxInstallments !== undefined) throw new ChargeError('CHARGE_MAX_INSTALLMENTS_INVALID');
    if (maxInstallments !== null && (!Number.isInteger(maxInstallments) || maxInstallments < 1 || maxInstallments > 12)) throw new ChargeError('CHARGE_MAX_INSTALLMENTS_INVALID');
    return this.createAttempt(context, scope, { installmentId: input.installmentId, kind: input.kind, maxInstallments, idempotencyKey: input.idempotencyKey,
      replacesChargeId: null, dueDateOverride: null, auditAction: 'charge.create' });
  }

  private async createAttempt(context: ChargeContext, scope: FinanceScope, input: { installmentId: string; kind: ChargeKind; maxInstallments: number | null;
    idempotencyKey: string; replacesChargeId: string | null; dueDateOverride: string | null; auditAction: 'charge.create' | 'charge.reissue' }): Promise<{ charge: ChargeView; replayed: boolean }> {
    const replay = await this.replay(context, scope, input);
    if (replay) return replay;

    const installment = await this.tx(scope, (tx) => this.repo.installmentContext(tx, scope, input.installmentId));
    if (!installment) throw new ChargeError('FINANCE_INSTALLMENT_NOT_FOUND');
    context.authorize(installment, input.replacesChargeId ? 'edit' : 'create');
    assertChargeable(installment);

    await this.clearInstallment(context, scope, installment.installmentId);

    this.draft(installment, input.kind, input.dueDateOverride); // recusa o que falta no cadastro antes de falar com o provedor
    const chargeId = deterministicUuid('dz23:fin-charge:v1', [scope.tenantId, scope.companyId, context.actorId, input.idempotencyKey]);
    const resolved = await this.options.router.resolve(scope, input.kind, { chargePublicUrl: this.publicUrlOf(chargeId) });
    try {
      const outcome = await this.tx(scope, async (tx) => {
        // FIX-F6-RISCO: o valor cobrado sai da parcela TRAVADA. Uma baixa entre a primeira leitura e esta gravação fazia o
        // cliente ser cobrado de novo pelo que já tinha pago.
        const current = await this.repo.installmentContext(tx, scope, installment.installmentId, { lock: true });
        if (!current) throw new ChargeError('FINANCE_INSTALLMENT_NOT_FOUND');
        assertChargeable(current);
        const draft = this.draft(current, input.kind, input.dueDateOverride);
        const row: NewCharge = {
          id: chargeId, installmentId: installment.installmentId, kind: input.kind, provider: resolved.key, simulated: resolved.simulated,
          amountCents: draft.amountCents, dueDate: draft.dueDate, expiresAt: draft.expiresAt, description: draft.description, terms: draft.terms,
          maxInstallments: input.maxInstallments, payer: draft.payer, publicTokenHash: chargeTokenHash(this.tokenOf(chargeId)),
          replacesChargeId: input.replacesChargeId, idempotencyKey: input.idempotencyKey, createdBy: context.actorId,
        };
        const inserted = await this.repo.insert(tx, scope, row);
        if (inserted === 'inserted') {
          await context.audit({ action: input.auditAction, resource: 'charges', recordId: chargeId,
            summary: `Cobrança ${input.kind} gerada para a parcela ${installment.number}/${installment.installmentsCount}`,
            after: { installmentId: installment.installmentId, kind: input.kind, provider: resolved.key, amountCents: draft.amountCents, dueDate: draft.dueDate,
              ...(input.replacesChargeId ? { replacesChargeId: input.replacesChargeId } : {}) } }, tx);
        }
        return inserted;
      });
      if (outcome === 'duplicate') {
        const again = await this.replay(context, scope, input);
        if (again) return again;
        throw new ChargeError('IDEMPOTENCY_KEY_REUSED');
      }
      if (outcome === 'live_conflict') throw new ChargeError('CHARGE_CREATION_IN_PROGRESS');
      if (outcome === 'uncertain_conflict') throw new ChargeError('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED');
      const created = await this.tx(scope, (tx) => this.repo.findById(tx, scope, chargeId));
      return { charge: this.view(await this.dispatch(context, scope, created!, resolved)), replayed: false };
    } finally {
      await resolved.release().catch(() => undefined);
    }
  }

  private async replay(context: ChargeContext, scope: FinanceScope, input: { installmentId: string; kind: ChargeKind; maxInstallments: number | null;
    idempotencyKey: string; replacesChargeId: string | null }): Promise<{ charge: ChargeView; replayed: boolean } | null> {
    const existing = await this.tx(scope, (tx) => this.repo.findByIdempotency(tx, scope, context.actorId, input.idempotencyKey));
    if (!existing) return null;
    if (existing.installmentId !== input.installmentId.toLowerCase() || existing.kind !== input.kind
      || existing.maxInstallments !== input.maxInstallments || existing.replacesChargeId !== input.replacesChargeId) {
      throw new ChargeError('IDEMPOTENCY_KEY_REUSED');
    }
    const installment = await this.tx(scope, (tx) => this.repo.installmentContext(tx, scope, existing.installmentId));
    if (!installment) throw new ChargeError('FINANCE_INSTALLMENT_NOT_FOUND');
    context.authorize(installment, 'view');
    // Mesma chave numa tentativa que ficou pela metade: tenta de novo a MESMA (mesmo id, mesmo corpo).
    if (existing.status === 'criando' && this.isStale(existing)) return { charge: this.view(await this.dispatch(context, scope, existing)), replayed: true };
    return { charge: this.view(existing), replayed: true };
  }

  private isStale(charge: ChargeRecord): boolean {
    const since = Date.parse(charge.attemptedAt ?? charge.createdAt);
    return this.now().getTime() - since >= STALE_MS;
  }

  /** Antes de outra cobrança: a viva bloqueia; a 'criando' parada e as duvidosas são reconsultadas. */
  private async clearInstallment(context: ChargeContext, scope: FinanceScope, installmentId: string): Promise<void> {
    const live = await this.tx(scope, (tx) => this.repo.liveForInstallment(tx, scope, installmentId));
    if (live) {
      if (live.status === 'ativa') throw new ChargeError('CHARGE_ALREADY_ACTIVE', { chargeId: live.id });
      if (!this.isStale(live)) throw new ChargeError('CHARGE_CREATION_IN_PROGRESS', { chargeId: live.id });
      const resumed = await this.dispatch(context, scope, live);
      if (resumed.status === 'ativa') throw new ChargeError('CHARGE_ALREADY_ACTIVE', { chargeId: resumed.id });
      if (resumed.status === 'criando') throw new ChargeError('CHARGE_CREATION_IN_PROGRESS', { chargeId: resumed.id });
    }
    const uncertain = await this.tx(scope, (tx) => this.repo.uncertainForInstallment(tx, scope, installmentId));
    for (const attempt of uncertain) await this.settleUncertain(context, scope, attempt);
  }

  /**
   * F4-H5 (F3 B1): o Pix sem vencimento vence no "hoje" da EMPRESA (o provedor usa o fuso dela); só ele precisa do fuso.
   */
  private async inputFor(scope: FinanceScope, charge: ChargeRecord): Promise<CreateChargeInput> {
    const input = this.inputOf(charge);
    if (charge.kind === 'pix' && charge.dueDate === null) input.timeZone = await this.tx(scope, (tx) => businessTimeZoneOf(this.repo, tx, scope));
    return input;
  }

  private inputOf(charge: ChargeRecord): CreateChargeInput {
    const input: CreateChargeInput = {
      chargeId: charge.id, kind: charge.kind, amountCents: charge.amountCents, dueDate: charge.dueDate, payer: charge.payer,
      description: charge.description, terms: charge.terms,
    };
    if (charge.kind === 'cartao_link' && charge.expiresAt) input.expiresAt = charge.expiresAt;
    if (charge.kind === 'pix' && charge.dueDate === null && charge.expiresAt) {
      input.expiresInSeconds = Math.max(1, Math.round((Date.parse(charge.expiresAt) - Date.parse(charge.createdAt)) / 1000));
    }
    if (charge.maxInstallments !== null) input.maxInstallments = charge.maxInstallments;
    return input;
  }

  private async resolveFor(scope: FinanceScope, charge: ChargeRecord): Promise<ResolvedPaymentProvider> {
    return this.options.router.resolveByKey(scope, charge.provider, { chargePublicUrl: this.publicUrlOf(charge.id) });
  }

  /**
   * Chama o provedor para uma tentativa 'criando' e grava o resultado (o id do provedor primeiro). A
   * reserva é compare-and-set do `attempted_at` LIDO em `charge`: duas requisições com a mesma leitura →
   * só uma grava e chama o provedor; a outra devolve o estado atual sem chamar.
   */
  private async dispatch(context: ChargeContext, scope: FinanceScope, charge: ChargeRecord, given?: ResolvedPaymentProvider): Promise<ChargeRecord> {
    // F3-FIX3 (E6): o Pix Automático é agendado só pela rotina do mandato (`scheduleMandateCharge`, mesmo txid). O
    // `createCharge` genérico recusa esse tipo (definitivo): retomar aqui viraria 'falhou' e liberaria um boleto/Pix
    // manual com o agendamento possivelmente vivo no PSP — cobrança em dobro. Fica 'criando' (quem chamou devolve 409).
    if (charge.kind === 'pix_automatico') return charge;
    const attemptedAt = this.now().toISOString();
    const marked = await this.tx(scope, (tx) => this.repo.update(tx, scope, charge.id, 'criando', { attemptedAt, updatedBy: context.actorId },
      { attemptedAt: charge.attemptedAt }));
    if (!marked) return (await this.tx(scope, (tx) => this.repo.findById(tx, scope, charge.id))) ?? charge;
    let resolved = given;
    let providerCharge: ProviderCharge | null = null;
    let failure: { code: string; message: string; uncertain: boolean } | null = null;
    try {
      resolved ??= await this.resolveFor(scope, charge);
      providerCharge = await resolved.provider.createCharge(await this.inputFor(scope, charge));
    } catch (error) {
      failure = providerMessage(error);
      // Sem provedor ao reconsultar uma tentativa já enviada: a dúvida continua.
      if (!resolved && failure.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED') failure.uncertain = true;
    } finally {
      if (resolved && !given) await resolved.release().catch(() => undefined);
    }

    if (providerCharge) {
      const patch = providerPatch(providerCharge, context.actorId);
      const target: ChargeStatus = providerCharge.status === 'cancelada' ? 'cancelada' : providerCharge.status === 'expirada' ? 'expirada' : 'ativa';
      const done = await this.tx(scope, (tx) => this.repo.update(tx, scope, charge.id, 'criando', { ...patch, status: target,
        ...(target === 'cancelada' ? { cancelReason: 'Cancelada no provedor.', cancelledAt: this.now().toISOString(), cancelledBy: SYSTEM_ACTOR } : {}) }));
      return done ?? (await this.tx(scope, (tx) => this.repo.findById(tx, scope, charge.id))) ?? charge;
    }
    const fail = failure!;
    const done = await this.tx(scope, async (tx) => {
      const updated = await this.repo.update(tx, scope, charge.id, 'criando', { status: 'falhou', failureCode: fail.code, failureMessage: fail.message,
        outcomeUncertain: fail.uncertain, updatedBy: context.actorId });
      if (updated) {
        await context.audit({ action: 'charge.fail', resource: 'charges', recordId: charge.id, summary: 'A cobrança não foi gerada pelo provedor',
          after: { failureCode: fail.code, outcomeUncertain: fail.uncertain } }, tx);
      }
      return updated;
    });
    return done ?? (await this.tx(scope, (tx) => this.repo.findById(tx, scope, charge.id))) ?? charge;
  }

  /**
   * Tentativa que falhou sem certeza: repete o MESMO pedido (o provedor devolve a que já existe, ou cria
   * agora) e cancela no provedor; grava o id achado. Sem resposta de novo → 503 e nada novo é criado.
   * Antes de chamar o provedor, reserva a tentativa (marca "em envio"): outro processo na mesma hora
   * recebe 409 e não chama; a marca sai com o resultado (ou no `finally`) e vence em 2 min.
   */
  private async settleUncertain(context: ChargeContext, scope: FinanceScope, read: ChargeRecord): Promise<void> {
    const now = this.now();
    const attempt = await this.tx(scope, (tx) => this.repo.claimUncertain(tx, scope, read.id,
      { at: now.toISOString(), staleBefore: new Date(now.getTime() - STALE_MS).toISOString(), updatedBy: context.actorId }));
    if (!attempt) {
      const current = await this.tx(scope, (tx) => this.repo.findById(tx, scope, read.id));
      if (current && current.status === 'falhou' && !current.outcomeUncertain) return; // outro processo já tirou a dúvida
      throw new ChargeError('CHARGE_CREATION_IN_PROGRESS', { chargeId: read.id });
    }
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      // F3-FIX3: só limpa a marca se ainda for a DESTE processo (compare-and-set): se a marca venceu e outro
      // processo a tomou, apagá-la deixaria um terceiro reconsultar junto com ele.
      await this.tx(scope, (tx) => this.repo.update(tx, scope, attempt.id, 'falhou', { sendingAt: null, updatedBy: context.actorId },
        { sendingAt: attempt.sendingAt! })).catch(() => undefined);
    };
    let resolved: ResolvedPaymentProvider;
    try {
      resolved = await this.resolveFor(scope, attempt);
    } catch {
      await release();
      throw new ChargeError('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', { chargeId: attempt.id });
    }
    try {
      let found: ProviderCharge;
      try {
        found = await resolved.provider.createCharge(await this.inputFor(scope, attempt));
      } catch (error) {
        const outcome = providerMessage(error);
        if (outcome.uncertain) throw new ChargeError('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', { chargeId: attempt.id });
        // Recusa definitiva: a tentativa não existe (ou não vale) no provedor; a dúvida acabou.
        await this.tx(scope, (tx) => this.repo.update(tx, scope, attempt.id, 'falhou', { outcomeUncertain: false, sendingAt: null, updatedBy: context.actorId,
          failureMessage: `${attempt.failureMessage ?? ''} Reconsultado: o provedor não tem esta cobrança.`.trim().slice(0, 500) }));
        released = true;
        return;
      }
      if (attempt.providerChargeId === null) {
        // O id do provedor fica gravado ANTES do cancelamento: uma nova tentativa já sabe qual é.
        await this.tx(scope, (tx) => this.repo.update(tx, scope, attempt.id, 'falhou', { providerChargeId: found.providerChargeId, updatedBy: context.actorId }));
      }
      if (found.status === 'paga') {
        // Pago durante a dúvida: a E5 dá a baixa; não se gera outra cobrança.
        throw new ChargeError('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', { chargeId: attempt.id, providerStatus: 'paga' });
      }
      if (found.status === 'ativa') {
        try {
          await resolved.provider.cancelCharge(found.providerChargeId);
        } catch {
          throw new ChargeError('CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', { chargeId: attempt.id });
        }
      }
      await this.tx(scope, async (tx) => {
        await this.repo.update(tx, scope, attempt.id, 'falhou', { outcomeUncertain: false, sendingAt: null, updatedBy: context.actorId,
          failureMessage: `${attempt.failureMessage ?? ''} A tentativa existia no provedor e foi cancelada lá.`.trim().slice(0, 500) });
        await context.audit({ action: 'charge.cancel', resource: 'charges', recordId: attempt.id,
          summary: 'Tentativa sem resposta do provedor cancelada antes de gerar outra cobrança', after: { providerChargeId: found.providerChargeId } }, tx);
      });
      released = true;
    } finally {
      await resolved.release().catch(() => undefined);
      await release();
    }
  }

  /** Valor, vencimento, validade, condições, pagador e descrição do pedido (o retrato gravado). */
  private draft(installment: ChargeInstallmentContext, kind: ChargeKind, dueDateOverride: string | null): Draft {
    const now = this.now();
    // F3-FUSO: "hoje" (atraso, multa e juros a partir do dia seguinte ao vencimento) no fuso da empresa.
    const today = businessToday(now, installment.timeZone ?? DEFAULT_BUSINESS_TIME_ZONE);
    const openCents = installment.amountCents - installment.paidCents;
    const consumer = installment.payer?.document?.kind === 'cpf' || installment.payer?.document === null || installment.payer === null;
    const fineBp = consumer ? Math.min(installment.fineBp, MAX_CONSUMER_FINE_BP) : installment.fineBp;
    const overdue = today > nextBankingDay(installment.dueDate);
    // F3-ARRED: menos a multa e os juros que baixas anteriores já pagaram adiantado (imputação juros → multa → principal).
    const dueToday = applyChargesCredit(computeAmountDue({ openCents, dueDate: installment.dueDate, payDate: today,
      terms: { fineBp, interestMonthlyBp: installment.interestMonthlyBp, discountCents: installment.discountCents, discountUntil: installment.discountUntil, graceDays: 0 } }),
    chargesCredit(installment.settlements ?? [], installment, { fineBp, interestMonthlyBp: installment.interestMonthlyBp }));
    const description = `${installment.description} — parcela ${installment.number}/${installment.installmentsCount}`.replace(/\s+/gu, ' ').trim().slice(0, 140);
    const payer: ChargePayer = installment.payer ?? { name: 'Cliente', document: null, email: null, phone: null, address: null };

    if (kind === 'boleto_pix') {
      const missing: string[] = [];
      if (!installment.payer) missing.push('pessoa');
      else {
        if (!installment.payer.document) missing.push('cpfCnpj');
        if (!installment.payer.address) missing.push('endereco');
      }
      if (missing.length > 0) throw new ChargeError('CHARGE_PAYER_DATA_REQUIRED', { missing });
    }

    const hasDocument = installment.payer?.document != null;
    if (kind === 'cartao_link' || (kind === 'pix' && !hasDocument)) {
      const ttl = kind === 'cartao_link' ? CARD_LINK_TTL_MS : PIX_IMMEDIATE_TTL_SECONDS * 1000;
      // Validade fixada aqui e gravada: a nova tentativa manda a mesma (o Stripe exige corpo idêntico).
      const expiresAtMs = Math.floor((now.getTime() + ttl) / 1000) * 1000;
      // Link de cartão: o Stripe só aceita de 30 min a 24 h (auditoria da onda 2); confere aqui, onde a E1 fixa o valor.
      if (kind === 'cartao_link' && (expiresAtMs - now.getTime() < CARD_LINK_MIN_MS || expiresAtMs - now.getTime() > CARD_LINK_MAX_MS)) {
        throw new Error('CHARGE_CARD_LINK_WINDOW');
      }
      const expiresAt = new Date(expiresAtMs).toISOString();
      return { amountCents: dueToday.totalCents, dueDate: null, expiresAt, terms: NO_TERMS, payer, description };
    }

    const requested = dueDateOverride ?? (overdue ? today : installment.dueDate);
    const dueDate = nextBankingDay(requested < today ? today : requested);
    if (overdue) {
      // A multa já está no valor; dali em diante só juros.
      return { amountCents: dueToday.totalCents, dueDate, expiresAt: null, payer, description,
        terms: { fineBp: 0, interestMonthlyBp: installment.interestMonthlyBp, discountCents: 0, discountUntil: null, graceDays: 0 } };
    }
    const discountValid = installment.discountUntil !== null && installment.discountUntil >= today && installment.discountCents > 0;
    const discountCents = discountValid ? Math.min(installment.discountCents, openCents - 1) : 0;
    return { amountCents: openCents, dueDate, expiresAt: null, payer, description,
      terms: { fineBp, interestMonthlyBp: installment.interestMonthlyBp, discountCents, discountUntil: discountCents > 0 ? installment.discountUntil : null, graceDays: 0 } };
  }

  /* ---------------------------------------------------------------------------------- cancelar */

  async cancel(context: ChargeContext, scope: FinanceScope, input: { chargeId: string; reason: string }): Promise<ChargeView> {
    const { charge } = await this.loadAuthorized(context, scope, input.chargeId, 'delete');
    return this.view(await this.cancelLoaded(context, scope, charge, input.reason));
  }

  private async cancelLoaded(context: ChargeContext, scope: FinanceScope, charge: ChargeRecord, reason: string): Promise<ChargeRecord> {
    if (charge.status === 'paga') throw new ChargeError('CHARGE_ALREADY_PAID');
    if (charge.status === 'criando') throw new ChargeError('CHARGE_CREATION_IN_PROGRESS', { chargeId: charge.id });
    if (charge.status !== 'ativa' || charge.providerChargeId === null) throw new ChargeError('CHARGE_NOT_CANCELLABLE');
    const resolved = await this.resolveFor(scope, charge).catch((error: unknown) => Promise.reject(wrapProviderError(error)));
    try {
      await resolved.provider.cancelCharge(charge.providerChargeId);
    } catch (error) {
      throw wrapProviderError(error);
    } finally {
      await resolved.release().catch(() => undefined);
    }
    const done = await this.tx(scope, async (tx) => {
      const updated = await this.repo.update(tx, scope, charge.id, 'ativa', { status: 'cancelada', cancelReason: reason.slice(0, 500),
        cancelledAt: this.now().toISOString(), cancelledBy: context.actorId, updatedBy: context.actorId });
      if (updated) {
        await context.audit({ action: 'charge.cancel', resource: 'charges', recordId: charge.id, summary: 'Cobrança cancelada',
          before: { status: 'ativa' }, after: { status: 'cancelada', reason: reason.slice(0, 500) } }, tx);
      }
      return updated;
    });
    if (done) return done;
    const current = await this.tx(scope, (tx) => this.repo.findById(tx, scope, charge.id));
    if (current?.status === 'paga') throw new ChargeError('CHARGE_ALREADY_PAID');
    return current ?? charge;
  }

  /**
   * Para a reprogramação/cancelamento da parcela (B3/E5): cancela a cobrança ativa dela, com motivo.
   *
   * F3-FIX3: também resolve a tentativa INCERTA ('falhou' + dúvida) — ela pode existir viva no provedor e ser
   * paga sem aviso. É reconsultada com o MESMO pedido e cancelada lá (como antes de uma nova cobrança); se o
   * provedor continuar sem responder, lança (CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED) e a rotina de retentativa
   * (`listCancelPending` também lista a incerta de parcela encerrada) tenta de novo. O banco garante no máximo
   * uma tentativa aberta por parcela (ativa OU incerta: índice da FIX2).
   */
  async cancelForInstallment(context: ChargeContext, scope: FinanceScope, input: { installmentId: string; reason: string }): Promise<ChargeView | null> {
    const live = await this.tx(scope, (tx) => this.repo.liveForInstallment(tx, scope, input.installmentId));
    if (live && live.status === 'ativa') return this.view(await this.cancelLoaded(context, scope, live, input.reason));
    const uncertain = await this.tx(scope, (tx) => this.repo.uncertainForInstallment(tx, scope, input.installmentId));
    let last: ChargeRecord | null = null;
    for (const attempt of uncertain) {
      await this.settleUncertain(context, scope, attempt);
      last = (await this.tx(scope, (tx) => this.repo.findById(tx, scope, attempt.id))) ?? attempt;
    }
    return last ? this.view(last) : null;
  }

  /* ---------------------------------------------------------------------------------- reemitir */

  async reissue(context: ChargeContext, scope: FinanceScope, input: { chargeId: string; dueDate: string; idempotencyKey: string }): Promise<{ charge: ChargeView; replayed: boolean }> {
    const { charge, installment } = await this.loadAuthorized(context, scope, input.chargeId, 'edit');
    const attempt = { installmentId: charge.installmentId, kind: charge.kind, maxInstallments: null, idempotencyKey: input.idempotencyKey,
      replacesChargeId: charge.id, dueDateOverride: input.dueDate, auditAction: 'charge.reissue' as const };
    const replay = await this.replay(context, scope, attempt);
    if (replay) return replay;
    if (charge.kind === 'cartao_link' || charge.kind === 'pix_automatico' || charge.status === 'paga' || charge.status === 'criando') {
      throw new ChargeError('CHARGE_NOT_REISSUABLE');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(input.dueDate) || input.dueDate < businessToday(this.now(), installment.timeZone ?? DEFAULT_BUSINESS_TIME_ZONE)) throw new ChargeError('CHARGE_REISSUE_DATE_INVALID');
    if (charge.status === 'ativa') await this.cancelLoaded(context, scope, charge, `Reemitida com vencimento em ${input.dueDate}.`);
    return this.createAttempt(context, scope, attempt);
  }

  /* ---------------------------------------------------------------------------------- atualizar */

  /**
   * Consulta o provedor. Expirada/cancelada lá → grava; 'paga' NÃO é gravada aqui (a baixa e a
   * cobrança paga vão juntas na E5): a resposta traz `providerStatus` para quem chamou decidir.
   */
  async refresh(context: ChargeContext, scope: FinanceScope, chargeId: string): Promise<ChargeView> {
    const { charge } = await this.loadAuthorized(context, scope, chargeId, 'view');
    if (charge.status === 'criando') {
      return this.view(this.isStale(charge) ? await this.dispatch(context, scope, charge) : charge);
    }
    if (charge.providerChargeId === null || charge.status !== 'ativa') return this.view(charge);
    const resolved = await this.resolveFor(scope, charge).catch((error: unknown) => Promise.reject(wrapProviderError(error)));
    let found: ProviderCharge;
    try {
      found = await resolved.provider.getCharge(charge.providerChargeId);
    } catch (error) {
      throw wrapProviderError(error);
    } finally {
      await resolved.release().catch(() => undefined);
    }
    let current = charge;
    if (found.status === 'expirada' || found.status === 'cancelada') {
      const status = found.status;
      const updated = await this.tx(scope, async (tx) => {
        const done = await this.repo.update(tx, scope, charge.id, 'ativa', {
          status, updatedBy: context.actorId,
          ...(status === 'cancelada' ? { cancelReason: 'Cancelada no provedor.', cancelledAt: this.now().toISOString(), cancelledBy: SYSTEM_ACTOR } : {}),
        });
        if (done) {
          await context.audit({ action: status === 'cancelada' ? 'charge.cancel' : 'charge.expire', resource: 'charges', recordId: charge.id,
            summary: status === 'cancelada' ? 'Cobrança cancelada no provedor' : 'Cobrança expirou no provedor', before: { status: 'ativa' }, after: { status } }, tx);
        }
        return done;
      });
      current = updated ?? current;
    }
    return {
      ...this.view(current), providerStatus: found.status,
      ...(found.paidCents !== undefined ? { providerPaidCents: found.paidCents } : {}),
      ...(found.paidAt !== undefined ? { providerPaidAt: found.paidAt } : {}),
    };
  }

  /* ---------------------------------------------------------------------------------- página pública */

  /**
   * F3-FIX11: `markViewed` (a rota decide: navegador de verdade, não robô de pré-visualização de link) grava a PRIMEIRA
   * abertura — só a hora, uma vez, sem nada da pessoa. Cobrança indisponível (404) não marca.
   */
  async publicView(token: string, options: { markViewed?: boolean } = {}): Promise<PublicChargeView | null> {
    if (typeof token !== 'string' || !CHARGE_PUBLIC_TOKEN_PATTERN.test(token)) return null;
    const hash = chargeTokenHash(token);
    const scope = await this.options.backend.publicScope.resolvePublicScope(hash);
    if (!scope) return null;
    return this.tx(scope, async (tx) => {
      const charge = await this.repo.findByTokenHash(tx, scope, hash);
      if (!charge) return null;
      const view = toPublicChargeView(charge, await this.repo.companyName(tx, scope), this.now());
      if (view && options.markViewed === true && charge.viewedAt === null) await this.repo.markViewed(tx, scope, charge.id);
      return view;
    });
  }
}

function assertChargeable(installment: ChargeInstallmentContext): void {
  const open = installment.amountCents - installment.paidCents;
  if (installment.direction !== 'receber' || installment.documentStatus !== 'ativo' || (installment.status !== 'aberta' && installment.status !== 'parcial') || open <= 0) {
    throw new ChargeError('INSTALLMENT_NOT_CHARGEABLE', { status: installment.status, direction: installment.direction });
  }
}

function providerPatch(charge: ProviderCharge, actorId: string): ChargePatch {
  const patch: ChargePatch = { providerChargeId: charge.providerChargeId, updatedBy: actorId };
  if (charge.txid) patch.txid = charge.txid.slice(0, 35);
  if (charge.pixCopiaECola) patch.pixCopiaECola = charge.pixCopiaECola.slice(0, 1000);
  if (charge.linhaDigitavel) patch.linhaDigitavel = charge.linhaDigitavel.slice(0, 60);
  if (charge.barcode) patch.barcode = charge.barcode.slice(0, 60);
  if (charge.checkoutUrl) patch.checkoutUrl = charge.checkoutUrl.slice(0, 2048);
  return patch;
}
