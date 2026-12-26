/**
 * F7-K2: a porta do limite de cada conexão. Cinco funções:
 *
 *   checkConnection      pode usar esta função agora? Para consulta, para a prévia e para a lista de ferramentas. Não gasta limite.
 *   reserveUsage         confere tudo de novo e reserva o valor. Depois dela a rota roda. SÓ o despacho (K3) chama.
 *   settleUsage          grava o resultado: concluída, falhou (devolve) ou incerta (não devolve). SÓ o despacho (K3) chama.
 *   readOperationState   o que está gravado para uma operação: aconteceu, não aconteceu, em andamento ou incerto.
 *   settleLeftovers      acerta a reserva que ficou sem resultado. SÓ a rotina `acerto-limite-ia` chama.
 *
 * A conta é do banco. A linha da empresa fica travada até o fim da transação da reserva, então os pedidos de todas as instâncias entram em
 * fila e cada um soma o que o anterior já gravou. Se a transação cair, a reserva some com ela. Se o processo cair DEPOIS de ela valer, a
 * reserva continua contando até alguém dizer o resultado: na dúvida, o limite fica gasto.
 *
 * Exemplo (K4): a K4 NÃO reserva nem acerta o limite. Ela chama o despacho, que faz as duas coisas em volta da rota. Reservar antes faria o
 * despacho encontrar a operação já reservada, com outro resumo de conteúdo, e recusar toda ação.
 *   const result = await dispatcher.dispatch({ principal, card, input, idempotencyKey: operationId, before, signal }).catch((error) => {
 *     if (error instanceof DispatchError) return error;
 *     throw error;
 *   });
 *   await operations.finish(operationId, result.outcome);   // 'aconteceu', 'nao_aconteceu', 'em_andamento' ou 'incerto': o estado DESTA operação
 * Quem manda é `outcome`, nunca o código do erro nem o `status`: uma repetição pode ser recusada (conexão pausada, sem vaga, 4xx) e a primeira
 * vez ter acontecido. Só `nao_aconteceu` permite pedir de novo com outro número.
 *
 * Regras do despacho, que é quem reserva:
 * - `amountCents` vem da ficha (`card.amountCents`) com o "antes" lido de novo, nunca do que a IA mandou. `null` = a ficha não sabe: pede toque.
 * - A transação é a padrão (READ COMMITTED). Em outra, a soma poderia ser velha: a reserva se recusa a rodar.
 * - `precisa_toque` não reserva nada. A ação que a pessoa confirma na tela não gasta o limite da conexão.
 * - A mesma `operationId` de novo devolve `replayed: true` e não gasta duas vezes; com outra função ou conteúdo (`requestHash`), é erro
 *   (CONNECTION_USAGE_CONFLICT). Valor ou contagem diferente com o mesmo conteúdo é o registro relido que mudou: se a primeira vez já aconteceu,
 *   é repetição; se está incerta, é erro, porque o valor novo não foi reservado.
 * - Operação devolvida não roda de novo (CONNECTION_USAGE_CLOSED).
 * - Enquanto a primeira vez não diz o resultado, a segunda recebe CONNECTION_USAGE_RUNNING e não roda (SEG-K3-1). Sem isso, a primeira podia
 *   falhar e devolver o limite que a segunda acabou de usar. Passados 10 minutos sem resultado, o processo caiu e a repetição entra.
 */
import { sql } from 'drizzle-orm';

import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { businessDateOf } from '../../../shared/src/business-date.js';
import { isRead } from '../function-catalog/index.js';
import { isCompanyStopped, integerOf, readCompanySettings, readConnection, readConnectionNow, readDayUsage, rowsOf } from './connection-permissions.repository.js';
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
  /** SHA-256 do pedido montado: a repetição tem de levar o mesmo conteúdo. */
  requestHash?: string;
  /** Só teste: o instante que decide o dia. */
  now?: Date;
}

export type Reservation = { status: 'ok'; day: string; replayed: boolean } | UseRefused | UseNeedsTouch;
export type UsageOutcome = 'concluida' | 'falhou' | 'incerta';
export type OperationState = 'aconteceu' | 'nao_aconteceu' | 'em_andamento' | 'incerto';

/** Muito além do tempo de uma rota (30 s): depois disso, quem reservou caiu. */
const RUNNING_MINUTES = 10;

