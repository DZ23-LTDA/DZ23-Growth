import type { InboxScope } from '../inbox/index.js';
import { withoutAuditOrigin } from '../audit-trail/audit-origin.js';
import { outsideReadOnly } from '../database/read-only.js';
import { OMNICHANNEL_OUTBOX_MAX_ATTEMPTS } from './omnichannel.repository.js';
import type { ChannelOutboxLease, OmnichannelRepository } from './omnichannel.repository.js';

export type OmnichannelOutboxMetrics = { claimed: number; completed: number; retried: number; deadLettered: number; leaseLost: number; failed: number; awaiting: number; uncertain: number; configErrors: number };
export type OmnichannelOutboxEffectContext = { idempotencyKey: string; correlationId: string; leaseToken: string };
type WorkerLogger = { info?(data: Record<string, unknown>, message: string): void; warn?(data: Record<string, unknown>, message: string): void };
/** O que o worker precisa da fila: só o ciclo de lease (o processo dedicado usa as funções do papel próprio). */
export type OmnichannelOutboxLeaseStore = Pick<OmnichannelRepository, 'claimOutbox' | 'completeOutbox' | 'renewOutbox' | 'failClaimedOutbox'> & {
  /** F0-D8b: conclui um envio com o provider_message_id que a API gravou (processo dedicado). */
  completeSentOutbox?(input: { scope: InboxScope; id: string; leaseToken: string; providerMessageId: string; now: Date }): Promise<boolean>;
  /** F0-D8c: devolve a linha para a fila sem gastar tentativa (erro de configuração; nada começou). */
  releaseClaimedOutbox?(input: { scope: InboxScope; id: string; leaseToken: string; reasonCode: string; now: Date }): Promise<boolean>;
  /** F0-D8f: liquida leases esgotados sem reclamar (usada durante a pausa; ver OmnichannelRepository). */
  settleExhaustedOutbox?: OmnichannelRepository['settleExhaustedOutbox'];
};
/**
 * Resultado do efeito. `providerMessageId` = envio confirmado pela API (o worker conclui com
 * ele). Um erro pode trazer `reasonCode` estável, `permanent` (dead_letter direto) ou
 * `leaseLost` (a linha já não é deste worker: não conclui nem falha).
 * F0-D8c (DEC-52): `awaitResult` = resultado desconhecido (o envio pode ter saído): não falha
 * (falhar devolveria a linha à fila); o lease vence e o próximo begin decide. `uncertain` = a
 * API já encerrou a linha como incerta. `configError` = a rota recusou o pedido (nada começou):
 * a linha volta sem gastar tentativa e o worker PAUSA (F0-D8d: backoff exponencial limitado,
 * nova tentativa automática quando a pausa vence; a pausa some quando uma rodada termina sem
 * novo erro de configuração). Nada é reenviado: a linha devolvida nunca teve envio começado.
 */
export type OmnichannelOutboxEffectResult = void | { providerMessageId: string };
export type OmnichannelOutboxEffectError = Error & { reasonCode?: string; permanent?: boolean; leaseLost?: boolean; awaitResult?: boolean; uncertain?: boolean; configError?: boolean };
const STABLE_REASON = /^[A-Z][A-Z0-9_]{0,99}$/u;

/** F0-D8d: pausa por erro de configuração da rota interna (backoff exponencial limitado). */
export type OmnichannelOutboxConfigPause = { reasonCode: string; until: Date; consecutive: number };
export const OMNICHANNEL_OUTBOX_CONFIG_PAUSE_INITIAL_MS = 30_000;
export const OMNICHANNEL_OUTBOX_CONFIG_PAUSE_MAX_MS = 15 * 60_000;

/** F7-B1: teto de faixas por processo; cada uma ocupa uma conexão com o provedor. */
export const OMNICHANNEL_OUTBOX_MAX_LANES = 8;

