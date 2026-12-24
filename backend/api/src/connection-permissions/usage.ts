/**
 * F7-K2: a porta que o despacho (K3) e a guarda da operação (K4) chamam. Só três funções:
 *
 *   checkConnection   pode usar esta função agora? Para consulta, para a prévia e para a lista de ferramentas. Não gasta limite.
 *   reserveUsage      na transação que passa a operação a "executando": confere tudo de novo e reserva o valor. Depois dela a rota roda.
 *   settleUsage       na transação que grava o resultado: concluída, falhou (devolve) ou incerta (não devolve).
 *
 * A conta é do banco. A linha da empresa fica travada até o fim da transação da reserva, então os pedidos de todas as instâncias entram em
 * fila e cada um soma o que o anterior já gravou. Se a transação cair, a reserva some com ela. Se o processo cair DEPOIS de ela valer, a
 * reserva continua contando até alguém dizer o resultado: na dúvida, o limite fica gasto.
 *
 * Exemplo (K4):
 *   const answer = await database.withTenantScope(scope, async (tx) => {
 *     const reserved = await reserveUsage(tx, { ...scope, connectionId: principal.grantId, tokenScopes: principal.scopes, operationId, card, amountCents, items });
 *     if (reserved.status === 'ok') await operations.markRunning(tx, operationId);
 *     return reserved;                                       // 'recusado' → 403; 'precisa_toque' → a pessoa confirma na tela
 *   });
 *   // …a rota roda aqui, fora da transação…
 *   await database.withTenantScope(scope, (tx) => settleUsage(tx, { ...scope, operationId, outcome: 'concluida' }));
 *
 * Regras de quem chama:
 * - `amountCents` vem da ficha (`card.amountCents`) com o "antes" lido de novo, nunca do que a IA mandou. `null` = a ficha não sabe: pede toque.
 * - A transação é a padrão (READ COMMITTED). Em outra, a soma poderia ser velha: a reserva se recusa a rodar.
 * - `precisa_toque` não reserva nada. A ação que a pessoa confirma na tela não gasta o limite da conexão.
 * - A mesma `operationId` de novo devolve `replayed: true` e não gasta duas vezes; com outro valor ou função, é erro.
 */
import { sql } from 'drizzle-orm';

import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { businessDateOf } from '../../../shared/src/business-date.js';
import { isRead } from '../function-catalog/index.js';
import { isCompanyStopped, integerOf, readCompanySettings, readConnection, readDayUsage, rowsOf } from './connection-permissions.repository.js';
import { checkUse, limitReason, usageOf, withdrawnGroups } from './policy.js';
import { ConnectionUsageError, needsTouch, refused, type ConnectionCard, type ConnectionScope, type UseCheck, type UseNeedsTouch, type UseRefused } from './types.js';

import type { PublicScope } from '../../../shared/src/public-scopes.js';
import type { DatabaseTransaction } from '../database/index.js';

export interface ConnectionRef extends ConnectionScope {
  /** `request.delegated.grantId`: a autorização do aplicativo ou a chave de API. */
  connectionId: string;
  /** `request.delegated.scopes`: o token renovado pode ter menos que a autorização. */
  tokenScopes: readonly PublicScope[];
}

export interface ReservationInput extends ConnectionRef {
  operationId: string;
  card: ConnectionCard;
  amountCents: number | 'sem_valor' | null;
  /** Itens da ação: registros, notas ou destinatários. Padrão 1. */
  items?: number;
  /** Só teste: o instante que decide o dia. */
  now?: Date;
}

export type Reservation = { status: 'ok'; day: string; replayed: boolean } | UseRefused | UseNeedsTouch;
export type UsageOutcome = 'concluida' | 'falhou' | 'incerta';

export async function checkConnection(tx: DatabaseTransaction, connection: ConnectionRef, card: ConnectionCard): Promise<UseCheck> {
  const state = await readConnection(tx, connection, connection.connectionId, false);
  if (!state) return refused('conexao_encerrada');
  const company = await readCompanySettings(tx, connection, false);
  return checkUse(state, card, { mcpEnabled: company.mcpEnabled, stopped: await isCompanyStopped(tx, connection) }, withdrawnGroups(state.grantGroups, connection.tokenScopes));
}

