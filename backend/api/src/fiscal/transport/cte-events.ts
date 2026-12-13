/**
 * F4-M1 (REQ-F4-110): eventos do CT-e que são da M1 — comprovante de entrega (110180) e o seu cancelamento (110181),
 * pela porta do provedor (`registerEvent`, D1b). Cancelamento e CC-e são da E1/E2; prestação em desacordo (610110/610111)
 * é do tomador sobre CT-e RECEBIDO (F2). Inutilização não existe no CT-e 4.00 (E3).
 *
 * Fontes: MOC CT-e 4.00 Visão Geral, tabela de eventos (110180 "Comprovante de Entrega", autor 1-Empresa Emitente) e
 * itens 6.8/6.9; schemas `evCECTe_v4.00.xsd` (dhEntrega, nDoc, xNome, latitude/longitude, hashEntrega, dhHashEntrega,
 * infEntrega/chNFe até 2000) e `evCancCECTe_v4.00.xsd` (nProtCE).
 *
 * - Só em CT-e ou CT-e Simplificado AUTORIZADO (o modelo 67 não tem o evento); senão 409 FISCAL_DELIVERY_PROOF_NOT_ALLOWED.
 * - Idempotente: a chave do pedido vira a `idempotencia` do evento no provedor (ONB-040) e fica marcada no evento da
 *   linha do tempo; a mesma chave devolve o MESMO evento sem chamar o provedor de novo; a mesma chave com outro corpo →
 *   409 FISCAL_IDEMPOTENCY_CONFLICT.
 * - F4-FIX-DS-C (C-03): antes de chamar o provedor o pedido grava uma RESERVA (evento `processando` com a marca da chave)
 *   na linha do tempo; o segundo pedido com a mesma chave (clique duplo) vê a reserva e vira repetição (o provedor é
 *   chamado uma vez); quem chega junto é desempatado pelo índice único da sequência do evento. Reserva sem resultado há
 *   mais de 2 minutos (o envio caiu) → o mesmo pedido reenvia com a MESMA chave no provedor (ONB-040: nunca dois eventos).
 * - O evento vai ao provedor e ao ambiente que emitiram (roteador da D5, `forDocument`); a capacidade do modelo é
 *   conferida antes (`capabilities().byModel[type].events`).
 * - Trilha `fiscal.cte.delivery_proof` / `fiscal.cte.delivery_proof_cancel` na mesma transação do evento.
 */
import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { providerEventSequence } from '../archive/archive.types.js';

import { ProviderError } from '../providers/provider-errors.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { DEFAULT_BUSINESS_TIME_ZONE, isBusinessTimeZone } from '../../../../shared/src/business-date.js';
import { isValidAccessKey } from '../../../../shared/src/fiscal-keys.js';
import { dhEmiFor } from '../dh-emi.js';
import { TransportServiceError } from './transport-service.types.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { FiscalIssuanceBackend } from '../issuance/fiscal-document.repository.js';
import type {
  FiscalActorContext, FiscalDocumentEvent, FiscalDocumentEventResult, FiscalDocumentRow, FiscalProviderResolver, FiscalScope,
} from '../issuance/fiscal-document.types.js';
import type { ProviderEventKind, ProviderEventOutcome } from '../providers/fiscal-provider.port.js';

export interface DeliveryProofInput {
  idempotencyKey: string;
  /** dhEntrega: data e hora da entrega com fuso (AAAA-MM-DDTHH:MM:SS±HH:MM). */
  deliveredAt: string;
  /** nDoc: documento de quem recebeu (2 a 20 caracteres). */
  receiverDocument: string;
  /** xNome: nome de quem recebeu (2 a 60 caracteres). */
  receiverName: string;
  latitude?: string | null;
  longitude?: string | null;
  /** hashEntrega: SHA-1 em Base64 (28 caracteres) da chave do CT-e + imagem da entrega, calculado por quem capturou. */
  deliveryHash: string;
  /** dhHashEntrega. */
  deliveryHashAt: string;
  /** infEntrega/chNFe (só CT-e com serviço normal). */
  deliveredKeys?: string[];
}

