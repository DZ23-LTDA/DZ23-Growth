import { createHash } from 'node:crypto';

import { isBusinessTimeZone } from '../../../shared/src/business-date.js';
import { deterministicUuid } from '../../../shared/src/deterministic-id.js';
import { MONEY_ROUNDING_RULE_VERSION } from '../../../shared/src/rounding.js';

/**
 * F3-AE (ADR-0003): contrato `AccountingEvent` — o fato financeiro versionado e imutável que a F3 grava na
 * MESMA transação do fato (outbox `accounting_events`). Sem classificação contábil: nada de conta contábil,
 * débito/crédito ou plano de contas (F8). Só o que o financeiro já sabe: categoria e centro GERENCIAIS,
 * conta bancária, direção e o papel de cada valor.
 *
 * - Valores: centavos inteiros seguros (ADR-0001); `totalCents` = Σ `lines.amountCents` (conferido aqui e no
 *   banco). Sinal do razão: entrada/receita +, saída/despesa − (`ledger-postings.ts`).
 * - Datas (ADR-0002): `occurredOn` = data de negócio do fato; `competence` = AAAA-MM; `recordedAt` = instante
 *   UTC dado pelo banco.
 * - Idempotência: um evento por (empresa, domínio, `source.eventId`) — o id é derivado disso (HKDF), então
 *   repetir o fato bate no único e não cria outro.
 * - Sem dado pessoal: só ids (nunca nome, documento, e-mail, telefone ou texto livre).
 * - `payloadSha256` = SHA-256 do texto canônico do `jsonb` do payload (o mesmo que o Postgres produz em
 *   `payload::text`); o banco recalcula e recusa se diferir.
 */

export const ACCOUNTING_EVENT_SCHEMA_VERSION = 1 as const;
export const ACCOUNTING_EVENT_ID_INFO = 'dz23:acc-event:v1';
/**
 * Fuso padrão do evento: o da empresa que não escolheu outro (F3-FUSO). F3-FIX9: o evento leva o fuso de negócio DA
 * EMPRESA (`public.companies.timezone`, nome IANA); o banco confere com `dz23_private.is_business_time_zone` (001801).
 * Eventos gravados antes ficam com `America/Sao_Paulo` (verdade para todos: até a 001799 toda empresa estava no padrão).
 */
export const ACCOUNTING_EVENT_TIMEZONE = 'America/Sao_Paulo';
/**
 * Regras que produziram os valores (ADR-0001 §5): arredondamento e lançamentos do razão. F3-ARRED: o dinheiro passou
 * a arredondar pela NBR 5891 (`nbr5891-half-even-v1`); eventos gravados antes (e o preenchimento da 001770) ficam com
 * `half-away-v1`, a regra que gerou os valores deles.
 */
export const ACCOUNTING_RULE_VERSION = { money: MONEY_ROUNDING_RULE_VERSION, postings: 'fin-entry:v1' } as const;

export const ACCOUNTING_EVENT_TYPES = [
  'finance.document.created',
  'finance.document.amended',
  'finance.installment.cancelled',
  'finance.installment.rescheduled',
  'finance.settlement.created',
  'finance.settlement.reversed',
  'finance.renegotiation.created',
  'finance.transfer.created',
  'finance.transfer.reversed',
  'finance.bank_account.opening_balance_set',
  'payment.unapplied.received',
  'payment.unapplied.resolved',
  'payment.provider_refund.recorded',
  'payment.provider_fee.recorded',
  'payment.batch.executed',
  'banking.reconciliation.confirmed',
  'banking.reconciliation.undone',
] as const;
export type AccountingEventType = (typeof ACCOUNTING_EVENT_TYPES)[number];

/** Versão do payload de cada tipo (sobe só com mudança incompatível daquele tipo). */
export const ACCOUNTING_EVENT_TYPE_VERSIONS: Readonly<Record<AccountingEventType, number>> = Object.freeze(
  Object.fromEntries(ACCOUNTING_EVENT_TYPES.map((type) => [type, 1])) as Record<AccountingEventType, number>,
);

