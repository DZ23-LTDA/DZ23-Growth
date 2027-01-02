import { sql } from 'drizzle-orm';

import type { StripeWebhookService } from '../../billing/webhooks/stripe-webhook.service.js';
import type { DatabaseService } from '../../database/index.js';

/*
 * O que parou, num lugar só, e a repetição segura (administração master).
 *
 * Quem ataca: alguém com sessão master tomada, um aviso forjado de provedor ou um clique repetido. O que barra:
 *   - lista e repetição exigem platform:admin com sessão forte recente, e o banco recusa as duas funções sem o ator da plataforma;
 *   - de quem pede vem só a fila (lista fechada) e o código do item; o conteúdo nunca vem do pedido nem aparece na resposta;
 *   - repetir devolve a MESMA linha à fila, ou lê o MESMO aviso na Stripe; a reserva de cada fila decide quem processa, uma vez;
 *   - item que não está parado, que é de fila sem repetição ou que não existe responde igual: 404;
 *   - cada repetição fica gravada com quem, o quê, quando e o que deu, em tabela que não muda nem apaga; no aviso da Stripe, o pedido é
 *     gravado antes do efeito: se o processo cair no meio, ele tem autor.
 */

/** O que a administração pode mandar repetir, e por quê. As outras filas só aparecem, com o que fazer escrito na tela. */
export const STOPPED_QUEUES = {
  avisos_da_stripe: true,
  notas_em_duvida: true,
  arquivos_fiscais: true,
  devolucoes_de_cota: true,
  relatorios: true,
  apagamentos: true,
  /** Uma pessoa confere na Stripe; repetir daria a mesma resposta. */
  assinaturas_desconhecidas: false,
  /** O provedor reenvia, e a conferência dos pagamentos pergunta a ele a cada rodada. */
  avisos_de_pagamento: false,
  /** Pacote que falhou é registro final: a empresa pede outro. */
  pacotes_fiscais: false,
  /** O caixa tenta de novo na venda seguinte e no fechamento. */
  vendas_do_caixa: false,
  /** Mensagem, cobrança e e-mail podem ter saído: repetir mandaria duas vezes. */
  mensagens: false,
  cobrancas: false,
  emails: false,
  /** O link venceu: a pessoa pede outro. */
  redefinicoes_de_senha: false,
} as const satisfies Record<string, boolean>;

export type StoppedQueue = keyof typeof STOPPED_QUEUES;
export const STOPPED_QUEUE_NAMES = Object.keys(STOPPED_QUEUES) as [StoppedQueue, ...StoppedQueue[]];

export type StoppedItem = {
  queue: StoppedQueue;
  id: string;
  companyId: string | null;
  reason: string | null;
  attempts: number | null;
  stoppedAt: string;
  /** Já está na vez de tentar: repetir não adiantaria nada. */
  waiting: boolean;
  lastRetry: { at: string; outcome: string } | null;
};
export type StoppedQueueSummary = { queue: StoppedQueue; retryable: boolean; total: number; items: StoppedItem[] };
/** requeued: voltou à fila e a rotina dela tenta na próxima rodada. processed: terminou agora. kept: tentou e continua parado. */
export type StoppedRetry = { id: string; ok: boolean; retried: true; status: 'requeued' | 'processed' | 'kept'; reason: string | null };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const STRIPE_EVENT = /^evt_[A-Za-z0-9_]{1,250}$/u;

export class StoppedWorkNotFoundError extends Error {
  readonly code = 'PLATFORM_STOPPED_WORK_NOT_FOUND';
  readonly statusCode = 404;
  constructor() {
    super('Este item não está mais parado. Atualize a lista.');
  }
}

type Row = {
  queue: StoppedQueue; item_id: string; company_id: string | null; reason: string | null; attempts: number | null; stopped_at: Date | string;
  waiting: boolean; retried_at: Date | string | null; retry_outcome: string | null; total: string | number;
};
const iso = (value: Date | string) => new Date(value).toISOString();