export class OmnichannelOutboxWorker {
  readonly metrics: OmnichannelOutboxMetrics = { claimed: 0, completed: 0, retried: 0, deadLettered: 0, leaseLost: 0, failed: 0, awaiting: 0, uncertain: 0, configErrors: 0 };
  /**
   * F0-D8d: pausa por erro de configuração (antes: parada até reiniciar). Erro de novo dobra a
   * pausa (até o teto).
   * F0-D8e: enquanto `until` não vence, só outbound_send fica parado — inbound_received continua
   * (a entrada não atrasa). Vencida, a próxima rodada tenta enviar de novo; a pausa só some
   * depois de um DESPACHO BEM-SUCEDIDO (rodada vazia ou só de entrada não prova que a rota
   * voltou, e limpar ali recomeçava o backoff do zero).
   */
  pause: OmnichannelOutboxConfigPause | undefined;
  /** F7-B1: a pausa desta rodada já foi contada (duas faixas recusadas juntas são um erro só). */
  private pausedInRun = false;
  private readonly lanes: number;
  private readonly pauseInitialMs: number;
  private readonly pauseMaxMs: number;
  constructor(private readonly repository: OmnichannelOutboxLeaseStore, private readonly process: (record: ChannelOutboxLease, context: OmnichannelOutboxEffectContext) => Promise<OmnichannelOutboxEffectResult>,
    private readonly options: { workerId: string; leaseMs?: number; maxAttempts?: number; batchSize?: number; /** F7-B1: envios ao mesmo tempo (1 a 8; padrão 1). Cada faixa reclama uma linha por vez. */ lanes?: number; logger?: WorkerLogger; now?: () => Date; configPause?: { initialMs?: number; maxMs?: number } }) {
    if (!options.workerId.trim()) throw new Error('OUTBOX_WORKER_ID_REQUIRED');
    if ((options.leaseMs ?? 30_000) < 300) throw new Error('OUTBOX_LEASE_INVALID');
    // F0-B8: só o máximo que a loja de produção suporta (fixo nas funções SQL do worker dedicado).
    if (options.maxAttempts !== undefined && options.maxAttempts !== OMNICHANNEL_OUTBOX_MAX_ATTEMPTS) throw new Error('OUTBOX_MAX_ATTEMPTS_INVALID');
    if ((options.batchSize ?? 25) < 1 || (options.batchSize ?? 25) > 100) throw new Error('OUTBOX_BATCH_SIZE_INVALID');
    this.lanes = options.lanes ?? 1;
    if (!Number.isInteger(this.lanes) || this.lanes < 1 || this.lanes > OMNICHANNEL_OUTBOX_MAX_LANES) throw new Error('OUTBOX_LANES_INVALID');
    this.pauseInitialMs = options.configPause?.initialMs ?? OMNICHANNEL_OUTBOX_CONFIG_PAUSE_INITIAL_MS;
    this.pauseMaxMs = options.configPause?.maxMs ?? OMNICHANNEL_OUTBOX_CONFIG_PAUSE_MAX_MS;
    if (!(this.pauseInitialMs >= 1) || !(this.pauseMaxMs >= this.pauseInitialMs)) throw new Error('OUTBOX_CONFIG_PAUSE_INVALID');
  }

  /**
   * F7-FIX-K4E: a fila é da empresa inteira. Quem a acorda (uma rota, uma ação de IA, o temporizador) não empresta a ela o somente leitura, a origem nem a
   * trava dos registros: a mensagem de outro cliente não espera por essa ação nem responde por ela. O ponto é este, e não cada rota.
   */
  runOnce(scope: InboxScope) {
    return outsideReadOnly(() => withoutAuditOrigin(() => this.round(scope)));
  }

