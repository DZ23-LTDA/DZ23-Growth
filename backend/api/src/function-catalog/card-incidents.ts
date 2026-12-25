/**
 * F7-FIX-K4C (A6): a ficha que a execução pegou dizendo o que não é verdade sai de uso, e isso fica guardado no banco: vale para todos os processos e
 * continua valendo depois de reiniciar.
 *
 * Critério: na empresa em que aconteceu, na primeira vez; para todas, quando aconteceu em dois clientes diferentes (`function_card_state`). Volta
 * quando alguém corrige a ficha e sobe a versão dela (`version`), e isso fica no registro do servidor; ou quando quem cuida do sistema religa a versão
 * que conferiu (`function_card_reopen`, com a marca, o nome e o motivo).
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
/** A marca da ficha: a chave, a rota e a versão escrita nela. Texto e compilação não entram: `card-versions.ts` cobra a versão nova de quem muda o conteúdo. */
export function cardFingerprint(card: FunctionCard): string {
  const known = marks.get(card);
  if (known) return known;
  const { key, route, version } = card;
  const mark = sha256(canonicalJson({ v: 2, key, route, version: version ?? null }));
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
  /** As fichas de que já se avisou, neste processo, que voltaram por terem versão nova. */
  private readonly back = new Set<string>();

  constructor(private readonly app: FastifyInstance) {}

  /** A ficha está desligada para esta empresa? Lido na transação de quem pergunta. */
  async isOff(tx: DatabaseTransaction, scope: ConnectionScope, card: FunctionCard): Promise<boolean> {
    if (this.unsaved.has(this.nameOf(scope, card))) return true;
    const mark = cardFingerprint(card);
    const { rows } = await tx.execute(sql`SELECT dz23_private.function_card_state(${card.key}, ${mark}) AS state, dz23_private.function_card_other_version_off(${card.key}, ${mark}) AS other`) as unknown as { rows: { state: string | null; other: boolean }[] };
    const { state, other } = rows[0]!;
    if (state === null && other && !this.back.has(mark)) {
      this.back.add(mark);
      this.app.log.warn({ event: 'connection_operation_card_back_by_version', functionKey: card.key, cardFingerprint: mark, version: card.version }, 'uma versão anterior desta ficha está desligada; a versão nova está em uso');
    }
    return state !== null;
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
