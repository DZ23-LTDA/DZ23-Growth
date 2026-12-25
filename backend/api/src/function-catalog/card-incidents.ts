/**
 * F7-FIX-K4C (A6): a ficha que a execução pegou dizendo o que não é verdade sai de uso, e isso fica guardado no banco: vale para todos os processos e
 * continua valendo depois de reiniciar.
 *
 * Critério: na empresa em que aconteceu, na primeira vez; para todas, quando aconteceu em dois clientes diferentes (`function_card_state`). Volta
 * sozinha quando a ficha muda, porque a marca dela muda; ou quando quem cuida do sistema religa (`function_card_reopen`), com nome e motivo.
 */
import { sql } from 'drizzle-orm';

import { canonicalJson, sha256 } from '../agent-executions/action-preview.js';
import { withoutAuditOrigin } from '../audit-trail/audit-origin.js';

import type { FastifyInstance } from 'fastify';
import type { ConnectionScope } from '../connection-permissions/types.js';
import type { DatabaseTransaction } from '../database/connection/client.js';
import type { CardProblem } from '../database/record-guard.js';
import type { FunctionCard } from './types.js';

const marks = new WeakMap<FunctionCard, string>();
/** O que a ficha declara sobre o que a rota faz. Mudou, é outra ficha. */
export function cardFingerprint(card: FunctionCard): string {
  const known = marks.get(card);
  if (known) return known;
  const { route, records, createsOnly, alsoUpdates, sendsOut, writesOnce, releaseAfterWrite } = card;
  const mark = sha256(canonicalJson(JSON.parse(JSON.stringify({ v: 1, route, records: records?.toString(), createsOnly, alsoUpdates, sendsOut, writesOnce, releaseAfterWrite }))));
  marks.set(card, mark);
  return mark;
}

const EXPLAINED: Readonly<Record<CardProblem, string>> = {
  registros: 'a rota mudou um registro que não está em records nem em alsoUpdates',
  etapas: 'a rota gravou em mais de uma etapa, e a ficha diz writesOnce',
  terceiro: 'a rota falou com alguém de fora do DZ23, e a ficha não tem sendsOut',
};

export class CardIncidents {
  /** Só enquanto o banco não aceitou o registro: este processo, pelo menos, não oferece a ficha. */
  private readonly unsaved = new Set<string>();

  constructor(private readonly app: FastifyInstance) {}

  /** A ficha está desligada para esta empresa? Lido na transação de quem pergunta. */
  async isOff(tx: DatabaseTransaction, scope: ConnectionScope, card: FunctionCard): Promise<boolean> {
    if (this.unsaved.has(this.nameOf(scope, card))) return true;
    const { rows } = await tx.execute(sql`SELECT dz23_private.function_card_state(${card.key}, ${cardFingerprint(card)}) AS state`) as unknown as { rows: { state: string | null }[] };
    return rows[0]!.state !== null;
  }

  /** Nunca lança. A gravação é à parte: a transação da rota pode estar sendo desfeita, e quem avisa é o servidor, não a ação. */
  async report({ tenantId, companyId }: ConnectionScope, card: FunctionCard, problem: CardProblem, detail: string, operationId: string): Promise<void> {
    const scope = { tenantId, companyId };
    const name = this.nameOf(scope, card);
    this.unsaved.add(name);
    this.app.log.error({ event: 'connection_operation_card_off', functionKey: card.key, cardFingerprint: cardFingerprint(card), problem, detail, operationId, tenantId, companyId }, `${EXPLAINED[problem]}; a ficha saiu de uso`);
    try {
      await withoutAuditOrigin(() => this.app.database.withTenantScope(scope, (tx) => tx.execute(sql`INSERT INTO public.function_card_incidents (tenant_id, company_id, function_key, card_fingerprint, problem, detail, operation_id)
        VALUES (${tenantId}, ${companyId}, ${card.key}, ${cardFingerprint(card)}, ${problem}, ${detail.slice(0, 500) || problem}, ${operationId}::uuid) ON CONFLICT DO NOTHING`)));
      this.unsaved.delete(name);
    } catch (error) {
      this.app.log.error({ event: 'connection_operation_card_off_not_saved', functionKey: card.key, problem, err: error }, 'a ficha errada não foi registrada no banco; só este processo sabe dela');
    }
  }

  private nameOf({ tenantId, companyId }: ConnectionScope, card: FunctionCard): string {
    return `${tenantId}:${companyId}:${card.key}:${cardFingerprint(card)}`;
  }
}