export interface DeliveryProofCancelInput {
  idempotencyKey: string;
  /** nProtCE: protocolo do evento de comprovante a cancelar (15 dígitos). */
  proofProtocol: string;
}

export interface CteEventsDeps<Tx = unknown> {
  backend: FiscalIssuanceBackend<Tx>;
  providers: FiscalProviderResolver;
  clock: { now(): Date };
  /**
   * FIX-O9 (17): fuso do estabelecimento da nota (`company_establishments.time_zone`), para a data e hora LOCAIS do comprovante
   * (sem deslocamento) virarem o instante certo (MT/AM/AC não são -03:00). Ausente: o fuso padrão do negócio (Brasília).
   */
  establishmentTimeZone?: (scope: { tenantId: string; companyId: string }, establishmentId: string) => Promise<string | null>;
}

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2})$/u;
const BASE64_SHA1 = /^[A-Za-z0-9+/]{27}=$/u;
const COORD = /^-?\d{1,3}\.\d{1,6}$/u;
const KEY = /^[!-~]{16,128}$/u;
const MARK = 'idem:';

const FINAL: readonly FiscalDocumentEventResult[] = ['registrado', 'rejeitado'];
/** Texto da reserva (evento `processando` gravado antes do envio) e quanto tempo ela segura um reenvio da mesma chave. */
const CLAIM_NOTE = 'reservado para envio';
const CLAIM_LEASE_MS = 2 * 60 * 1000;
const LOST_CLAIM = new Error('reserva do evento ganha por outro pedido');

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const isClaim = (event: FiscalDocumentEvent) => event.result === 'processando' && (event.message ?? '').includes(CLAIM_NOTE);

/** Violação do índice único da sequência do evento (dois pedidos gravando ao mesmo tempo), no erro do driver ou na causa. */
function isSequenceConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    const record = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (record.code === '23505' && record.constraint === 'fiscal_document_events_sequence_key') return true;
    current = record.cause;
  }
  return false;
}

/** Roda a reserva; perdeu a corrida (índice único ou outro pedido reservou antes) → relê, e a releitura vira repetição. */
async function claimOnce<Tx, T>(backend: FiscalIssuanceBackend<Tx>, scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await backend.transaction(scope, work);
    } catch (error) {
      if (attempt >= 3 || (error !== LOST_CLAIM && !isSequenceConflict(error))) throw error;
    }
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined && item !== null)
      .sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function invalid(field: string, problem: string): TransportServiceError {
  return new TransportServiceError('FISCAL_TRANSPORT_INVALID', `Comprovante de entrega fora do leiaute: ${field} — ${problem}.`, {
    problems: [{ field, problem, source: 'evCECTe_v4.00.xsd / evCancCECTe_v4.00.xsd (PL CT-e 4.00)' }],
  });
}

/** Dados do evento 110180 no formato do leiaute (`dados` do evento, ONB-040). */
export function deliveryProofData(input: DeliveryProofInput): Record<string, unknown> {
  if (typeof input.deliveredAt !== 'string' || !DATE_TIME.test(input.deliveredAt)) throw invalid('dhEntrega', 'data e hora com fuso');
  if (typeof input.receiverDocument !== 'string' || input.receiverDocument.trim().length < 2 || input.receiverDocument.trim().length > 20) throw invalid('nDoc', '2 a 20 caracteres');
  if (typeof input.receiverName !== 'string' || input.receiverName.trim().length < 2 || input.receiverName.trim().length > 60) throw invalid('xNome', '2 a 60 caracteres');
  if (typeof input.deliveryHash !== 'string' || !BASE64_SHA1.test(input.deliveryHash)) throw invalid('hashEntrega', 'SHA-1 em Base64 (28 caracteres)');
  if (typeof input.deliveryHashAt !== 'string' || !DATE_TIME.test(input.deliveryHashAt)) throw invalid('dhHashEntrega', 'data e hora com fuso');
  for (const [field, value] of [['latitude', input.latitude], ['longitude', input.longitude]] as const) {
    if (value !== undefined && value !== null && (typeof value !== 'string' || !COORD.test(value))) throw invalid(field, 'graus decimais');
  }
  const keys = input.deliveredKeys ?? [];
  if (!Array.isArray(keys) || keys.length > 2000) throw invalid('infEntrega', 'até 2000 NF-e');
  keys.forEach((key, index) => {
    if (typeof key !== 'string' || !isValidAccessKey(key) || key.slice(20, 22) !== '55') throw invalid(`infEntrega[${index}].chNFe`, 'chave de NF-e (44, DV, modelo 55)');
  });
  return Object.fromEntries(Object.entries({
    dhEntrega: input.deliveredAt, nDoc: input.receiverDocument.trim(), xNome: input.receiverName.trim(), latitude: input.latitude ?? null,
    longitude: input.longitude ?? null, hashEntrega: input.deliveryHash, dhHashEntrega: input.deliveryHashAt,
    infEntrega: keys.length > 0 ? keys.map((chNFe) => ({ chNFe })) : null,
  }).filter(([, value]) => value !== null));
}