export async function reserveUsage(tx: DatabaseTransaction, input: ReservationInput): Promise<Reservation> {
  if (isRead(input.card)) throw new ConnectionUsageError('CONNECTION_USAGE_INVALID', 'consulta não reserva limite: use checkConnection.');
  const usage = usageOf(input.card, input.amountCents, input.items);
  const [isolation] = await rowsOf(tx, sql`SELECT pg_catalog.current_setting('transaction_isolation') AS level`);
  if (isolation?.level !== 'read committed') throw new ConnectionUsageError('CONNECTION_USAGE_ISOLATION', 'a reserva precisa de READ COMMITTED, senão a soma do dia pode ser velha.');

  const company = await readCompanySettings(tx, input, true);
  const state = await readConnection(tx, input, input.connectionId, true);
  if (!state) return refused('conexao_encerrada');
  const allowed = checkUse(state, input.card, { mcpEnabled: company.mcpEnabled, stopped: await isCompanyStopped(tx, input) }, withdrawnGroups(state.grantGroups, input.tokenScopes));
  if (allowed.status !== 'ok') return allowed;

  const [existing] = await rowsOf(tx, sql`SELECT connection_id::text AS connection_id, function_key, amount_cents, items, status, business_date::text AS day FROM public.connection_daily_usage
    WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId} AND operation_id = ${input.operationId}::uuid`);
  if (existing) {
    const same = existing.connection_id === state.id && existing.function_key === input.card.key && integerOf(existing.amount_cents) === usage.cents && integerOf(existing.items) === usage.items;
    if (!same || existing.status === 'devolvida') throw new ConnectionUsageError('CONNECTION_USAGE_CONFLICT', same ? 'a operação já foi devolvida.' : 'a operação já reservou outra coisa.');
    return { status: 'ok', day: String(existing.day), replayed: true };
  }

  // Lido depois da trava: quem esperou na fila durante a meia-noite conta no dia em que entrou.
  const day = businessDateOf(input.now ?? await databaseNow(tx), await readCompanyTimeZone(tx, input));
  const over = limitReason(usage, await readDayUsage(tx, input, state.id, day), state.limits, company.dayCents);
  if (over !== null) return needsTouch(over);
  await tx.execute(sql`INSERT INTO public.connection_daily_usage (operation_id, tenant_id, company_id, connection_id, business_date, function_key, amount_cents, invoices, messages, deletions, items)
    VALUES (${input.operationId}::uuid, ${input.tenantId}, ${input.companyId}, ${state.id}::uuid, ${day}::date, ${input.card.key}, ${usage.cents}, ${usage.invoices}, ${usage.messages}, ${usage.deletions}, ${usage.items})`);
  return { status: 'ok', day, replayed: false };
}

const STATUS_OF: Readonly<Record<UsageOutcome, string>> = { concluida: 'concluida', falhou: 'devolvida', incerta: 'incerta' };

/** Devolve no dia da reserva, não no de agora. Repetir o mesmo resultado não muda nada; `changed` diz se mudou. */
export async function settleUsage(tx: DatabaseTransaction, input: ConnectionScope & { operationId: string; outcome: UsageOutcome }): Promise<{ changed: boolean }> {
  const target = sql`tenant_id = ${input.tenantId} AND company_id = ${input.companyId} AND operation_id = ${input.operationId}::uuid`;
  const [row] = await rowsOf(tx, sql`SELECT status FROM public.connection_daily_usage WHERE ${target} FOR UPDATE`);
  if (!row) throw new ConnectionUsageError('CONNECTION_USAGE_NOT_FOUND', 'a operação não reservou limite.');
  const status = STATUS_OF[input.outcome];
  if (row.status === status) return { changed: false };
  if (row.status !== 'reservada' && row.status !== 'incerta') throw new ConnectionUsageError('CONNECTION_USAGE_CONFLICT', 'a operação já terminou com outro resultado.');
  await tx.execute(sql`UPDATE public.connection_daily_usage SET status = ${status}, settled_at = pg_catalog.clock_timestamp() WHERE ${target}`);
  return { changed: true };
}

export async function databaseNow(tx: DatabaseTransaction): Promise<Date> {
  const [row] = await rowsOf(tx, sql`SELECT pg_catalog.clock_timestamp() AS now`);
  const now = new Date(String(row?.now));
  if (Number.isNaN(now.getTime())) throw new Error('DATABASE_CLOCK_INVALID');
  return now;
}