export async function checkConnection(tx: DatabaseTransaction, connection: ConnectionRef, card: ConnectionCard): Promise<UseCheck> {
  const { state, company, stopped } = await readConnectionNow(tx, connection, connection.connectionId);
  if (!state) return refused('conexao_encerrada');
  const answer = checkUse(state, card, { mcpEnabled: company.mcpEnabled, stopped }, withdrawnGroups(state.grantGroups, connection.tokenScopes));
  return answer.status === 'ok' ? { ...answer, connectionName: state.name } : answer;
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

  const [existing] = await rowsOf(tx, sql`SELECT connection_id::text AS connection_id, function_key, amount_cents, items, status, request_hash, business_date::text AS day,
      created_at > pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => ${RUNNING_MINUTES}) AS recent FROM public.connection_daily_usage
    WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId} AND operation_id = ${input.operationId}::uuid`);
  if (existing) {
    const conflict = () => new ConnectionUsageError('CONNECTION_USAGE_CONFLICT', 'a operação já reservou outra coisa.');
    const sameMeasure = integerOf(existing.amount_cents) === usage.cents && integerOf(existing.items) === usage.items;
    if (existing.connection_id !== state.id || existing.function_key !== input.card.key || (existing.request_hash ?? null) !== (input.requestHash ?? null)) throw conflict();
    // Sem o resumo do conteúdo, só a medida diz se o pedido é o mesmo.
    if (!input.requestHash && !sameMeasure) throw conflict();
    // Mesmo pedido: primeiro o que já se sabe dele (F7-K4). O registro relido ter mudado não apaga que terminou, nem que está em curso.
    if (existing.status === 'devolvida') throw new ConnectionUsageError('CONNECTION_USAGE_CLOSED', 'a operação já foi devolvida.');
    if (existing.status === 'reservada' && existing.recent === true) throw new ConnectionUsageError('CONNECTION_USAGE_RUNNING', 'a primeira vez ainda não disse o resultado.');
    // Com o mesmo conteúdo, o valor só muda se o registro relido mudou, e a própria ação pode ter feito isso. Sem saber se fez, o valor novo não vale.
    if (!sameMeasure && existing.status !== 'concluida') throw conflict();
    return { status: 'ok', day: String(existing.day), replayed: true };
  }

  // Lido depois da trava: quem esperou na fila durante a meia-noite conta no dia em que entrou.
  const day = businessDateOf(input.now ?? await databaseNow(tx), await readCompanyTimeZone(tx, input));
  const over = limitReason(usage, await readDayUsage(tx, input, state.id, day), state.limits, company.dayCents);
  if (over !== null) return needsTouch(over);
  await tx.execute(sql`INSERT INTO public.connection_daily_usage (operation_id, tenant_id, company_id, connection_id, business_date, function_key, amount_cents, invoices, messages, deletions, items, request_hash)
    VALUES (${input.operationId}::uuid, ${input.tenantId}, ${input.companyId}, ${state.id}::uuid, ${day}::date, ${input.card.key}, ${usage.cents}, ${usage.invoices}, ${usage.messages}, ${usage.deletions}, ${usage.items}, ${input.requestHash ?? null})`);
  return { status: 'ok', day, replayed: false };
}

/**
 * SEG2-1: o que está gravado para esta operação DESTA conexão; `null` = ela nunca reservou. O mesmo número usado por outra conexão da empresa não
 * diz nada sobre esta (F7-K4). Reservada sem resultado há mais de 10 minutos: quem rodava caiu.
 */
export async function readOperationState(tx: DatabaseTransaction, input: ConnectionScope & { connectionId: string; operationId: string }): Promise<OperationState | null> {
  const [row] = await rowsOf(tx, sql`SELECT status, created_at > pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => ${RUNNING_MINUTES}) AS recent FROM public.connection_daily_usage
    WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId} AND connection_id = ${input.connectionId}::uuid AND operation_id = ${input.operationId}::uuid`);
  if (!row) return null;
  if (row.status === 'concluida') return 'aconteceu';
  if (row.status === 'devolvida') return 'nao_aconteceu';
  return row.status === 'reservada' && row.recent === true ? 'em_andamento' : 'incerto';
}

const STATUS_OF: Readonly<Record<UsageOutcome, string>> = { concluida: 'concluida', falhou: 'devolvida', incerta: 'incerta' };

