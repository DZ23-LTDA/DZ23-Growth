import { createHash } from 'node:crypto';

import { DEFAULT_BUSINESS_TIME_ZONE, isBusinessTimeZone } from '../../../shared/src/business-date.js';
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
export const ACCOUNTING_EVENT_TIMEZONE = DEFAULT_BUSINESS_TIME_ZONE;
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
  // F4-H3 (adendo F4 da ADR-0003): fatos fiscais (domínio `fiscal`) e, para o contrato F3↔F4 da H4 (ADR-0006 §2.2/§2.4),
  // a retenção na fonte como baixa sem caixa no razão por competência (domínio `finance`).
  'fiscal.document.authorized',
  'fiscal.document.cancelled',
  'fiscal.document.returned',
  'fiscal.received.registered',
  'finance.withholding.recorded',
  'finance.withholding.reversed',
  // F5-H1 (ADR-0007 §2.13): fatos do razão de estoque (domínio `inventory`), um evento por operação e tipo, sem conta contábil.
  'inventory.receipt.posted',
  'inventory.cogs.posted',
  'inventory.adjustment.posted',
  'inventory.production.posted',
  'inventory.service_order.consumed',
  'inventory.movement.reversed',
  'inventory.purchase_return.posted',
] as const;
export type AccountingEventType = (typeof ACCOUNTING_EVENT_TYPES)[number];

/** F5-H1: os tipos do domínio `inventory` (o banco confere a mesma lista: `c_inventory_types`). */
export const INVENTORY_ACCOUNTING_EVENT_TYPES = ['inventory.receipt.posted', 'inventory.cogs.posted', 'inventory.adjustment.posted', 'inventory.production.posted',
  'inventory.service_order.consumed', 'inventory.movement.reversed', 'inventory.purchase_return.posted'] as const satisfies readonly AccountingEventType[];
export type InventoryAccountingEventType = (typeof INVENTORY_ACCOUNTING_EVENT_TYPES)[number];

/** Versão do payload de cada tipo (sobe só com mudança incompatível daquele tipo). */
export const ACCOUNTING_EVENT_TYPE_VERSIONS: Readonly<Record<AccountingEventType, number>> = Object.freeze(
  Object.fromEntries(ACCOUNTING_EVENT_TYPES.map((type) => [type, 1])) as Record<AccountingEventType, number>,
);

/** Tipos que desfazem outro evento: exigem `reversalOf` (e só eles podem ter). */
export const ACCOUNTING_REVERSAL_TYPES: readonly AccountingEventType[] = ['finance.settlement.reversed', 'finance.transfer.reversed', 'banking.reconciliation.undone',
  'fiscal.document.cancelled', 'finance.withholding.reversed', 'inventory.movement.reversed'];

/** O que cada estorno desfaz (o banco confere igual: `DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE`). */
export const ACCOUNTING_REVERSAL_TARGETS: Readonly<Partial<Record<AccountingEventType, readonly AccountingEventType[]>>> = Object.freeze({
  'finance.settlement.reversed': ['finance.settlement.created'],
  'finance.transfer.reversed': ['finance.transfer.created'],
  'banking.reconciliation.undone': ['banking.reconciliation.confirmed'],
  'fiscal.document.cancelled': ['fiscal.document.authorized', 'fiscal.document.returned'],
  'finance.withholding.reversed': ['finance.withholding.recorded'],
  // F5-H1: estorno total (`reverses_movement_id`) de entrada, CMV, ajuste, produção ou consumo da OS. Devolução de compra não se
  // estorna (corrige-se por outro documento) e não é alvo.
  'inventory.movement.reversed': ['inventory.receipt.posted', 'inventory.cogs.posted', 'inventory.adjustment.posted', 'inventory.production.posted',
    'inventory.service_order.consumed'],
});

export const ACCOUNTING_SOURCE_DOMAINS = ['finance', 'payments', 'banking', 'fiscal', 'inventory'] as const;
export type AccountingSourceDomain = (typeof ACCOUNTING_SOURCE_DOMAINS)[number];