/** Tipos que desfazem outro evento: exigem `reversalOf` (e só eles podem ter). */
export const ACCOUNTING_REVERSAL_TYPES: readonly AccountingEventType[] = ['finance.settlement.reversed', 'finance.transfer.reversed', 'banking.reconciliation.undone'];

export const ACCOUNTING_SOURCE_DOMAINS = ['finance', 'payments', 'banking'] as const;
export type AccountingSourceDomain = (typeof ACCOUNTING_SOURCE_DOMAINS)[number];

export const ACCOUNTING_VALUE_ROLES = [
  'principal', 'multa', 'juros', 'desconto', 'acrescimo_renegociacao', 'abatimento_renegociacao', 'tarifa', 'transferencia_saida',
  'transferencia_entrada', 'saldo_inicial', 'recebido_sem_titulo', 'estorno_provedor',
] as const;
export type AccountingValueRole = (typeof ACCOUNTING_VALUE_ROLES)[number];

export const ACCOUNTING_ACTOR_KINDS = ['user', 'system', 'provider', 'job', 'migration'] as const;
export type AccountingActorKind = (typeof ACCOUNTING_ACTOR_KINDS)[number];

export type AccountingScope = { tenantId: string; companyId: string };

export interface AccountingEventLine {
  role: AccountingValueRole;
  /** Centavos com o sinal do fluxo (entrada/receita +, saída/despesa −). */
  amountCents: number;
  /** Base do razão quando o valor é uma linha de `fin_ledger_entries`; `null` = valor informativo, fora do razão. */
  basis: 'competencia' | 'caixa' | null;
  categoryId: string | null;
  costCenterId: string | null;
  bankAccountId: string | null;
  ledgerEntryId: string | null;
}

/** Ligações SEM dado pessoal (só ids e códigos). Campo novo opcional não muda versão. */
export interface AccountingEventRefs {
  documentId?: string;
  installmentIds?: string[];
  settlementId?: string;
  settlementIds?: string[];
  transferId?: string;
  renegotiationId?: string;
  chargeId?: string;
  batchId?: string;
  batchItemId?: string;
  reconciliationId?: string;
  bankTransactionIds?: string[];
  unappliedPaymentId?: string;
  partyId?: string | null;
  origin?: string;
  method?: string;
  reason?: string;
  ruleId?: string | null;
  previousDueDate?: string;
  newDueDate?: string;
}

/** O evento como é gravado em `accounting_events.payload` (sem `seq`, `recordedAt` e `payloadSha256`, que vêm do banco). */
export interface AccountingEventPayload {
  schemaVersion: typeof ACCOUNTING_EVENT_SCHEMA_VERSION;
  id: string;
  type: AccountingEventType;
  typeVersion: number;
  tenantId: string;
  companyId: string;
  /** Reservado: ainda não existe estabelecimento (ADR-0002 D-02). */
  establishmentId: string | null;
  occurredOn: string;
  competence: string | null;
  timezone: string;
  source: { domain: AccountingSourceDomain; entity: string; entityId: string; eventId: string };
  direction: 'receber' | 'pagar' | null;
  currency: 'BRL';
  totalCents: number;
  lines: AccountingEventLine[];
  refs: AccountingEventRefs;
  reversalOf: string | null;
  ruleVersion: { money: string; postings: string };
  correlation: { correlationId: string | null; causationId: string | null; idempotencyKey: string | null };
  audit: { actorId: string; actorKind: AccountingActorKind; auditAction: string };
}

/** O evento lido do log: payload + ordem de gravação, instante UTC e o SHA-256 conferido pelo banco. */
export interface AccountingEvent extends AccountingEventPayload {
  seq: string;
  recordedAt: string;
  payloadSha256: string;
}