  private async round(scope: InboxScope) {
    const now = this.options.now?.() ?? new Date();
    let claimed = 0;
    const pausedNow = this.pause !== undefined && now.getTime() < this.pause.until.getTime();
    const effects = pausedNow ? (['inbound_received'] as const) : undefined;
    const probing = this.pause;
    // F0-D8f: pausado, o claim não pede outbound_send e o passo de esgotamento dele também não
    // roda para a saída; leases de envio esgotados ficariam parados até a pausa vencer (até
    // 15 min). Aqui só a liquidação (concluir / dead_letter), nunca o envio.
    if (pausedNow) await this.settleExhaustedWhilePaused(scope, now);
    let configError = false;
    let dispatched = false;
    let taken = 0;
    this.pausedInRun = false;
    /**
     * F7-B1: as faixas dividem o mesmo lote. A ordem por conversa e o "no máximo uma vez" são do claim (só a frente da conversa,
     * uma linha por lease), não daqui: valem com várias faixas e com vários processos.
     */
    const lane = async () => {
      while (taken < (this.options.batchSize ?? 25) && !configError) {
        const first = taken === 0;
        taken++;
        const records = await this.repository.claimOutbox({ scope, workerId: this.options.workerId, limit: 1, leaseMs: this.options.leaseMs ?? 30_000, maxAttempts: this.options.maxAttempts ?? OMNICHANNEL_OUTBOX_MAX_ATTEMPTS,
          now: first ? now : this.options.now?.() ?? new Date(), ...(effects ? { effects } : {}) });
        if (!records[0]) return;
        claimed++; this.metrics.claimed++;
        const outcome = await this.handle(records[0]);
        if (outcome === 'config_error') configError = true;
        if (outcome === 'dispatched') dispatched = true;
      }
    };
    // Todas terminam antes de a rodada acabar, mesmo se uma falhar: nenhum envio fica solto.
    const ended = await Promise.allSettled(Array.from({ length: this.lanes }, lane));
    const broken = ended.find((result) => result.status === 'rejected');
    if (broken) throw broken.reason;
    if (probing && !configError && dispatched && this.pause === probing) {
      this.pause = undefined;
      this.options.logger?.info?.({ event: 'omnichannel_outbox', workerId: this.options.workerId, outcome: 'resumed', reasonCode: probing.reasonCode, consecutive: probing.consecutive },
        'Omnichannel outbox resumed after configuration pause');
    }
    const pausedAfter = this.pause !== undefined && (this.options.now?.() ?? new Date()).getTime() < this.pause.until.getTime();
    return { claimed, paused: pausedAfter, metrics: { ...this.metrics } };
  }

  private async settleExhaustedWhilePaused(scope: InboxScope, now: Date): Promise<void> {
    if (!this.repository.settleExhaustedOutbox) return;
    try {
      const settled = await this.repository.settleExhaustedOutbox({ scope, limit: this.options.batchSize ?? 25, maxAttempts: this.options.maxAttempts ?? OMNICHANNEL_OUTBOX_MAX_ATTEMPTS, now, effects: ['outbound_send'] });
      if (settled > 0) {
        this.options.logger?.info?.({ event: 'omnichannel_outbox', workerId: this.options.workerId, outcome: 'settled_while_paused', settled },
          'Omnichannel outbox settled exhausted outbound leases during configuration pause');
      }
    } catch (error) {
      // A liquidação é acessória: a entrada continua nesta rodada. Só o nome do erro vai ao log.
      this.options.logger?.warn?.({ event: 'omnichannel_outbox', workerId: this.options.workerId, outcome: 'settle_failed', reasonCode: sanitizeFailure(error) },
        'Omnichannel outbox could not settle exhausted outbound leases during configuration pause');
    }
  }