export type CteEventResult = {
  event: FiscalDocumentEvent;
  outcome: { status: ProviderEventOutcome['status']; protocol: string | null; sequence: number | null; rejection: { code: string; message: string } | null };
  replayed: boolean;
};

type ReplayOrRow = { replay: FiscalDocumentEvent } | { row: FiscalDocumentRow; stale: boolean };

const outcomeOf = (event: FiscalDocumentEvent): CteEventResult['outcome'] => ({
  status: event.result === 'registrado' ? 'registrado' : event.result === 'rejeitado' ? 'rejeitado' : event.result === 'processando' ? 'processando' : 'situacao_incerta',
  protocol: event.protocol, sequence: null, rejection: null,
});

async function register<Tx>(
  deps: CteEventsDeps<Tx>, ctx: FiscalActorContext, documentId: string, kind: Extract<ProviderEventKind, 'comprovante_entrega' | 'cancelamento_comprovante_entrega'>,
  idempotencyKey: string, data: Record<string, unknown>,
): Promise<CteEventResult> {
  if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey)) throw invalid('idempotencyKey', '16 a 128 caracteres');
  const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
  const marker = `${MARK}${sha256(`${documentId}|${kind}|${idempotencyKey}`).slice(0, 32)}`;
  const bodyHash = sha256(canonical(data)).slice(0, 16);
  const repository = deps.backend.repository;
  const label = kind === 'comprovante_entrega' ? 'Comprovante de entrega' : 'Cancelamento do comprovante de entrega';

  /** A nota e o que esta chave já gravou: o resultado (repetição), uma reserva parada (reenvio) ou nada. */
  const load = async (tx: Tx): Promise<ReplayOrRow> => {
    const row = await repository.findById(tx, scope, documentId, ctx.ownOnly ? ctx.actorId : undefined);
    if (!row) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
    const previous = (await repository.listEvents(tx, scope, row.id)).filter((event) => event.kind === kind && (event.message ?? '').includes(marker));
    if (previous.length > 0) {
      if (!(previous[0]!.message ?? '').includes(`corpo:${bodyHash}`)) throw new TransportServiceError('FISCAL_IDEMPOTENCY_CONFLICT');
      const last = previous.find((event) => FINAL.includes(event.result)) ?? previous.at(-1)!;
      // Reserva parada (o envio anterior caiu antes de gravar o resultado): reenvia com a MESMA chave no emissor (ONB-040).
      const stale = isClaim(last) && deps.clock.now().getTime() - Date.parse(last.occurredAt) >= CLAIM_LEASE_MS;
      return stale ? { row, stale: true } : { replay: last };
    }
    if ((row.type !== 'cte' && row.type !== 'cte_simplificado') || row.status !== 'autorizada' || !row.accessKey || !row.protocol) {
      throw new TransportServiceError('FISCAL_DELIVERY_PROOF_NOT_ALLOWED', undefined, { type: row.type, status: row.status });
    }
    return { row, stale: false };
  };

  const seen = await deps.backend.transaction(scope, load);
  if ('replay' in seen) return { event: seen.replay, outcome: outcomeOf(seen.replay), replayed: true };
  const resolved = await deps.providers.forDocument(scope, seen.row);
  const capabilities = resolved.client.capabilities().byModel[seen.row.type];
  if (!resolved.client.registerEvent || !capabilities?.events.includes(kind)) {
    throw new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', { message: 'O emissor desta nota não oferece o comprovante de entrega do CT-e. Nada foi enviado.' });
  }
  // Reserva na linha do tempo ANTES de chamar o emissor: o segundo pedido com a mesma chave (clique duplo) vê a reserva e
  // vira repetição, sem chamar o emissor; o índice único da sequência do evento desempata quem chega junto.
  const claimed = seen.stale ? seen : await claimOnce(deps.backend, scope, async (tx) => {
    const current = await load(tx);
    if ('replay' in current || current.stale) return current;
    const claim = await repository.appendEvent(tx, scope, {
      documentId: current.row.id, kind, result: 'processando', statusBefore: current.row.status, statusAfter: current.row.status, protocol: null,
      providerStatus: 'enviando', httpStatus: null, errorCode: null, message: `${label} ${CLAIM_NOTE}. ${marker} corpo:${bodyHash}`,
      actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: deps.clock.now().toISOString(),
    });
    // Ganha a reserva de menor sequência (a ordem de gravação; o instante do evento é o do início da transação).
    const claims = (await repository.listEvents(tx, scope, current.row.id)).filter((event) => event.kind === kind && (event.message ?? '').includes(marker));
    if (claims.some((event) => event.sequence < claim.sequence)) throw LOST_CLAIM;
    return current;
  });
  if ('replay' in claimed) return { event: claimed.replay, outcome: outcomeOf(claimed.replay), replayed: true };
  const { row } = claimed;
  const outcome = await resolved.client.registerEvent(resolved.context, {
    type: row.type, reference: row.reference, kind, idempotencyKey: `ce-${marker.slice(MARK.length)}`, data,
  });
  const result = outcome.status === 'registrado' ? 'registrado' : outcome.status === 'rejeitado' ? 'rejeitado' : outcome.status;
  const event = await deps.backend.transaction(scope, async (tx) => {
    const appended = await repository.appendEvent(tx, scope, {
      documentId: row.id, kind, result, statusBefore: row.status, statusAfter: row.status, protocol: outcome.protocol ?? null,
      providerStatus: outcome.status, httpStatus: null, errorCode: outcome.rejection?.code ?? null,
      message: `${label} ${result}. ${marker} corpo:${bodyHash}`,
      actorId: ctx.actorId, actorKind: ctx.actorKind, occurredAt: deps.clock.now().toISOString(),
      // F4-FIX-O7 (item 1): o nSeqEvento do emissor vai com o evento registrado; a rotina do arquivo fiscal guarda o XML por ele.
      providerSequence: result === 'registrado' ? providerEventSequence(outcome) : null,
    });
    await ctx.audit({
      action: kind === 'comprovante_entrega' ? 'fiscal.cte.delivery_proof' : 'fiscal.cte.delivery_proof_cancel', resource: 'fiscal_document', recordId: row.id,
      summary: `${kind === 'comprovante_entrega' ? 'Comprovante de entrega do CT-e' : 'Cancelamento do comprovante de entrega do CT-e'}: ${result}.`,
      after: { kind, result, protocol: outcome.protocol ?? null, sequence: outcome.sequence ?? null },
    }, tx);
    return appended;
  });
  return {
    event,
    outcome: { status: outcome.status, protocol: outcome.protocol ?? null, sequence: outcome.sequence ?? null, rejection: outcome.rejection ?? null },
    replayed: false,
  };
}
/** Data e hora LOCAIS, sem deslocamento ("2026-12-11T10:30" ou com segundos): o servidor aplica o fuso do estabelecimento. */
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/u;