/**
 * Devolve no dia da reserva, não no de agora. Repetir o mesmo resultado não muda nada; `changed` diz se mudou. Devolvida que a rota confirmou
 * depois volta a contar: o que aconteceu gasta, mesmo acima do limite. `items`: quantos a ação mexeu de verdade (SEG2-5); só aumenta a conta, e
 * só junto com `concluida`. O banco confere as duas coisas.
 */
export async function settleUsage(tx: DatabaseTransaction, input: ConnectionScope & { operationId: string; outcome: UsageOutcome; items?: number }): Promise<{ changed: boolean }> {
  const target = sql`tenant_id = ${input.tenantId} AND company_id = ${input.companyId} AND operation_id = ${input.operationId}::uuid`;
  const [row] = await rowsOf(tx, sql`SELECT status FROM public.connection_daily_usage WHERE ${target} FOR UPDATE`);
  if (!row) throw new ConnectionUsageError('CONNECTION_USAGE_NOT_FOUND', 'a operação não reservou limite.');
  const status = STATUS_OF[input.outcome];
  if (row.status === status) return { changed: false };
  if (row.status === 'concluida' || (row.status === 'devolvida' && status !== 'concluida')) throw new ConnectionUsageError('CONNECTION_USAGE_CONFLICT', 'a operação já terminou com outro resultado.');
  const { items } = input;
  if (items !== undefined && (!Number.isSafeInteger(items) || items < 1)) throw new ConnectionUsageError('CONNECTION_USAGE_INVALID', 'a contagem de itens não é um número inteiro.');
  // Notas, mensagens e exclusões só contam na função que é desse tipo: zero continua zero.
  const recount = items === undefined || status !== 'concluida' ? sql`` : sql`, items = GREATEST(items, ${items}), invoices = CASE WHEN invoices > 0 THEN GREATEST(invoices, ${items}) ELSE 0 END,
      messages = CASE WHEN messages > 0 THEN GREATEST(messages, ${items}) ELSE 0 END, deletions = CASE WHEN deletions > 0 THEN GREATEST(deletions, ${items}) ELSE 0 END`;
  await tx.execute(sql`UPDATE public.connection_daily_usage SET status = ${status}, settled_at = pg_catalog.clock_timestamp()${recount} WHERE ${target}`);
  return { changed: true };
}

/** O limite é por dia: reserva mais velha que isto não segura mais nada. */
const LEFTOVER_DAYS = 31;

/**
 * F7-LOTE-IA (PEND-175): a reserva de quem caiu antes de dizer o resultado. O que vale é o pedido por trás dela: aconteceu, fica gasto; conferido que
 * não aconteceu, devolve; sem resposta, vira incerta e continua gastando. Nada volta sozinho. Linha que alguém está acertando agora fica para depois.
 */
export async function settleLeftovers(tx: DatabaseTransaction, { tenantId, companyId }: ConnectionScope, limit: number): Promise<number> {
  return (await rowsOf(tx, sql`WITH leftover AS (
      SELECT u.operation_id, CASE o.status WHEN 'completed' THEN 'concluida' WHEN 'failed' THEN 'devolvida' ELSE 'incerta' END AS result
        FROM public.connection_daily_usage AS u
        LEFT JOIN public.agent_tool_operations AS o ON o.tenant_id = u.tenant_id AND o.company_id = u.company_id AND o.id = u.operation_id AND o.connection_id = u.connection_id
       WHERE u.tenant_id = ${tenantId} AND u.company_id = ${companyId} AND u.business_date >= CURRENT_DATE - ${LEFTOVER_DAYS}::integer
         AND ((u.status = 'reservada' AND u.created_at <= pg_catalog.clock_timestamp() - pg_catalog.make_interval(mins => ${RUNNING_MINUTES})) OR (u.status = 'incerta' AND o.status IN ('completed', 'failed')))
       ORDER BY u.created_at, u.operation_id LIMIT ${limit} FOR UPDATE OF u SKIP LOCKED)
    UPDATE public.connection_daily_usage AS u SET status = leftover.result, settled_at = pg_catalog.clock_timestamp() FROM leftover
     WHERE u.tenant_id = ${tenantId} AND u.company_id = ${companyId} AND u.operation_id = leftover.operation_id RETURNING u.operation_id`)).length;
}

export async function databaseNow(tx: DatabaseTransaction): Promise<Date> {
  const [row] = await rowsOf(tx, sql`SELECT pg_catalog.clock_timestamp() AS now`);
  const now = new Date(String(row?.now));
  if (Number.isNaN(now.getTime())) throw new Error('DATABASE_CLOCK_INVALID');
  return now;
}