  /** `dispatched` = envio confirmado com provider_message_id (prova que a rota de envio funciona). */
  private async handle(record: ChannelOutboxLease): Promise<'config_error' | 'dispatched' | undefined> {
    const context = { event: 'omnichannel_outbox', workerId: this.options.workerId, outboxId: record.id,
      correlationId: record.correlationId, tenantId: record.tenantId, companyId: record.companyId, attempt: record.attempts + 1 };
    try {
      const leaseMs = this.options.leaseMs ?? 30_000;
      let leaseLost = false; let renewing = false;
      const renew = async () => {
        if (renewing || leaseLost) return;
        renewing = true;
        try { leaseLost = !(await this.repository.renewOutbox({ scope: record, id: record.id, leaseToken: record.leaseToken, leaseMs, now: this.options.now?.() ?? new Date() })); }
        finally { renewing = false; }
      };
      const heartbeat = setInterval(() => void renew(), Math.max(100, Math.floor(leaseMs / 3)));
      heartbeat.unref?.();
      let result: OmnichannelOutboxEffectResult;
      try { result = await this.process(record, { idempotencyKey: record.correlationId, correlationId: record.correlationId, leaseToken: record.leaseToken }); }
      finally { clearInterval(heartbeat); }
      if (renewing) await new Promise<void>((resolve) => setImmediate(resolve));
      if (leaseLost) { this.metrics.leaseLost++; this.options.logger?.warn?.({ ...context, outcome: 'lease_lost' }, 'Omnichannel outbox lease lost'); return; }
      const finish = { scope: record, id: record.id, leaseToken: record.leaseToken, now: this.options.now?.() ?? new Date() };
      let completed: boolean;
      if (result && result.providerMessageId) {
        if (!this.repository.completeSentOutbox) throw Object.assign(new Error('OUTBOX_SENT_COMPLETION_UNSUPPORTED'), { name: 'OutboxSentCompletionUnsupported' });
        completed = await this.repository.completeSentOutbox({ ...finish, providerMessageId: result.providerMessageId });
      } else {
        completed = await this.repository.completeOutbox(finish);
      }
      if (!completed) { this.metrics.leaseLost++; this.options.logger?.warn?.({ ...context, outcome: 'lease_lost' }, 'Omnichannel outbox lease lost'); return; }
      this.metrics.completed++; this.options.logger?.info?.({ ...context, outcome: 'completed' }, 'Omnichannel outbox completed');
      if (record.effect === 'outbound_send' && result && result.providerMessageId) return 'dispatched';
    } catch (error) {
      const effectError = (error ?? {}) as OmnichannelOutboxEffectError;
      const reasonCode = typeof effectError.reasonCode === 'string' && STABLE_REASON.test(effectError.reasonCode) ? effectError.reasonCode : sanitizeFailure(error);
      if (effectError.leaseLost === true) {
        this.metrics.leaseLost++; this.options.logger?.warn?.({ ...context, outcome: 'lease_lost', reasonCode }, 'Omnichannel outbox lease lost');
        return;
      }
      if (effectError.uncertain === true) {
        this.metrics.uncertain++; this.options.logger?.warn?.({ ...context, outcome: 'uncertain', reasonCode }, 'Omnichannel outbox dispatch uncertain; not resent');
        return;
      }
      if (effectError.configError === true) {
        this.metrics.configErrors++;
        const at = this.options.now?.() ?? new Date();
        const consecutive = this.pausedInRun && this.pause ? this.pause.consecutive : (this.pause?.consecutive ?? 0) + 1;
        this.pausedInRun = true;
        const delayMs = Math.min(this.pauseInitialMs * 2 ** Math.min(consecutive - 1, 30), this.pauseMaxMs);
        this.pause = { reasonCode, consecutive, until: new Date(at.getTime() + delayMs) };
        const released = await this.repository.releaseClaimedOutbox?.({ scope: record, id: record.id, leaseToken: record.leaseToken, reasonCode, now: at });
        this.options.logger?.warn?.({ ...context, outcome: 'config_error', reasonCode, released: released === true, consecutive, retryInMs: delayMs },
          'Omnichannel outbox dispatch route refused the request; worker paused with backoff');
        return 'config_error';
      }
      if (effectError.awaitResult === true) {
        this.metrics.awaiting++; this.options.logger?.warn?.({ ...context, outcome: 'awaiting_result', reasonCode }, 'Omnichannel outbox dispatch result unknown; waiting for the lease');
        return;
      }
      const failed = await this.repository.failClaimedOutbox({ scope: record, id: record.id, leaseToken: record.leaseToken,
        maxAttempts: this.options.maxAttempts ?? OMNICHANNEL_OUTBOX_MAX_ATTEMPTS, reasonCode, now: this.options.now?.() ?? new Date(),
        ...(effectError.permanent === true ? { permanent: true } : {}) });
      if (!failed) { this.metrics.leaseLost++; this.options.logger?.warn?.({ ...context, outcome: 'lease_lost', reasonCode }, 'Omnichannel outbox failure lost lease'); return; }
      this.metrics.failed++;
      if (failed.status === 'dead_letter') this.metrics.deadLettered++; else this.metrics.retried++;
      this.options.logger?.warn?.({ ...context, outcome: failed.status, reasonCode }, 'Omnichannel outbox processing failed');
    }
  }
}

function sanitizeFailure(error: unknown) {
  const value = error instanceof Error ? error.name : 'UNKNOWN';
  return `OUTBOX_${value.toUpperCase().replace(/[^A-Z0-9]+/gu, '_').slice(0, 80)}`;
}