/**
 * FIX-O9 (17): "2026-12-11T10:30" no fuso `timeZone` → "2026-12-11T10:30:00-04:00" (o deslocamento do próprio instante, com
 * horário de verão se houver). Duas passadas acertam a virada de fuso; o resultado repete a hora digitada.
 *
 * FIX-O10 (1): o resultado TEM de repetir ano, mês, dia, hora, minuto e segundo digitados; se não repete, a data não existe e
 * é recusada (`invalid(field)`), nunca trocada por outro instante: 31/02, 29/02 fora do bissexto, 24:00, minuto ou segundo 60
 * e a hora que o fuso pulou na entrada do horário de verão. Hora repetida na saída do horário de verão (existe duas vezes): é
 * aceita com o deslocamento que a segunda passada encontra — o instante é real e a hora é a digitada. O Brasil não tem horário
 * de verão desde 2019; a conferência continua valendo para datas antigas e para qualquer fuso com virada.
 */
export function zonedDateTime(local: string, timeZone: string, field = 'dhEntrega'): string {
  const match = LOCAL_DATE_TIME.exec(local);
  if (!match) return local;
  const [, year, month, day, hour, minute, second] = match;
  const wall = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second ?? '0'));
  const offsetAt = (instant: number) => {
    const zoned = dhEmiFor(new Date(instant), timeZone);
    const sign = zoned.at(-6) === '-' ? -1 : 1;
    return sign * (Number(zoned.slice(-5, -3)) * 60 + Number(zoned.slice(-2)));
  };
  let instant = wall - offsetAt(wall) * 60_000;
  instant = wall - offsetAt(instant) * 60_000;
  const zoned = dhEmiFor(new Date(instant), timeZone);
  if (zoned.slice(0, 19) !== `${year}-${month}-${day}T${hour}:${minute}:${second ?? '00'}`) {
    throw invalid(field, 'data e hora que não existem no calendário ou no fuso do estabelecimento');
  }
  return zoned;
}