export type AccountingEventErrorCode = 'ACCOUNTING_EVENT_INVALID' | 'ACCOUNTING_EVENT_CONFLICT';

export class AccountingEventError extends Error {
  readonly status: number;
  constructor(readonly code: AccountingEventErrorCode, message: string) {
    super(message);
    this.name = 'AccountingEventError';
    this.status = code === 'ACCOUNTING_EVENT_CONFLICT' ? 409 : 500;
  }
}

/** Id do evento: (inquilino, empresa, domínio, id do fato). O mesmo fato sempre gera o mesmo id. */
export function accountingEventId(scope: AccountingScope, domain: AccountingSourceDomain, sourceEventId: string): string {
  return deterministicUuid(ACCOUNTING_EVENT_ID_INFO, [scope.tenantId, scope.companyId, domain, sourceEventId]);
}

/* ------------------------------------------------------------------------------------------------
 * Texto canônico (igual ao `jsonb::text` do Postgres) e SHA-256
 * ---------------------------------------------------------------------------------------------- */

/**
 * Texto do valor como o Postgres escreve um `jsonb`: chaves ordenadas pelo tamanho em bytes e depois
 * byte a byte, sem chaves repetidas, separadores `", "` e `": "`, `undefined` some do objeto. Só aceita o
 * que o payload usa (objeto, lista, texto, inteiro seguro, booleano e null).
 */
export function canonicalJsonb(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Número do evento: só inteiros seguros.');
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonb(item)).join(', ')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).filter((key) => (value as Record<string, unknown>)[key] !== undefined);
    keys.sort((left, right) => {
      const a = Buffer.from(left, 'utf8');
      const b = Buffer.from(right, 'utf8');
      return a.length - b.length || Buffer.compare(a, b);
    });
    return `{${keys.map((key) => `${JSON.stringify(key)}: ${canonicalJsonb((value as Record<string, unknown>)[key])}`).join(', ')}}`;
  }
  throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Valor do evento fora do formato.');
}

export function accountingPayloadSha256(payload: AccountingEventPayload): string {
  return createHash('sha256').update(canonicalJsonb(payload), 'utf8').digest('hex');
}

/**
 * O que o fato tem de seu: payload sem correlação e sem o autor (uma repetição por outro caminho é o mesmo fato).
 * F3-FIX9: sem o fuso também — a empresa que troca de fuso e repete um fato antigo (aviso reenviado) não gera conflito;
 * vale o evento gravado, com o fuso da época (a data do fato continua conferida).
 */
export function accountingFactKey(payload: AccountingEventPayload | AccountingEvent): string {
  const { correlation: _correlation, audit: _audit, timezone: _timezone, ...rest } = payload;
  const { seq: _seq, recordedAt: _recordedAt, payloadSha256: _sha, ...fact } = rest as Partial<AccountingEvent> & typeof rest;
  return canonicalJsonb(fact);
}

/* ------------------------------------------------------------------------------------------------
 * Validação (TS; o banco confere de novo no gatilho)
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u;
const COMPETENCE = /^\d{4}-(0[1-9]|1[0-2])$/u;
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,200}$/u;
const CODE = /^[a-z][a-z0-9_.-]{0,79}$/u;
/** Chaves de `refs` que só aceitam ids (uuid). */
const REF_UUIDS = ['documentId', 'settlementId', 'transferId', 'renegotiationId', 'chargeId', 'batchId', 'batchItemId', 'reconciliationId', 'unappliedPaymentId'] as const;
const REF_UUID_LISTS = ['installmentIds', 'settlementIds', 'bankTransactionIds'] as const;
const REF_CODES = ['origin', 'method', 'reason'] as const;
const REF_KEYS = new Set<string>([...REF_UUIDS, ...REF_UUID_LISTS, ...REF_CODES, 'partyId', 'ruleId', 'previousDueDate', 'newDueDate']);

