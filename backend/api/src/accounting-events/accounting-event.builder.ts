import { createHash } from 'node:crypto';

import {
  ACCOUNTING_EVENT_SCHEMA_VERSION,
  ACCOUNTING_EVENT_TIMEZONE,
  ACCOUNTING_EVENT_TYPE_VERSIONS,
  ACCOUNTING_RULE_VERSION,
  AccountingEventError,
  accountingEventId,
  validateAccountingEvent,
} from './accounting-event.js';

import type {
  AccountingActorKind,
  AccountingEventLine,
  AccountingEventPayload,
  AccountingEventRefs,
  AccountingEventType,
  AccountingScope,
  AccountingSourceDomain,
  AccountingValueRole,
} from './accounting-event.js';

/**
 * F3-AE: funções puras fato → evento. Quem emite descreve o fato (`AccountingEventDraft`); aqui saem o id
 * determinístico, as versões, o total (= soma das linhas) e a validação completa do contrato.
 */

export interface AccountingEventDraft {
  type: AccountingEventType;
  occurredOn: string;
  competence?: string | null;
  source: { domain: AccountingSourceDomain; entity: string; entityId: string; eventId: string };
  direction?: 'receber' | 'pagar' | null;
  lines: AccountingEventLine[];
  refs?: AccountingEventRefs;
  /** Id do evento desfeito (estorno, desfazer conciliação). */
  reversalOf?: string | null;
  correlation?: { correlationId?: string | null; causationId?: string | null; idempotencyKey?: string | null };
  actor: { actorId: string; actorKind: AccountingActorKind };
  auditAction: string;
  /** F3-FIX9: fuso de negócio da empresa (`businessTimeZoneOf`); sem ele, o padrão America/Sao_Paulo. */
  timeZone?: string;
  /** F4-H3: estabelecimento da nota (só nos eventos do domínio `fiscal`). */
  establishmentId?: string | null;
}

const lower = (value: string) => value.toLowerCase();
const lowerOrNull = (value: string | null | undefined) => (value === null || value === undefined ? null : value.toLowerCase());

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Correlação sem dado pessoal: uuid fica como está; qualquer outro texto (chave de idempotência do cliente,
 * id do provedor) vira `sha256:<32 hex>` — continua dando para achar o pedido (mesma conta), sem guardar o texto.
 */