/** Comprovante de entrega (110180) de CT-e ou CT-e Simplificado autorizado. */
export async function registerDeliveryProof<Tx>(deps: CteEventsDeps<Tx>, ctx: FiscalActorContext, documentId: string, input: DeliveryProofInput): Promise<CteEventResult> {
  const local = [input.deliveredAt, input.deliveryHashAt].some((value) => typeof value === 'string' && LOCAL_DATE_TIME.test(value));
  let zoned = input;
  if (local) {
    // Hora sem fuso: o fuso é o do estabelecimento da nota (a nota precisa existir e estar ao alcance de quem pede).
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const row = await deps.backend.transaction(scope, (tx) => deps.backend.repository.findById(tx, scope, documentId, ctx.ownOnly ? ctx.actorId : undefined));
    if (!row) throw new FiscalIssuanceError('FISCAL_DOCUMENT_NOT_FOUND');
    const found = deps.establishmentTimeZone ? await deps.establishmentTimeZone(scope, row.establishmentId) : DEFAULT_BUSINESS_TIME_ZONE;
    const timeZone = isBusinessTimeZone(found) ? found : DEFAULT_BUSINESS_TIME_ZONE;
    zoned = {
      ...input, deliveredAt: zonedDateTime(input.deliveredAt, timeZone, 'dhEntrega'), deliveryHashAt: zonedDateTime(input.deliveryHashAt, timeZone, 'dhHashEntrega'),
    };
  }
  return register(deps, ctx, documentId, 'comprovante_entrega', zoned.idempotencyKey, deliveryProofData(zoned));
}

/** Cancelamento do comprovante de entrega (110181), com o protocolo do evento a cancelar. */
export function cancelDeliveryProof<Tx>(deps: CteEventsDeps<Tx>, ctx: FiscalActorContext, documentId: string, input: DeliveryProofCancelInput): Promise<CteEventResult> {
  if (typeof input.proofProtocol !== 'string' || !/^\d{15}$/u.test(input.proofProtocol)) throw invalid('nProtCE', 'protocolo de 15 dígitos do comprovante');
  return register(deps, ctx, documentId, 'cancelamento_comprovante_entrega', input.idempotencyKey, { nProtCE: input.proofProtocol });
}

/** FIX-O9 (17): o fuso do estabelecimento (`company_establishments.time_zone`), lido no escopo da empresa (RLS). */
export function postgresEstablishmentTimeZone(database: { withTenantScope<T>(scope: { tenantId: string; companyId: string }, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> }) {
  return async (scope: { tenantId: string; companyId: string }, establishmentId: string): Promise<string | null> => {
    const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT e.time_zone FROM public.company_establishments AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${establishmentId}::uuid LIMIT 1`));
    const row = (result.rows as Array<{ time_zone: string }>)[0];
    return row?.time_zone ?? null;
  };
}