export const ACCOUNTING_VALUE_ROLES = [
  'principal', 'multa', 'juros', 'desconto', 'acrescimo_renegociacao', 'abatimento_renegociacao', 'tarifa', 'transferencia_saida',
  'transferencia_entrada', 'saldo_inicial', 'recebido_sem_titulo', 'estorno_provedor',
  // F4-H3: valores do documento fiscal (informativos, `basis: null`, fora do razão) e a retenção da H4 (no razão, competência).
  'valor_documento', 'tributo_destacado', 'tributo_retido', 'tributo_informativo', 'retencao',
  // F5-H1: valor do movimento de estoque (com sinal; fora do razão financeiro: `basis: null`, sem conta). Só no domínio `inventory`.
  'valor_estoque',
] as const;
export type AccountingValueRole = (typeof ACCOUNTING_VALUE_ROLES)[number];

/** Papéis só dos eventos fiscais (sempre fora do razão). */
export const ACCOUNTING_FISCAL_VALUE_ROLES: readonly AccountingValueRole[] = ['valor_documento', 'tributo_destacado', 'tributo_retido', 'tributo_informativo'];
/** Papéis que levam o tipo do tributo na linha (`taxKind`). */
export const ACCOUNTING_TAX_VALUE_ROLES: readonly AccountingValueRole[] = ['tributo_destacado', 'tributo_retido', 'tributo_informativo', 'retencao'];
const WITHHOLDING_TYPES: readonly AccountingEventType[] = ['finance.withholding.recorded', 'finance.withholding.reversed'];

/** Tributos do evento: o mesmo catálogo do motor (`TAX_KINDS`, C1; teste de igualdade em accounting-event-fiscal.test.ts). */
export const ACCOUNTING_TAX_KINDS = ['icms', 'icms_st', 'icms_difal', 'fcp', 'ipi', 'pis', 'cofins', 'iss',
  'irrf', 'csll', 'inss', 'pis_retido', 'cofins_retido', 'cbs', 'ibs_uf', 'ibs_mun', 'is'] as const;
export type AccountingTaxKind = (typeof ACCOUNTING_TAX_KINDS)[number];

/** Retenções na fonte do contrato F3↔F4 (ADR-0006 §2.2): subconjunto dos tributos. */
export const ACCOUNTING_WITHHOLDING_KINDS = ['iss', 'irrf', 'pis_retido', 'cofins_retido', 'csll', 'inss'] as const satisfies readonly AccountingTaxKind[];
export type AccountingWithholdingKind = (typeof ACCOUNTING_WITHHOLDING_KINDS)[number];

/** Ambiente do documento fiscal: só `producao` vale para a contabilidade (`isAccountingRelevant`). */
export const ACCOUNTING_FISCAL_ENVIRONMENTS = ['simulacao', 'homologacao', 'producao'] as const;
export type AccountingFiscalEnvironment = (typeof ACCOUNTING_FISCAL_ENVIRONMENTS)[number];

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
  /** F4-H3: tributo da linha — obrigatório nos papéis `tributo_*` e `retencao`, proibido nos demais. */
  taxKind?: AccountingTaxKind;
  /** F5-H1: produto, depósito, lote (só se houver) e o movimento do razão de estoque — obrigatórios no domínio `inventory`, proibidos nos demais. */
  productId?: string;
  locationId?: string;
  lotId?: string;
  movementId?: string;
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
  /** F4-H3: nota emitida (fiscal_documents) — eventos fiscais e retenções da H4. */
  fiscalDocumentId?: string;
  /** F4-H3: chave de acesso (44 posições; 50 na NFS-e Nacional). A NFS-e municipal não tem. */
  accessKey?: string;
  fiscalEnvironment?: AccountingFiscalEnvironment;
  /** Modelo do documento (`nfe`, `nfce`, `nfse`, `nfse_nacional`, `cte`…). */
  fiscalModel?: string;
  /** Finalidade da nota emitida (`normal`, `devolucao`, `complementar`, `ajuste`). */
  fiscalPurpose?: string;
  /** Snapshot do cálculo que produziu os valores (C1). */
  calculationId?: string;
  /** Nota original de uma devolução. */
  returnedDocumentId?: string;
  /** Nota recebida (fiscal_received_documents). */
  receivedDocumentId?: string;
  /** Tributo retido (eventos `finance.withholding.*`). */
  taxKind?: AccountingWithholdingKind;
  /** F5-H1: todos os movimentos do razão de estoque cobertos pelo evento (uma linha por movimento com valor). Só no `inventory`. */
  movementIds?: string[];
  /** F5-H1: evento da operação original de uma devolução parcial (venda, PDV, OS) ou de uma devolução de compra. */
  returnOf?: string;
  /** F5-H1: devolução de compra — desejado − efetivo (ADR-0007 §2.5 (3)), FORA das linhas (não entra no total). */
  costDifferenceCents?: number;
}

