import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { businessToday } from '../../../../shared/src/finance.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { PaymentProviderError } from '../payment-provider.port.js';
import { PIX_MANDATE_FREQUENCIES, PIX_MANDATE_LIVE_STATUSES } from './mandates.repository.js';
import { leavingRouter } from '../payment-router.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { PaymentWebhookEvent, PixAutomaticoProvider } from '../payment-provider.port.js';
import type { PaymentProviderRouter } from '../payment-router.js';
import type {
  MandateContractContext,
  PixMandateFrequency,
  PixMandateNotice,
  PixMandateOwnerResolver,
  PixMandateRecord,
  PixMandatesRepository,
  PixMandateStatus,
} from './mandates.repository.js';

/**
 * F3-E6: Pix Automático ligado ao contrato recorrente — pedir a autorização (recorrência no PSP, BR Code
 * para o cliente autorizar no app do banco), ver, cancelar e aplicar os eventos `mandate.*` do webhook
 * (`MandateEventsPort` da E5).
 *
 * PEDIDO (o PSP fica FORA da transação do banco): tx1 grava o mandato 'criando' + trilha; chamada ao PSP
 * (`createMandate`, pelo atalho emprestado `router.pixAutomatico`, que libera o agente mTLS a cada chamada
 * — FIX2); tx2 grava o id do PSP e o BR Code ('aguardando_autorizacao') ou 'falhou' com a mensagem. O
 * `createMandate` NÃO é idempotente no PSP (Ruling E2): o id do PSP é gravado assim que ele responde e um
 * mandato com id nunca é pedido de novo; a tentativa sem resposta fica 'falhou' com dúvida (a recorrência
 * que porventura sobrou no PSP nunca recebeu o BR Code de ninguém, então não pode ser autorizada) e um
 * novo pedido é OUTRO mandato. 'criando' parado há 2 min (processo caiu) é retomado pela mesma chave.
 *
 * VALOR: o PSP recebe sempre `fixedAmountCents: null` (o valor fixo travaria o reajuste) e
 * `maxAmountCents: null` — a API Pix não tem teto do recebedor (Ruling FIX1: o adaptador recusa). O
 * `maxAmountCents` do pedido é o TETO DO DZ23 (o que o cliente combinou com a empresa): a rotina não agenda
 * parcela acima dele e avisa. Piso (`valorMinimoRecebedor`) não é usado (pediria campo próprio).
 *
 * Contrato: só 'ativo'; periodicidade do contrato → do Pix (bimestral não existe no Pix Automático: 422);
 * pagador precisa de CPF ou CNPJ. Um mandato vivo por contrato (índice único parcial no banco).
 */
export const PIX_MANDATE_PROVIDER = 'pix_bcb';
export const PIX_MANDATE_SYSTEM_ACTOR = 'sistema:pix-automatico';
const STALE_MS = 2 * 60_000;
/** Recusa definitiva do PSP (nada ficou lá); as outras são dúvida. */
const DEFINITIVE_CODES = new Set(['PAYMENT_PROVIDER_REJECTED', 'PAYMENT_PROVIDER_AUTH', 'PAYMENT_PROVIDER_NOT_CONFIGURED', 'PIX_AUTOMATICO_WINDOW']);
const CONTRACT_FREQUENCY: Readonly<Record<string, PixMandateFrequency>> = {
  mensal: 'mensal', trimestral: 'trimestral', semestral: 'semestral', anual: 'anual', semanal: 'semanal',
};

export type MandateAction = 'view' | 'create' | 'delete';

export interface MandateContext {
  actorId: string;
  /** Grava o evento da trilha na transação (falhou → nada fica gravado). */
  audit: (event: Omit<AuditEvent, 'scope'>, transaction: unknown) => Promise<void>;
  /** Decide o acesso ao contrato (dono "só os seus", escopo de centro de custo e conta); lança se negar. */
  authorize: (contract: MandateContractContext, action: MandateAction) => void;
}