export class StoppedWorkService {
  constructor(
    private readonly database: Pick<DatabaseService, 'withPlatformScope'>,
    private readonly stripe: Pick<StripeWebhookService, 'reprocess'>,
  ) {}

  /** Toda fila aparece, mesmo vazia: fila que some da tela parece fila que ninguém olha. */
  async list(platformActorId: string, page: { queue?: StoppedQueue; limit: number; offset: number }): Promise<StoppedQueueSummary[]> {
    const result = await this.database.withPlatformScope(platformActorId, (tx) => tx.execute(sql`
      SELECT * FROM dz23_api.list_platform_stopped_work(${page.queue ?? null}::text, ${page.limit}::integer, ${page.offset}::integer)`));
    const rows = result.rows as Row[];
    return STOPPED_QUEUE_NAMES.filter((queue) => page.queue === undefined || queue === page.queue).map((queue) => {
      const own = rows.filter((row) => row.queue === queue);
      return {
        queue, retryable: STOPPED_QUEUES[queue], total: Number(own[0]?.total ?? 0),
        items: own.map((row) => ({
          queue, id: row.item_id, companyId: row.company_id, reason: row.reason, attempts: row.attempts, stoppedAt: iso(row.stopped_at), waiting: row.waiting,
          lastRetry: row.retried_at && row.retry_outcome ? { at: iso(row.retried_at), outcome: row.retry_outcome } : null,
        })),
      };
    });
  }

  async retry(platformActorId: string, queue: StoppedQueue, id: string): Promise<StoppedRetry> {
    if (queue === 'avisos_da_stripe') return this.retryStripe(platformActorId, id);
    if (!STOPPED_QUEUES[queue] || !UUID.test(id)) throw new StoppedWorkNotFoundError();
    const result = await this.database.withPlatformScope(platformActorId, (tx) => tx.execute(sql`
      SELECT dz23_api.retry_platform_stopped_work(${queue}::text, ${id}::uuid) AS outcome`));
    if ((result.rows[0] as { outcome?: string } | undefined)?.outcome !== 'requeued') throw new StoppedWorkNotFoundError();
    return { id, ok: true, retried: true, status: 'requeued', reason: null };
  }

  private async retryStripe(platformActorId: string, id: string): Promise<StoppedRetry> {
    if (!STRIPE_EVENT.test(id)) throw new StoppedWorkNotFoundError();
    // A política do banco só mostra à plataforma o aviso sem conclusão: o concluído e o inexistente respondem igual.
    const found = await this.database.withPlatformScope(platformActorId, (tx) => tx.execute(sql`
      SELECT 1 AS found FROM public.webhook_events WHERE stripe_event_id = ${id} AND status = 'received' AND event_type <> 'checkout.session.completed' AND deleted_at IS NULL`));
    if (found.rows.length === 0) throw new StoppedWorkNotFoundError();
    await this.record(platformActorId, id, 'requested');
    try {
      const result = await this.stripe.reprocess(id);
      const ok = result.processed;
      await this.record(platformActorId, id, ok ? 'processed' : result.reasonCode ?? 'failed');
      return { id, ok, retried: true, status: ok ? 'processed' : 'kept', reason: ok ? null : result.reasonCode ?? null };
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      await this.record(platformActorId, id, typeof code === 'string' && /^[A-Za-z0-9_]{1,100}$/u.test(code) ? code : 'failed');
      throw error;
    }
  }

  private async record(platformActorId: string, id: string, outcome: string): Promise<void> {
    await this.database.withPlatformScope(platformActorId, (tx) => tx.execute(sql`
      INSERT INTO public.platform_stopped_work_retries (queue, item_id, actor_id, outcome) VALUES ('avisos_da_stripe', ${id}, ${platformActorId.trim()}, ${outcome})`));
  }
}