const invalid = (message: string) => new AccountingEventError('ACCOUNTING_EVENT_INVALID', message);

function oneOf<T extends string>(value: unknown, list: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(list as readonly string[]).includes(value)) throw invalid(`${label}: valor fora da lista.`);
  return value as T;
}
function uuidOrNull(value: unknown, label: string): void {
  if (value !== null && (typeof value !== 'string' || !UUID.test(value))) throw invalid(`${label}: id inválido (uuid minúsculo).`);
}

/** Confere o payload inteiro; falha fechada (é bug de quem emite, nunca dado do usuário). */
export function validateAccountingEvent(payload: AccountingEventPayload): void {
  if (!payload || typeof payload !== 'object') throw invalid('Evento vazio.');
  if (payload.schemaVersion !== ACCOUNTING_EVENT_SCHEMA_VERSION) throw invalid('Versão do envelope desconhecida.');
  const type = oneOf(payload.type, ACCOUNTING_EVENT_TYPES, 'Tipo');
  if (payload.typeVersion !== ACCOUNTING_EVENT_TYPE_VERSIONS[type]) throw invalid('Versão do tipo desconhecida.');
  if (typeof payload.tenantId !== 'string' || !SAFE_ID.test(payload.tenantId) || typeof payload.companyId !== 'string' || !SAFE_ID.test(payload.companyId)) {
    throw invalid('Empresa do evento inválida.');
  }
  const domain = oneOf(payload.source?.domain, ACCOUNTING_SOURCE_DOMAINS, 'Domínio de origem');
  if (typeof payload.source.entity !== 'string' || !/^[a-z][a-z0-9_]{1,62}$/u.test(payload.source.entity)) throw invalid('Tabela de origem inválida.');
  if (typeof payload.source.entityId !== 'string' || !SAFE_ID.test(payload.source.entityId)) throw invalid('Id da origem inválido.');
  if (typeof payload.source.eventId !== 'string' || !SAFE_ID.test(payload.source.eventId)) throw invalid('Id do fato (idempotência) inválido.');
  if (payload.id !== accountingEventId(payload, domain, payload.source.eventId)) throw invalid('Id do evento não bate com a origem.');
  if (payload.establishmentId !== null) throw invalid('Estabelecimento ainda não existe (ADR-0002 D-02).');
  if (typeof payload.occurredOn !== 'string' || !DATE.test(payload.occurredOn)) throw invalid('Data do fato: AAAA-MM-DD.');
  if (payload.competence !== null && (typeof payload.competence !== 'string' || !COMPETENCE.test(payload.competence))) throw invalid('Competência: AAAA-MM.');
  if (!isBusinessTimeZone(payload.timezone)) throw invalid('Fuso do evento desconhecido (nome IANA, ex.: America/Sao_Paulo).');
  if (payload.direction !== null) oneOf(payload.direction, ['receber', 'pagar'] as const, 'Direção');
  if (payload.currency !== 'BRL') throw invalid('Moeda: só BRL.');
  if (!Array.isArray(payload.lines) || payload.lines.length > 2000) throw invalid('Linhas do evento: lista de até 2000.');
  let total = 0;
  for (const line of payload.lines) {
    oneOf(line?.role, ACCOUNTING_VALUE_ROLES, 'Papel do valor');
    if (!Number.isSafeInteger(line.amountCents) || line.amountCents === 0) throw invalid('Valor da linha: centavos inteiros diferentes de zero.');
    if (line.basis !== null) oneOf(line.basis, ['competencia', 'caixa'] as const, 'Base');
    uuidOrNull(line.categoryId, 'Categoria');
    uuidOrNull(line.costCenterId, 'Centro de custo');
    uuidOrNull(line.bankAccountId, 'Conta');
    uuidOrNull(line.ledgerEntryId, 'Linha do razão');
    if ((line.basis === null) !== (line.ledgerEntryId === null)) throw invalid('Linha com base precisa da linha do razão (e vice-versa).');
    if (Object.keys(line).some((key) => !['role', 'amountCents', 'basis', 'categoryId', 'costCenterId', 'bankAccountId', 'ledgerEntryId'].includes(key))) {
      throw invalid('Linha com campo fora do contrato.');
    }
    total += line.amountCents;
  }
  if (!Number.isSafeInteger(total) || payload.totalCents !== total) throw invalid('Total do evento diferente da soma das linhas.');
  validateRefs(payload.refs);
  const reversal = ACCOUNTING_REVERSAL_TYPES.includes(type);
  if (reversal) uuidOrNull(payload.reversalOf, 'Evento estornado');
  if (reversal !== (payload.reversalOf !== null)) throw invalid(reversal ? 'Estorno sem o evento original.' : 'Só estorno aponta para outro evento.');
  if (payload.reversalOf === payload.id) throw invalid('Evento não estorna a si mesmo.');
  if (!payload.ruleVersion || typeof payload.ruleVersion.money !== 'string' || typeof payload.ruleVersion.postings !== 'string') throw invalid('Versão das regras ausente.');
  // F3-FIX8 (A): as mesmas chaves que o gatilho do banco aceita nos objetos do envelope (nada de texto livre ali).
  for (const [label, value, keys] of [['source', payload.source, ['domain', 'entity', 'entityId', 'eventId']],
    ['audit', payload.audit, ['actorId', 'actorKind', 'auditAction']], ['correlation', payload.correlation, ['correlationId', 'causationId', 'idempotencyKey']],
    ['ruleVersion', payload.ruleVersion, ['money', 'postings']]] as const) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${label}: objeto do contrato.`);
    const extra = Object.keys(value).find((key) => !(keys as readonly string[]).includes(key));
    if (extra !== undefined) throw invalid(`Campo fora do contrato: ${label}.${extra}.`);
  }
  const correlation = payload.correlation;
  for (const value of [correlation?.correlationId, correlation?.causationId, correlation?.idempotencyKey]) {
    if (value !== null && (typeof value !== 'string' || value.length === 0 || value.length > 200)) throw invalid('Correlação: texto de até 200 caracteres.');
  }
  if (typeof payload.audit?.actorId !== 'string' || payload.audit.actorId.length === 0 || payload.audit.actorId.length > 200) throw invalid('Autor do evento ausente.');
  oneOf(payload.audit.actorKind, ACCOUNTING_ACTOR_KINDS, 'Tipo do autor');
  if (typeof payload.audit.auditAction !== 'string' || !CODE.test(payload.audit.auditAction)) throw invalid('Ação da trilha inválida.');
}

function validateRefs(refs: AccountingEventRefs): void {
  if (!refs || typeof refs !== 'object' || Array.isArray(refs)) throw invalid('Ligações do evento ausentes.');
  for (const key of Object.keys(refs)) if (!REF_KEYS.has(key)) throw invalid(`Ligação fora do contrato: ${key}.`);
  for (const key of REF_UUIDS) if (refs[key] !== undefined) uuidOrNull(refs[key], key);
  for (const key of REF_UUID_LISTS) {
    const list = refs[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > 400) throw invalid(`${key}: lista de até 400 ids.`);
    for (const id of list) uuidOrNull(id, key);
  }
  if (refs.partyId !== undefined) uuidOrNull(refs.partyId, 'partyId');
  if (refs.ruleId !== undefined) uuidOrNull(refs.ruleId, 'ruleId');
  for (const key of REF_CODES) if (refs[key] !== undefined && (typeof refs[key] !== 'string' || !CODE.test(refs[key]))) throw invalid(`${key}: código curto em minúsculas.`);
  for (const key of ['previousDueDate', 'newDueDate'] as const) if (refs[key] !== undefined && (typeof refs[key] !== 'string' || !DATE.test(refs[key]))) throw invalid(`${key}: AAAA-MM-DD.`);
}