/** Trilha do sistema (webhook e rotina), na transação de quem chama. */
export type SystemAudit = (scope: FinanceScope, event: Omit<AuditEvent, 'scope'>, transaction: unknown) => Promise<void>;

export interface PixMandatesBackend<Tx = unknown> {
  repository: PixMandatesRepository<Tx>;
  owners: PixMandateOwnerResolver;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

/**
 * A porta que a E5 chama para eventos `mandate.*` (mesma forma do plano: `ownerOf` acha a empresa pelo id
 * do PSP; `apply` muda o mandato na transação do webhook). Declarada aqui com a mesma forma da E5 (que
 * corre na mesma onda): o coordenador liga `PixMandatesService` onde a E5 espera a porta.
 */
export interface MandateEventsPort<Tx = unknown> {
  ownerOf(provider: string, providerRef: string): Promise<FinanceScope | null>;
  apply(tx: Tx, scope: FinanceScope, event: PaymentWebhookEvent): Promise<void>;
}

export interface PixMandateView {
  id: string;
  contractId: string;
  status: PixMandateStatus;
  provider: string;
  simulated: boolean;
  frequency: PixMandateFrequency;
  startDate: string;
  endDate: string | null;
  maxAmountCents: number | null;
  /** BR Code ("copia e cola") que o cliente usa para autorizar no app do banco. */
  authorizationPayload: string | null;
  authorizedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  outcomeUncertain: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  notices: Array<Pick<PixMandateNotice, 'installmentId' | 'code' | 'message' | 'dueDate' | 'amountCents' | 'createdAt'>>;
}

export type PixMandateErrorCode =
  | 'PIX_MANDATE_CONTRACT_NOT_FOUND'
  | 'PIX_MANDATE_NOT_FOUND'
  | 'PIX_MANDATE_CONTRACT_NOT_ACTIVE'
  | 'PIX_MANDATE_ALREADY_ACTIVE'
  | 'PIX_MANDATE_IN_PROGRESS'
  | 'PIX_MANDATE_NOT_CANCELLABLE'
  | 'PIX_MANDATE_FREQUENCY_UNSUPPORTED'
  | 'PIX_MANDATE_PAYER_DOCUMENT_REQUIRED'
  | 'PIX_MANDATE_MAX_AMOUNT_INVALID'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'PIX_MANDATE_PROVIDER_ERROR';

const ERRORS: Record<Exclude<PixMandateErrorCode, 'PIX_MANDATE_PROVIDER_ERROR'>, { status: number; message: string }> = {
  PIX_MANDATE_CONTRACT_NOT_FOUND: { status: 404, message: 'Contrato não encontrado nesta empresa.' },
  PIX_MANDATE_NOT_FOUND: { status: 404, message: 'Autorização de Pix Automático não encontrada nesta empresa.' },
  PIX_MANDATE_CONTRACT_NOT_ACTIVE: { status: 409, message: 'Só contrato ativo pede Pix Automático. Ative o contrato e tente de novo.' },
  PIX_MANDATE_ALREADY_ACTIVE: { status: 409, message: 'Este contrato já tem um Pix Automático ativo ou aguardando autorização. Use o existente ou cancele-o antes.' },
  PIX_MANDATE_IN_PROGRESS: { status: 409, message: 'O pedido do Pix Automático deste contrato está sendo feito agora. Aguarde alguns segundos e atualize.' },
  PIX_MANDATE_NOT_CANCELLABLE: { status: 409, message: 'Esta autorização não está ativa nem aguardando o cliente (já foi cancelada, recusada ou falhou).' },
  PIX_MANDATE_FREQUENCY_UNSUPPORTED: { status: 422, message: 'O Pix Automático não tem a periodicidade deste contrato (só semanal, mensal, trimestral, semestral e anual). Cobre por boleto ou Pix.' },
  PIX_MANDATE_PAYER_DOCUMENT_REQUIRED: { status: 422, message: 'O Pix Automático exige o CPF ou CNPJ do cliente. Complete o cadastro da pessoa e peça de novo.' },
  PIX_MANDATE_MAX_AMOUNT_INVALID: { status: 422, message: 'Limite do Pix Automático inválido: use centavos inteiros maiores que zero.' },
  IDEMPOTENCY_KEY_REUSED: { status: 422, message: 'Esta chave de idempotência já foi usada com outro pedido. Gere uma chave nova.' },
};

export class PixMandateError extends Error {
  readonly statusCode: number;
  /** Mensagens feitas para a pessoa (inclusive as do PSP). */
  readonly expose = true;

