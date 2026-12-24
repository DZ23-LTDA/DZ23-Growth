import { sql } from 'drizzle-orm';

import { withoutAuditOrigin } from '../audit-trail/audit-origin.js';
import { outsideReadOnly } from '../database/read-only.js';

import type { DatabaseService } from '../database/index.js';

/**
 * F7-B7 (R-F7-49): no modo `api`, a mensagem em espera anda sozinha. A cada minuto a API pergunta ao banco quais empresas têm linha
 * vencida e roda a fila de cada uma. Vários processos podem fazer isso juntos: quem impede o envio repetido é a reclamação da linha
 * (lease com SKIP LOCKED), não este temporizador.
 */
export const OUTBOX_TICK_MS = 60_000;
/** Lotes seguidos de uma mesma empresa numa rodada; o resto fica para o próximo minuto. */
const MAX_BATCHES = 20;
const CONCURRENCY = 4;

type Scope = { tenantId: string; companyId: string };
export type OutboxTickerDeps = {
  dueScopes(): Promise<readonly Scope[]>;
  run(scope: Scope): Promise<{ claimed: number }>;
  logger: { error(payload: Record<string, unknown>, message: string): void };
};

/** Empresas com linha vencida, a mais atrasada primeiro. A função do banco devolve só ids; o resto continua sob a RLS de cada uma. */
export async function dueOutboxScopes(database: DatabaseService): Promise<Scope[]> {
  const { rows } = await database.getClient().transaction((tx) => tx.execute(sql`SELECT s.tenant_id, s.company_id FROM public.list_due_omnichannel_outbox_scopes(1000) AS s`));
  return (rows as Array<{ tenant_id: string; company_id: string }>).map((row) => ({ tenantId: row.tenant_id, companyId: row.company_id }));
}

/** Só tipo e código: a mensagem do erro do banco pode levar dado do cliente. */
function safeError(error: unknown): { errorType: string; errorCode: string } {
  const code = (error as { code?: unknown } | null)?.code;
  return { errorType: error instanceof Error ? error.name : typeof error, errorCode: typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'UNKNOWN_ERROR' };
}

export class OutboxTicker {
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> | undefined;
  private stopped = false;

  constructor(private readonly deps: OutboxTickerDeps) {}

  start(): void {
    this.timer ??= setInterval(() => void this.tick(), OUTBOX_TICK_MS);
    this.timer.unref();
  }

  /** Uma rodada. Se a anterior ainda anda, não abre outra. Nunca lança. */
  async tick(): Promise<void> {
    if (this.current || this.stopped) return;
    // F7-FIX-SEG-2: a rodada cuida de todas as empresas. Não herda o somente leitura nem a origem do pedido que a acordou.
    this.current = outsideReadOnly(() => withoutAuditOrigin(() => this.round())).finally(() => { this.current = undefined; });
    await this.current;
  }

  /** Para de vez e espera a rodada em curso: fechar o banco no meio deixaria envio sem resultado. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.current;
  }

  private async round(): Promise<void> {
    let scopes: Scope[];
    try {
      scopes = [...await this.deps.dueScopes()];
    } catch (error) {
      this.deps.logger.error({ event: 'omnichannel_outbox_tick_failed', ...safeError(error) }, 'Omnichannel outbox tick could not list companies');
      return;
    }
    const lane = async () => { for (let scope = scopes.shift(); scope && !this.stopped; scope = scopes.shift()) await this.drain(scope); };
    await Promise.all(Array.from({ length: CONCURRENCY }, lane));
  }

  private async drain(scope: Scope): Promise<void> {
    try {
      for (let batch = 0; batch < MAX_BATCHES && !this.stopped; batch += 1) if ((await this.deps.run(scope)).claimed === 0) return;
    } catch (error) {
      this.deps.logger.error({ event: 'omnichannel_outbox_tick_company_failed', companyId: scope.companyId, ...safeError(error) }, 'Omnichannel outbox tick failed for a company');
    }
  }
}