export function correlationRef(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (UUID.test(value)) return value.toLowerCase();
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32)}`;
}

/** AAAA-MM de uma data AAAA-MM-DD. */
export function competenceOf(date: string): string {
  return date.slice(0, 7);
}

/** Ligações que não são ids: ficam como vieram (códigos, datas e a chave de acesso, que tem letras maiúsculas no CNPJ alfanumérico). */
const VERBATIM_REFS = new Set(['origin', 'method', 'reason', 'previousDueDate', 'newDueDate', 'accessKey', 'fiscalEnvironment', 'fiscalModel', 'fiscalPurpose', 'taxKind']);

/** Tira do `refs` o que veio `undefined` e põe ids em minúsculas (o texto canônico não carrega `undefined`). */
function cleanRefs(refs: AccountingEventRefs | undefined): AccountingEventRefs {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(refs ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) out[key] = value.map((item) => lower(String(item)));
    else if (typeof value === 'string' && !VERBATIM_REFS.has(key)) out[key] = lower(value);
    else out[key] = value;
  }
  return out as AccountingEventRefs;
}

function inventoryLineFields(line: AccountingEventLine): Pick<AccountingEventLine, 'productId' | 'locationId' | 'lotId' | 'movementId'> {
  const out: Pick<AccountingEventLine, 'productId' | 'locationId' | 'lotId' | 'movementId'> = {};
  for (const key of ['productId', 'locationId', 'lotId', 'movementId'] as const) {
    const value = line[key];
    if (value !== undefined) out[key] = typeof value === 'string' ? lower(value) : value;
  }
  return out;
}

export function buildAccountingEvent(scope: AccountingScope, draft: AccountingEventDraft): AccountingEventPayload {
  const lines: AccountingEventLine[] = draft.lines.map((line) => ({ role: line.role, ...(line.taxKind === undefined ? {} : { taxKind: line.taxKind }),
    amountCents: line.amountCents, basis: line.basis, categoryId: lowerOrNull(line.categoryId), costCenterId: lowerOrNull(line.costCenterId),
    bankAccountId: lowerOrNull(line.bankAccountId), ledgerEntryId: lowerOrNull(line.ledgerEntryId),
    // F5-H1: campos da linha do estoque (só quando vierem; ids em minúsculas).
    ...inventoryLineFields(line) }));
  let total = 0;
  for (const line of lines) total += line.amountCents;
  const source = { domain: draft.source.domain, entity: draft.source.entity, entityId: lower(draft.source.entityId), eventId: draft.source.eventId };
  const payload: AccountingEventPayload = {
    schemaVersion: ACCOUNTING_EVENT_SCHEMA_VERSION,
    id: accountingEventId(scope, source.domain, source.eventId),
    type: draft.type,
    typeVersion: ACCOUNTING_EVENT_TYPE_VERSIONS[draft.type],
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    establishmentId: lowerOrNull(draft.establishmentId),
    occurredOn: draft.occurredOn,
    competence: draft.competence ?? null,
    timezone: draft.timeZone ?? ACCOUNTING_EVENT_TIMEZONE,
    source,
    direction: draft.direction ?? null,
    currency: 'BRL',
    totalCents: total,
    lines,
    refs: cleanRefs(draft.refs),
    reversalOf: lowerOrNull(draft.reversalOf),
    ruleVersion: { ...ACCOUNTING_RULE_VERSION },
    correlation: {
      correlationId: correlationRef(draft.correlation?.correlationId),
      causationId: correlationRef(draft.correlation?.causationId),
      idempotencyKey: correlationRef(draft.correlation?.idempotencyKey),
    },
    audit: { actorId: draft.actor.actorId, actorKind: draft.actor.actorKind, auditAction: draft.auditAction },
  };
  validateAccountingEvent(payload);
  return payload;
}

/* ------------------------------------------------------------------------------------------------
 * Linhas a partir do razão (cadeia de custódia: cada linha aponta a linha de fin_ledger_entries)
 * ---------------------------------------------------------------------------------------------- */

export type LedgerEntryLike = {
  id: string; basis: 'competencia' | 'caixa'; amountCents: number; categoryId: string | null; costCenterId: string | null; bankAccountId: string | null;
  sourceKind: string;
};

const ROLE_BY_KIND: Record<string, AccountingValueRole> = {
  documento: 'principal',
  cancelamento: 'principal',
  baixa_principal: 'principal',
  baixa_multa: 'multa',
  baixa_juros: 'juros',
  baixa_desconto: 'desconto',
};

/** Papel do valor pela origem da linha do razão (estorno herda o papel da linha estornada). */
export function roleOfLedgerEntry(entry: Pick<LedgerEntryLike, 'sourceKind' | 'amountCents'>, direction: 'receber' | 'pagar' | null): AccountingValueRole {
  const kind = entry.sourceKind.startsWith('estorno_') ? entry.sourceKind.slice('estorno_'.length) : entry.sourceKind;
  const reversed = entry.sourceKind.startsWith('estorno_');
  if (kind === 'transferencia') {
    const out = entry.amountCents < 0;
    return (out !== reversed) ? 'transferencia_saida' : 'transferencia_entrada';
  }
  if (kind === 'renegociacao') {
    // Acréscimo: mesmo sinal da direção (receber +, pagar −); abatimento: sinal contrário.
    const sign = direction === 'pagar' ? -1 : 1;
    const increase = (entry.amountCents * sign > 0) !== reversed;
    return increase ? 'acrescimo_renegociacao' : 'abatimento_renegociacao';
  }
  const role = ROLE_BY_KIND[kind];
  if (!role) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', `Linha do razão sem papel conhecido: ${entry.sourceKind}.`);
  return role;
}

export function linesFromLedgerEntries(entries: readonly LedgerEntryLike[], direction: 'receber' | 'pagar' | null): AccountingEventLine[] {
  return entries.map((entry) => ({
    role: roleOfLedgerEntry(entry, direction), amountCents: entry.amountCents, basis: entry.basis, categoryId: lowerOrNull(entry.categoryId),
    costCenterId: lowerOrNull(entry.costCenterId), bankAccountId: lowerOrNull(entry.bankAccountId), ledgerEntryId: lower(entry.id),
  }));
}

/** Linha informativa (fora do razão: `basis` e `ledgerEntryId` nulos). Valor zero não vira linha. */
export function infoLines(items: ReadonlyArray<{ role: AccountingValueRole; amountCents: number; bankAccountId?: string | null; categoryId?: string | null;
  costCenterId?: string | null }>): AccountingEventLine[] {
  return items.filter((item) => item.amountCents !== 0).map((item) => ({ role: item.role, amountCents: item.amountCents, basis: null,
    categoryId: lowerOrNull(item.categoryId), costCenterId: lowerOrNull(item.costCenterId), bankAccountId: lowerOrNull(item.bankAccountId), ledgerEntryId: null }));
}

/** Tipo do autor pelo ator do financeiro: perfil de gente → user; sistema por canal (migração, provedor, rotina…). */
export function actorKindOf(actor: { access: unknown; via?: string }): AccountingActorKind {
  if (actor.access !== 'system') return 'user';
  if (actor.via === 'migracao') return 'migration';
  if (actor.via === 'cobranca' || actor.via === 'lote') return 'provider';
  if (actor.via === 'recorrencia' || actor.via === 'conciliacao') return 'job';
  return 'system';
}