  constructor(readonly code: PixMandateErrorCode, readonly details: Record<string, unknown> = {}, override?: { status: number; message: string }) {
    const known = code === 'PIX_MANDATE_PROVIDER_ERROR' ? undefined : ERRORS[code];
    super(override?.message ?? known?.message ?? code);
    this.statusCode = override?.status ?? known?.status ?? 502;
    this.name = 'PixMandateError';
  }
}

function providerOutcome(error: unknown): { code: string; message: string; uncertain: boolean } {
  if (error instanceof PaymentProviderError) {
    return { code: error.code, message: (error.message || 'O PSP recusou o pedido.').slice(0, 500), uncertain: !DEFINITIVE_CODES.has(error.code) };
  }
  return { code: 'PAYMENT_PROVIDER_UNAVAILABLE', message: 'O PSP do Pix não respondeu como esperado. Nada foi confirmado; peça de novo em alguns minutos.', uncertain: true };
}

function wrapProviderError(error: unknown): unknown {
  if (error instanceof PixMandateError) return error;
  if (error instanceof PaymentProviderError) {
    const wrapped = new PixMandateError('PIX_MANDATE_PROVIDER_ERROR', { providerCode: error.code }, { status: error.statusCode, message: error.message });
    // 503 "Pronto, aguardando credencial" mantém o código da porta para a tela.
    if (error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED') return error;
    return wrapped;
  }
  return error;
}

/** Referência do contrato no PSP (`vinculo.contrato`, até 35): o id do mandato sem hífens. */
export function mandateContractRef(mandateId: string): string {
  return mandateId.replace(/-/gu, '').toLowerCase();
}

export class PixMandatesService<Tx = unknown> implements MandateEventsPort<Tx> {
  private readonly now: () => Date;

  constructor(private readonly options: {
    backend: PixMandatesBackend<Tx>;
    router: Pick<PaymentProviderRouter, 'pixAutomatico'>;
    /** O provedor do Pix é o simulador local (grava `simulated: true`). */
    simulated: boolean;
    /** Trilha do sistema para os eventos do webhook. */
    systemAudit?: SystemAudit;
    now?: () => Date;
  }) {
    this.options = { ...options, router: leavingRouter(options.router) };
    this.now = options.now ?? (() => new Date());
  }

  private get repo(): PixMandatesRepository<Tx> {
    return this.options.backend.repository;
  }

  private tx<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.options.backend.transaction(scope, work);
  }

  async view(scope: FinanceScope, mandate: PixMandateRecord, tx?: Tx): Promise<PixMandateView> {
    const notices = tx === undefined
      ? await this.tx(scope, (inner) => this.repo.listNotices(inner, scope, mandate.id))
      : await this.repo.listNotices(tx, scope, mandate.id);
    return {
      id: mandate.id, contractId: mandate.contractId, status: mandate.status, provider: mandate.provider, simulated: mandate.simulated,
      frequency: mandate.frequency, startDate: mandate.startDate, endDate: mandate.endDate, maxAmountCents: mandate.maxAmountCents,
      authorizationPayload: mandate.authorizationPayload, authorizedAt: mandate.authorizedAt, cancelledAt: mandate.cancelledAt,
      cancelReason: mandate.cancelReason, failureCode: mandate.failureCode, failureMessage: mandate.failureMessage,
      outcomeUncertain: mandate.outcomeUncertain, createdAt: mandate.createdAt, updatedAt: mandate.updatedAt, createdBy: mandate.createdBy,
      notices: notices.map(({ installmentId, code, message, dueDate, amountCents, createdAt }) => ({ installmentId, code, message, dueDate, amountCents, createdAt })),
    };
  }

  private async loadContract(context: MandateContext, scope: FinanceScope, contractId: string, action: MandateAction): Promise<MandateContractContext> {
    const contract = await this.tx(scope, (tx) => this.repo.contractContext(tx, scope, contractId));
    if (!contract) throw new PixMandateError('PIX_MANDATE_CONTRACT_NOT_FOUND');
    context.authorize(contract, action);
    return contract;
  }

  /* ---------------------------------------------------------------------------------- ver */

  async getForContract(context: MandateContext, scope: FinanceScope, contractId: string): Promise<PixMandateView | null> {
    await this.loadContract(context, scope, contractId, 'view');
    const mandate = await this.tx(scope, (tx) => this.repo.latestForContract(tx, scope, contractId));
    return mandate ? this.view(scope, mandate) : null;
  }

  /* ---------------------------------------------------------------------------------- pedir */

  async request(context: MandateContext, scope: FinanceScope, input: { contractId: string; maxAmountCents?: number; idempotencyKey: string }): Promise<{ mandate: PixMandateView; replayed: boolean }> {
    const maxAmountCents = input.maxAmountCents ?? null;
    if (maxAmountCents !== null && (!Number.isSafeInteger(maxAmountCents) || maxAmountCents <= 0)) throw new PixMandateError('PIX_MANDATE_MAX_AMOUNT_INVALID');

    const replay = await this.replay(context, scope, input.contractId, maxAmountCents, input.idempotencyKey);
    if (replay) return replay;

    const contract = await this.loadContract(context, scope, input.contractId, 'create');
    // F3-FUSO: "hoje" da empresa (contrato já encerrado?).
    const today = businessToday(this.now(), await this.tx(scope, (tx) => businessTimeZoneOf(this.repo, tx, scope)));
    if (contract.status !== 'ativo' || (contract.endDate !== null && contract.endDate < today)) throw new PixMandateError('PIX_MANDATE_CONTRACT_NOT_ACTIVE', { status: contract.status });
    const frequency = CONTRACT_FREQUENCY[contract.billingFrequency];
    if (!frequency || !(PIX_MANDATE_FREQUENCIES as readonly string[]).includes(frequency)) {
      throw new PixMandateError('PIX_MANDATE_FREQUENCY_UNSUPPORTED', { frequency: contract.billingFrequency });
    }
    if (!contract.payer?.document) throw new PixMandateError('PIX_MANDATE_PAYER_DOCUMENT_REQUIRED');
    const live = await this.tx(scope, (tx) => this.repo.latestForContract(tx, scope, contract.contractId));
    if (live && (PIX_MANDATE_LIVE_STATUSES as readonly string[]).includes(live.status)) throw new PixMandateError('PIX_MANDATE_ALREADY_ACTIVE', { mandateId: live.id });

    // Sem PSP configurado: 503 "Pronto, aguardando credencial" ANTES de gravar qualquer coisa.
    const automatico = await this.options.router.pixAutomatico(scope).catch((error: unknown) => Promise.reject(wrapProviderError(error)));

    const mandateId = deterministicUuid('dz23:pix-mandate:v1', [scope.tenantId, scope.companyId, context.actorId, input.idempotencyKey]);
    const startDate = contract.startDate > today ? contract.startDate : today;
    const outcome = await this.tx(scope, async (tx) => {
      const inserted = await this.repo.insert(tx, scope, {
        id: mandateId, contractId: contract.contractId, partyId: contract.partyId, provider: PIX_MANDATE_PROVIDER, simulated: this.options.simulated,
        frequency, startDate, endDate: contract.endDate, fixedAmountCents: null, maxAmountCents, idempotencyKey: input.idempotencyKey, createdBy: context.actorId,
      });
      if (inserted === 'inserted') {
        await context.audit({ action: 'charge.mandate.request', resource: 'pix_mandates', recordId: mandateId,
          summary: `Pix Automático pedido para o contrato nº ${contract.number}`,
          after: { contractId: contract.contractId, frequency, startDate, endDate: contract.endDate, maxAmountCents } }, tx);
      }
      return inserted;
    });
    if (outcome === 'duplicate') {
      const again = await this.replay(context, scope, input.contractId, maxAmountCents, input.idempotencyKey);
      if (again) return again;
      throw new PixMandateError('IDEMPOTENCY_KEY_REUSED');
    }
    if (outcome === 'live_conflict') throw new PixMandateError('PIX_MANDATE_ALREADY_ACTIVE');
    const created = await this.tx(scope, (tx) => this.repo.findById(tx, scope, mandateId));
    const done = await this.dispatch(context, scope, created!, contract, automatico);
    return { mandate: await this.view(scope, done), replayed: false };
  }

  private async replay(context: MandateContext, scope: FinanceScope, contractId: string, maxAmountCents: number | null, key: string): Promise<{ mandate: PixMandateView; replayed: boolean } | null> {
    const existing = await this.tx(scope, (tx) => this.repo.findByIdempotency(tx, scope, context.actorId, key));
    if (!existing) return null;
    if (existing.contractId !== contractId.toLowerCase() || existing.maxAmountCents !== maxAmountCents) throw new PixMandateError('IDEMPOTENCY_KEY_REUSED');
    const contract = await this.loadContract(context, scope, existing.contractId, 'view');
    // Mesma chave num pedido que ficou pela metade (processo caiu sem resposta gravada): retoma O MESMO.
    if (existing.status === 'criando' && this.isStale(existing)) {
      const automatico = await this.options.router.pixAutomatico(scope).catch((error: unknown) => Promise.reject(wrapProviderError(error)));
      return { mandate: await this.view(scope, await this.dispatch(context, scope, existing, contract, automatico)), replayed: true };
    }
    return { mandate: await this.view(scope, existing), replayed: true };
  }

  private isStale(mandate: PixMandateRecord): boolean {
    return this.now().getTime() - Date.parse(mandate.attemptedAt ?? mandate.createdAt) >= STALE_MS;
  }

  /**
   * Chama o PSP para um mandato 'criando' e grava o resultado. Reserva por compare-and-set do
   * `attempted_at` lido: dois processos com a mesma leitura → só um chama o PSP.
   */
  private async dispatch(context: MandateContext, scope: FinanceScope, mandate: PixMandateRecord, contract: MandateContractContext,
    automatico: PixAutomaticoProvider): Promise<PixMandateRecord> {
    const attemptedAt = this.now().toISOString();
    const reserved = await this.tx(scope, (tx) => this.repo.update(tx, scope, mandate.id, 'criando', { attemptedAt, updatedBy: context.actorId },
      { attemptedAt: mandate.attemptedAt }));
    if (!reserved) {
      const current = await this.tx(scope, (tx) => this.repo.findById(tx, scope, mandate.id));
      if (current?.status === 'criando') throw new PixMandateError('PIX_MANDATE_IN_PROGRESS', { mandateId: mandate.id });
      return current ?? mandate;
    }
    let created: { providerMandateId: string; authorizationPayload: string } | null = null;
    let failure: { code: string; message: string; uncertain: boolean } | null = null;
    try {
      created = await automatico.createMandate({
        mandateId: mandate.id, contractRef: mandateContractRef(mandate.id), payer: contract.payer!, frequency: mandate.frequency,
        startDate: mandate.startDate, endDate: mandate.endDate, fixedAmountCents: null, maxAmountCents: null,
      });
    } catch (error) {
      failure = providerOutcome(error);
    }
    if (created) {
      const result = created;
      // O id do PSP é gravado JÁ (createMandate não é idempotente): nenhuma nova tentativa para este mandato.
      const done = await this.tx(scope, async (tx) => {
        const updated = await this.repo.update(tx, scope, mandate.id, 'criando', { status: 'aguardando_autorizacao', providerMandateId: result.providerMandateId,
          authorizationPayload: result.authorizationPayload.slice(0, 1000), updatedBy: context.actorId });
        if (updated) {
          await context.audit({ action: 'charge.mandate.created', resource: 'pix_mandates', recordId: mandate.id,
            summary: 'Pix Automático criado no PSP: aguardando o cliente autorizar', after: { providerMandateId: result.providerMandateId } }, tx);
        }
        return updated;
      });
      return done ?? (await this.tx(scope, (tx) => this.repo.findById(tx, scope, mandate.id))) ?? mandate;
    }
    const fail = failure!;
    const done = await this.tx(scope, async (tx) => {
      const updated = await this.repo.update(tx, scope, mandate.id, 'criando', { status: 'falhou', failureCode: fail.code.slice(0, 100), failureMessage: fail.message,
        outcomeUncertain: fail.uncertain, updatedBy: context.actorId });
      if (updated) {
        await context.audit({ action: 'charge.mandate.fail', resource: 'pix_mandates', recordId: mandate.id, summary: 'O PSP não criou o Pix Automático',
          after: { failureCode: fail.code, outcomeUncertain: fail.uncertain } }, tx);
      }
      return updated;
    });
    return done ?? (await this.tx(scope, (tx) => this.repo.findById(tx, scope, mandate.id))) ?? mandate;
  }

  /* ---------------------------------------------------------------------------------- cancelar */

  async cancel(context: MandateContext, scope: FinanceScope, input: { mandateId: string; reason: string }): Promise<PixMandateView> {
    const mandate = await this.tx(scope, (tx) => this.repo.findById(tx, scope, input.mandateId));
    if (!mandate) throw new PixMandateError('PIX_MANDATE_NOT_FOUND');
    const contract = await this.tx(scope, (tx) => this.repo.contractContext(tx, scope, mandate.contractId));
    if (!contract) throw new PixMandateError('PIX_MANDATE_NOT_FOUND');
    context.authorize(contract, 'delete');
    if (mandate.status === 'criando') throw new PixMandateError('PIX_MANDATE_IN_PROGRESS', { mandateId: mandate.id });
    if ((mandate.status !== 'aguardando_autorizacao' && mandate.status !== 'ativa') || mandate.providerMandateId === null) {
      throw new PixMandateError('PIX_MANDATE_NOT_CANCELLABLE');
    }
    const automatico = await this.options.router.pixAutomatico(scope).catch((error: unknown) => Promise.reject(wrapProviderError(error)));
    try {
      await automatico.cancelMandate(mandate.providerMandateId);
    } catch (error) {
      throw wrapProviderError(error);
    }
    const reason = input.reason.trim().slice(0, 500);
    const done = await this.tx(scope, async (tx) => {
      let before = mandate.status;
      const patch = { status: 'cancelada', cancelReason: reason,
        cancelledAt: this.now().toISOString(), cancelledBy: context.actorId, updatedBy: context.actorId } as const;
      let updated = await this.repo.update(tx, scope, mandate.id, before, patch);
      if (!updated) {
        // FIX-F6-RISCO: o PSP já cancelou. Se a autorização do cliente entrou no meio, o mandato aqui está 'ativa': cancela a partir dela.
        const current = await this.repo.findById(tx, scope, mandate.id);
        if (current && (current.status === 'aguardando_autorizacao' || current.status === 'ativa')) {
          before = current.status;
          updated = await this.repo.update(tx, scope, mandate.id, before, patch);
        }
      }
      if (updated) {
        await context.audit({ action: 'charge.mandate.cancel', resource: 'pix_mandates', recordId: mandate.id, summary: 'Pix Automático cancelado',
          before: { status: before }, after: { status: 'cancelada', reason } }, tx);
      }
      return updated;
    });
    const current = done ?? (await this.tx(scope, (tx) => this.repo.findById(tx, scope, mandate.id))) ?? mandate;
    return this.view(scope, current);
  }

  /* ---------------------------------------------------------------------------------- webhook (E5) */

  async ownerOf(provider: string, providerRef: string): Promise<FinanceScope | null> {
    if (provider !== PIX_MANDATE_PROVIDER) return null;
    return this.options.backend.owners.resolveMandateOwner(provider, providerRef);
  }

  /**
   * Aplica `mandate.authorized|rejected|cancelled` na transação do webhook. Fora de ordem não desfaz:
   * autorizado só sai de 'aguardando_autorizacao'; cancelado é final. Trilha do sistema na mesma transação.
   */
  async apply(tx: Tx, scope: FinanceScope, event: PaymentWebhookEvent, attempt = 1): Promise<void> {
    if (event.type !== 'mandate.authorized' && event.type !== 'mandate.rejected' && event.type !== 'mandate.cancelled') return;
    const mandate = await this.repo.findByProviderId(tx, scope, PIX_MANDATE_PROVIDER, event.providerMandateId);
    if (!mandate) return;
    const occurredAt = Number.isNaN(Date.parse(event.occurredAt)) ? this.now().toISOString() : new Date(event.occurredAt).toISOString();
    let target: { status: PixMandateStatus; patch: Parameters<PixMandatesRepository<Tx>['update']>[4] } | null = null;
    if (event.type === 'mandate.authorized' && mandate.status === 'aguardando_autorizacao') {
      target = { status: 'ativa', patch: { status: 'ativa', authorizedAt: occurredAt, updatedBy: PIX_MANDATE_SYSTEM_ACTOR } };
    } else if (event.type === 'mandate.rejected' && mandate.status === 'aguardando_autorizacao') {
      target = { status: 'recusada', patch: { status: 'recusada', updatedBy: PIX_MANDATE_SYSTEM_ACTOR } };
    } else if (event.type === 'mandate.cancelled' && (mandate.status === 'aguardando_autorizacao' || mandate.status === 'ativa')) {
      target = { status: 'cancelada', patch: { status: 'cancelada', cancelledAt: occurredAt, cancelledBy: PIX_MANDATE_SYSTEM_ACTOR,
        cancelReason: 'Cancelado pelo cliente no app do banco ou pelo PSP.', updatedBy: PIX_MANDATE_SYSTEM_ACTOR } };
    }
    if (!target) return;
    const updated = await this.repo.update(tx, scope, mandate.id, mandate.status, target.patch);
    // FIX-F6-RISCO: outro aviso mudou a situação no meio. Relê e decide de novo: o cancelamento que chega junto com a autorização
    // não se perde. A situação só anda para a frente, então são no máximo duas voltas.
    if (!updated) return attempt < 3 ? this.apply(tx, scope, event, attempt + 1) : undefined;
    const summary = target.status === 'ativa' ? 'Cliente autorizou o Pix Automático'
      : target.status === 'recusada' ? 'Cliente recusou (ou deixou expirar) o Pix Automático' : 'Pix Automático cancelado no PSP';
    if (this.options.systemAudit) {
      await this.options.systemAudit(scope, { action: `charge.mandate.${target.status === 'ativa' ? 'authorized' : target.status === 'recusada' ? 'rejected' : 'cancelled'}`,
        resource: 'pix_mandates', recordId: mandate.id, summary, actorKind: 'system', actorId: PIX_MANDATE_SYSTEM_ACTOR,
        before: { status: mandate.status }, after: { status: target.status, eventId: event.eventId } }, tx);
    }
  }
}