/** O evento como é gravado em `accounting_events.payload` (sem `seq`, `recordedAt` e `payloadSha256`, que vêm do banco). */
export interface AccountingEventPayload {
  schemaVersion: typeof ACCOUNTING_EVENT_SCHEMA_VERSION;
  id: string;
  type: AccountingEventType;
  typeVersion: number;
  tenantId: string;
  companyId: string;
  /**
   * Estabelecimento (ADR-0005). F4-H3: preenchido só nos eventos do domínio `fiscal` (a nota sai por um CNPJ); os da F3
   * continuam `null` (o financeiro é da empresa).
   */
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
/** Chave de acesso: 44 posições (CNPJ alfanumérico, NT Conjunta 2025.001) ou 50 dígitos (NFS-e Nacional). */
const ACCESS_KEY = /^(?:[0-9A-Z]{44}|[0-9]{50})$/u;
/** Chaves de `refs` que só aceitam ids (uuid). */
const REF_UUIDS = ['documentId', 'settlementId', 'transferId', 'renegotiationId', 'chargeId', 'batchId', 'batchItemId', 'reconciliationId', 'unappliedPaymentId',
  'fiscalDocumentId', 'calculationId', 'returnedDocumentId', 'receivedDocumentId', 'returnOf'] as const;
const REF_UUID_LISTS = ['installmentIds', 'settlementIds', 'bankTransactionIds'] as const;
const REF_CODES = ['origin', 'method', 'reason', 'fiscalModel', 'fiscalPurpose'] as const;
const REF_KEYS = new Set<string>([...REF_UUIDS, ...REF_UUID_LISTS, ...REF_CODES, 'partyId', 'ruleId', 'previousDueDate', 'newDueDate', 'accessKey',
  'fiscalEnvironment', 'taxKind', 'movementIds', 'costDifferenceCents']);
const INVENTORY_LINE_KEYS = ['productId', 'locationId', 'lotId', 'movementId'] as const;
const LINE_KEYS = ['role', 'amountCents', 'basis', 'categoryId', 'costCenterId', 'bankAccountId', 'ledgerEntryId', 'taxKind', ...INVENTORY_LINE_KEYS];
/** F5-H1: teto de linhas (e de movimentos) de UM evento do estoque; operação maior vira mais de um evento (`inventory.events.ts`). */
export const INVENTORY_EVENT_MAX_MOVEMENTS = 2000;
/** F5-H1: só as chaves do estoque (fora do domínio `inventory` são proibidas). */
const INVENTORY_REF_KEYS = ['movementIds', 'returnOf', 'costDifferenceCents'] as const;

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
  const fiscal = domain === 'fiscal';
  if (fiscal !== type.startsWith('fiscal.')) throw invalid('Evento fiscal só no domínio fiscal (e o domínio fiscal só com evento fiscal).');
  if (fiscal) uuidOrNull(payload.establishmentId, 'Estabelecimento');
  if (fiscal ? payload.establishmentId === null : payload.establishmentId !== null) {
    throw invalid(fiscal ? 'Evento fiscal sem o estabelecimento que emitiu ou recebeu a nota.' : 'Estabelecimento só nos eventos fiscais (o financeiro é da empresa).');
  }
  const inventory = domain === 'inventory';
  if (inventory !== (INVENTORY_ACCOUNTING_EVENT_TYPES as readonly string[]).includes(type)) {
    throw invalid('Evento do estoque só no domínio inventory (e o domínio inventory só com evento do estoque).');
  }
  if (typeof payload.occurredOn !== 'string' || !DATE.test(payload.occurredOn)) throw invalid('Data do fato: AAAA-MM-DD.');
  if (payload.competence !== null && (typeof payload.competence !== 'string' || !COMPETENCE.test(payload.competence))) throw invalid('Competência: AAAA-MM.');
  if (!isBusinessTimeZone(payload.timezone)) throw invalid('Fuso do evento desconhecido (nome IANA, ex.: America/Sao_Paulo).');
  if (payload.direction !== null) oneOf(payload.direction, ['receber', 'pagar'] as const, 'Direção');
  if (payload.currency !== 'BRL') throw invalid('Moeda: só BRL.');
  if (!Array.isArray(payload.lines) || payload.lines.length > 2000) throw invalid('Linhas do evento: lista de até 2000.');
  const withholding = WITHHOLDING_TYPES.includes(type);
  let total = 0;
  for (const line of payload.lines) {
    const role = oneOf(line?.role, ACCOUNTING_VALUE_ROLES, 'Papel do valor');
    if (!Number.isSafeInteger(line.amountCents) || line.amountCents === 0) throw invalid('Valor da linha: centavos inteiros diferentes de zero.');
    if (line.basis !== null) oneOf(line.basis, ['competencia', 'caixa'] as const, 'Base');
    uuidOrNull(line.categoryId, 'Categoria');
    uuidOrNull(line.costCenterId, 'Centro de custo');
    uuidOrNull(line.bankAccountId, 'Conta');
    uuidOrNull(line.ledgerEntryId, 'Linha do razão');
    if ((line.basis === null) !== (line.ledgerEntryId === null)) throw invalid('Linha com base precisa da linha do razão (e vice-versa).');
    if (Object.keys(line).some((key) => !LINE_KEYS.includes(key))) throw invalid('Linha com campo fora do contrato.');
    validateFiscalLine(line, role, fiscal, withholding, payload.refs);
    validateInventoryLine(line, role, inventory);
    total += line.amountCents;
  }
  if (!Number.isSafeInteger(total) || payload.totalCents !== total) throw invalid('Total do evento diferente da soma das linhas.');
  validateRefs(payload.refs);
  validateInventoryRefs(payload, type, inventory);
  if (fiscal && (payload.refs.fiscalEnvironment === undefined || (payload.refs.fiscalDocumentId === undefined) === (payload.refs.receivedDocumentId === undefined))) {
    throw invalid('Evento fiscal precisa do ambiente (simulação, homologação ou produção) e de UMA nota (emitida ou recebida).');
  }
  if (withholding && (payload.refs.fiscalEnvironment === undefined || payload.refs.fiscalDocumentId === undefined || payload.refs.taxKind === undefined)) {
    throw invalid('Retenção precisa da nota, do ambiente e do tributo retido.');
  }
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

/**
 * F4-H3: papéis fiscais só em evento fiscal e sempre fora do razão; `retencao` só na retenção da H4, sempre no razão por
 * competência e sem conta bancária (baixa sem caixa, ADR-0006 §2.2); tributo na linha só nos papéis de tributo.
 */
function validateFiscalLine(line: AccountingEventLine, role: AccountingValueRole, fiscal: boolean, withholding: boolean, refs: AccountingEventRefs): void {
  const fiscalRole = ACCOUNTING_FISCAL_VALUE_ROLES.includes(role);
  if (fiscal !== fiscalRole) throw invalid(fiscal ? 'Evento fiscal só com os papéis do documento fiscal.' : 'Papel do documento fiscal só no evento fiscal.');
  if (fiscalRole && line.basis !== null) throw invalid('Valor do documento fiscal fica fora do razão (base nula).');
  if (withholding !== (role === 'retencao')) throw invalid(withholding ? 'Retenção só com o papel retencao.' : 'Papel retencao só no evento de retenção.');
  if (role === 'retencao' && (line.basis !== 'competencia' || line.bankAccountId !== null)) {
    throw invalid('Retenção entra no razão só por competência, sem conta bancária (baixa sem caixa).');
  }
  if (ACCOUNTING_TAX_VALUE_ROLES.includes(role)) {
    oneOf(line.taxKind, ACCOUNTING_TAX_KINDS, 'Linha de tributo sem o tipo do tributo');
    if (role === 'retencao' && line.taxKind !== refs?.taxKind) throw invalid('Tributo da linha de retenção diferente do tributo do evento.');
  } else if (line.taxKind !== undefined) {
    throw invalid('Tipo do tributo só nas linhas de tributo.');
  }
}

/**
 * F5-H1: a linha do estoque é o valor de UM movimento do razão de estoque — papel `valor_estoque`, fora do razão financeiro e sem
 * conta (nada de categoria, centro, conta bancária ou linha do razão: a classificação é da F8), com produto, depósito e movimento
 * (uuid) e o lote só quando há. Fora do domínio `inventory`, nem o papel nem esses campos.
 */
function validateInventoryLine(line: AccountingEventLine, role: AccountingValueRole, inventory: boolean): void {
  if (inventory !== (role === 'valor_estoque')) throw invalid(inventory ? 'Evento do estoque só com o papel valor_estoque.' : 'Papel valor_estoque só no evento do estoque.');
  if (!inventory) {
    if (INVENTORY_LINE_KEYS.some((key) => line[key] !== undefined)) throw invalid('Produto, depósito, lote e movimento só nas linhas do estoque.');
    return;
  }
  if (line.basis !== null || line.categoryId !== null || line.costCenterId !== null || line.bankAccountId !== null || line.ledgerEntryId !== null) {
    throw invalid('Linha do estoque fica fora do razão financeiro e sem conta (base, categoria, centro, conta e linha do razão nulos).');
  }
  for (const key of ['productId', 'locationId', 'movementId'] as const) {
    if (typeof line[key] !== 'string' || !UUID.test(line[key])) throw invalid(`Linha do estoque: ${key} (uuid minúsculo) obrigatório.`);
  }
  if (line.lotId !== undefined && (typeof line.lotId !== 'string' || !UUID.test(line.lotId))) throw invalid('Linha do estoque: lotId (uuid minúsculo) ou ausente.');
}

/**
 * F5-H1: ligações do estoque — a lista de movimentos (obrigatória e sem repetição; toda linha aponta um movimento dela, uma linha
 * por movimento), a devolução de compra com `costDifferenceCents` fora das linhas (só nela, sempre nela) e o evento original da
 * devolução (`returnOf`, nunca em estorno). Nada disso fora do domínio `inventory`.
 */
function validateInventoryRefs(payload: AccountingEventPayload, type: AccountingEventType, inventory: boolean): void {
  const refs = payload.refs;
  if (!inventory) {
    if (INVENTORY_REF_KEYS.some((key) => refs[key] !== undefined)) throw invalid('Movimentos, devolução e diferença de custo só no evento do estoque.');
    return;
  }
  const ids = refs.movementIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > INVENTORY_EVENT_MAX_MOVEMENTS) {
    throw invalid(`Evento do estoque: lista de movimentos (movementIds) de 1 a ${INVENTORY_EVENT_MAX_MOVEMENTS}.`);
  }
  for (const id of ids) uuidOrNull(id, 'movementIds');
  if (new Set(ids).size !== ids.length) throw invalid('Evento do estoque: movimento repetido na lista.');
  const lineIds = payload.lines.map((line) => line.movementId);
  if (new Set(lineIds).size !== lineIds.length || lineIds.some((id) => id === undefined || !ids.includes(id))) {
    throw invalid('Evento do estoque: uma linha por movimento, e só movimento da lista.');
  }
  const purchaseReturn = type === 'inventory.purchase_return.posted';
  if (purchaseReturn !== (refs.costDifferenceCents !== undefined)) {
    throw invalid(purchaseReturn ? 'Devolução de compra sem a diferença de custo (costDifferenceCents).' : 'Diferença de custo só na devolução de compra.');
  }
  if (refs.costDifferenceCents !== undefined && !Number.isSafeInteger(refs.costDifferenceCents)) throw invalid('Diferença de custo: centavos inteiros.');
  if (refs.returnOf !== undefined && ACCOUNTING_REVERSAL_TYPES.includes(type)) throw invalid('Estorno aponta o original em reversalOf, não em returnOf.');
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
  if (refs.accessKey !== undefined && (typeof refs.accessKey !== 'string' || !ACCESS_KEY.test(refs.accessKey))) throw invalid('accessKey: chave de acesso (44 ou 50 posições).');
  if (refs.fiscalEnvironment !== undefined) oneOf(refs.fiscalEnvironment, ACCOUNTING_FISCAL_ENVIRONMENTS, 'Ambiente fiscal');
  if (refs.taxKind !== undefined) oneOf(refs.taxKind, ACCOUNTING_WITHHOLDING_KINDS, 'Tributo da retenção');
}

/**
 * F4-H3 (decisão 11 do plano): o evento fiscal é gravado em TODOS os ambientes (o elo é provado com simulador), mas só o
 * de `producao` vale para a contabilidade (F8). Vale também para a retenção da nota (H4). Eventos da F3 sem ambiente
 * fiscal: relevantes.
 */
export function isAccountingRelevant(event: Pick<AccountingEventPayload, 'source' | 'refs'>): boolean {
  if (event.source.domain === 'fiscal' || event.refs.fiscalEnvironment !== undefined) return event.refs.fiscalEnvironment === 'producao';
  return true;
}
