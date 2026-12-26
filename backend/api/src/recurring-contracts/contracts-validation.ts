import { MAX_MONEY_CENTS } from '../../../shared/src/money.js';
import { isPriceTaxMode } from '../../../shared/src/price-tax.js';
import { BILLING_FREQUENCIES, MAX_BILLING_DATES, isValidCompetence, isValidIsoDate } from '../../../shared/src/recurrence.js';

import {
  ADJUSTMENT_INDEXES,
  ADJUSTMENT_MODES,
  CONTRACT_ADJUSTMENT_STATUSES,
  CONTRACT_BILLING_STATUSES,
  CONTRACT_DISCOUNT_TYPES,
  CONTRACT_PAYMENT_METHODS,
  CONTRACT_STATUSES,
  CONTRACT_TRANSITIONS,
  ContractError,
  MAX_CONTRACT_ITEMS,
  MAX_CONTRACT_NUMBER,
  MAX_GENERATE_DAYS_BEFORE,
  MAX_TERMS_BYTES,
} from './contracts.types.js';

import type {
  ContractAdjustmentRecord,
  ContractBilling,
  ContractErrorCode,
  ContractItemInput,
  ContractStatus,
  RecurringContract,
} from './contracts.types.js';

/*
 * F2-D1: regras de forma do contrato recorrente — as mesmas dos CHECKs da migração 000800, para o
 * repositório em memória recusar igual ao banco e o Drizzle recusar antes de chegar nele (o banco
 * continua sendo a última linha de defesa).
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const QUANTITY_PATTERN = /^(\d{1,10})(?:\.(\d{1,4}))?$/u;
const ACCUMULATED_PATTERN = /^(-?)(\d{1,3})(?:\.(\d{1,6}))?$/u;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function check(condition: boolean, code: ContractErrorCode): void {
  if (!condition) throw new ContractError(code);
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

function isCents(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_MONEY_CENTS;
}

function optionalText(value: unknown, max: number, min = 1): boolean {
  return value === undefined || (typeof value === 'string' && value.length >= min && value.length <= max);
}

export function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO_TIMESTAMP_PATTERN.test(value) && !Number.isNaN(Date.parse(value));
}

/** "2.5000" → "2.5"; "3.0" → "3". Só para texto já validado. */
export function normalizeQuantity(value: string): string {
  const match = QUANTITY_PATTERN.exec(value)!;
  const integer = BigInt(match[1]!).toString();
  const fraction = (match[2] ?? '').replace(/0+$/u, '');
  return fraction ? `${integer}.${fraction}` : integer;
}

/** "4.8321" → "4.832100" (formato do numeric(9,6)). Só para texto já validado. */
export function normalizeAccumulated(value: string): string {
  const match = ACCUMULATED_PATTERN.exec(value)!;
  const integer = BigInt(match[2]!).toString();
  const fraction = (match[3] ?? '').padEnd(6, '0');
  const zero = /^0+$/u.test(integer + fraction);
  return `${match[1] === '-' && !zero ? '-' : ''}${integer}.${fraction}`;
}

function isQuantity(value: unknown): value is string {
  const match = typeof value === 'string' ? QUANTITY_PATTERN.exec(value) : null;
  return match !== null && /[1-9]/u.test(`${match[1]}${match[2] ?? ''}`);
}

function isAccumulated(value: unknown): value is string {
  const match = typeof value === 'string' ? ACCUMULATED_PATTERN.exec(value) : null;
  if (!match) return false;
  // Acima de −100 % (o fator 1 + p precisa ser positivo).
  return !(match[1] === '-' && (Number(match[2]) > 100 || (Number(match[2]) === 100)));
}

export function validateItems(items: readonly ContractItemInput[]): void {
  check(Array.isArray(items), 'CONTRACT_ITEM_INVALID');
  check(items.length <= MAX_CONTRACT_ITEMS, 'CONTRACT_TOO_MANY_ITEMS');
  for (const item of items) {
    check(item !== null && typeof item === 'object', 'CONTRACT_ITEM_INVALID');
    check(item.id === undefined || isUuid(item.id), 'CONTRACT_ITEM_INVALID');
    check(isUuid(item.itemId), 'CONTRACT_ITEM_INVALID');
    check(item.variantId === undefined || isUuid(item.variantId), 'CONTRACT_ITEM_INVALID');
    check(typeof item.description === 'string' && item.description.trim().length >= 1 && item.description.length <= 500, 'CONTRACT_ITEM_INVALID');
    check(isQuantity(item.quantity), 'CONTRACT_ITEM_INVALID');
    check(isCents(item.unitPriceCents), 'CONTRACT_ITEM_INVALID');
    check(item.discountCents === undefined || isCents(item.discountCents), 'CONTRACT_ITEM_INVALID');
  }
}

/** Cabeçalho completo do contrato (sem os itens). */
export function validateContract(contract: Omit<RecurringContract, 'items' | 'createdAt' | 'updatedAt' | 'version' | 'createdBy' | 'updatedBy'>): void {
  check(isUuid(contract.id), 'CONTRACT_INVALID');
  check(Number.isInteger(contract.number) && contract.number >= 1 && contract.number <= MAX_CONTRACT_NUMBER, 'CONTRACT_INVALID');
  check(isUuid(contract.partyId), 'CONTRACT_INVALID');
  check(contract.salespersonId === undefined || isUuid(contract.salespersonId), 'CONTRACT_INVALID');
  check(oneOf(CONTRACT_STATUSES, contract.status), 'CONTRACT_INVALID');
  check(contract.priceTaxMode === undefined || isPriceTaxMode(contract.priceTaxMode), 'CONTRACT_INVALID');

  const discount = contract.discount;
  check(discount !== null && typeof discount === 'object' && oneOf(CONTRACT_DISCOUNT_TYPES, discount.type), 'CONTRACT_INVALID');
  check(discount.type === 'valor'
    ? isCents(discount.value)
    : Number.isInteger(discount.value) && discount.value >= 0 && discount.value <= 10_000, 'CONTRACT_INVALID');

  const billing = contract.billing;
  check(billing !== null && typeof billing === 'object', 'CONTRACT_INVALID');
  check(oneOf(BILLING_FREQUENCIES, billing.frequency), 'CONTRACT_INVALID');
  check(billing.dayOfMonth === undefined || (Number.isInteger(billing.dayOfMonth) && billing.dayOfMonth >= 1 && billing.dayOfMonth <= 31), 'CONTRACT_INVALID');
  check(contract.status === 'rascunho' || billing.dayOfMonth !== undefined, 'CONTRACT_INVALID');
  check(isValidIsoDate(billing.startDate), 'CONTRACT_INVALID');
  check(oneOf(CONTRACT_PAYMENT_METHODS, billing.paymentMethod), 'CONTRACT_INVALID');
  check(Number.isInteger(billing.generateDaysBefore) && billing.generateDaysBefore >= 0 && billing.generateDaysBefore <= MAX_GENERATE_DAYS_BEFORE, 'CONTRACT_INVALID');
  check(billing.installmentsPerBilling === 1, 'CONTRACT_INVALID');
  const end = billing.end;
  check(end !== null && typeof end === 'object', 'CONTRACT_INVALID');
  if (end.mode === 'ate_data') {
    check(isValidIsoDate(end.date) && end.date >= billing.startDate, 'CONTRACT_INVALID');
  } else if (end.mode === 'n_vezes') {
    check(Number.isInteger(end.count) && end.count >= 1 && end.count <= MAX_BILLING_DATES, 'CONTRACT_INVALID');
  } else {
    check(end.mode === 'sem_fim', 'CONTRACT_INVALID');
  }

  const adjustment = contract.adjustment;
  if (adjustment !== null) {
    check(typeof adjustment === 'object' && oneOf(ADJUSTMENT_MODES, adjustment.mode), 'CONTRACT_INVALID');
    check(Number.isInteger(adjustment.month) && adjustment.month >= 1 && adjustment.month <= 12, 'CONTRACT_INVALID');
    if (adjustment.mode === 'indice') {
      check(oneOf(ADJUSTMENT_INDEXES, adjustment.index), 'CONTRACT_INVALID');
    } else {
      check(Number.isInteger(adjustment.percentBp) && adjustment.percentBp >= 0 && adjustment.percentBp <= 10_000, 'CONTRACT_INVALID');
    }
  }

  for (const id of [contract.financeCategoryId, contract.costCenterId, contract.bankAccountId]) {
    check(optionalText(id, 200), 'CONTRACT_INVALID');
    // F3-C5: são ids dos cadastros do razão (uuid, FK composta no banco); outro texto não existe lá.
    check(id === undefined || isUuid(id), 'CONTRACT_FINANCE_REF_NOT_FOUND');
  }
  check(optionalText(contract.notes, 10_000, 0), 'CONTRACT_INVALID');
  check(optionalText(contract.legacySource, 200), 'CONTRACT_INVALID');
  check(typeof contract.ownerId === 'string' && contract.ownerId.length >= 1 && contract.ownerId.length <= 200, 'CONTRACT_INVALID');
  check(Number.isInteger(contract.billingsGenerated) && contract.billingsGenerated >= 0, 'CONTRACT_INVALID');
  check(end.mode !== 'n_vezes' || contract.billingsGenerated <= end.count, 'CONTRACT_INVALID');
  check(contract.nextBillingDate === undefined || isValidIsoDate(contract.nextBillingDate), 'CONTRACT_INVALID');
  check(contract.endedOn === undefined || isValidIsoDate(contract.endedOn), 'CONTRACT_INVALID');
  check(contract.activatedAt === undefined || isIsoTimestamp(contract.activatedAt), 'CONTRACT_INVALID');
  check(contract.suspendedAt === undefined || isIsoTimestamp(contract.suspendedAt), 'CONTRACT_INVALID');
  if (contract.terms !== undefined) check(jsonBytes(contract.terms) <= MAX_TERMS_BYTES, 'CONTRACT_INVALID');
}

/** Tamanho em bytes do JSON (o que vai para o jsonb); não serializável conta como infinito. */
function jsonBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? Number.POSITIVE_INFINITY : Buffer.byteLength(json, 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function validateBilling(billing: Omit<ContractBilling, 'createdAt' | 'updatedAt'>): void {
  check(isUuid(billing.id) && isUuid(billing.contractId), 'CONTRACT_BILLING_INVALID');
  check(isValidCompetence(billing.competence), 'CONTRACT_BILLING_INVALID');
  check(isValidIsoDate(billing.dueDate), 'CONTRACT_BILLING_INVALID');
  check(isCents(billing.amountCents), 'CONTRACT_BILLING_INVALID');
  check(billing.salesDocumentId === undefined || isUuid(billing.salesDocumentId), 'CONTRACT_BILLING_INVALID');
  check(oneOf(CONTRACT_BILLING_STATUSES, billing.status), 'CONTRACT_BILLING_INVALID');
}

export function validateAdjustment(adjustment: Omit<ContractAdjustmentRecord, 'createdAt' | 'updatedAt' | 'version'>): void {
  check(isUuid(adjustment.id) && isUuid(adjustment.contractId), 'CONTRACT_ADJUSTMENT_INVALID');
  check(isValidCompetence(adjustment.competence), 'CONTRACT_ADJUSTMENT_INVALID');
  check(oneOf(ADJUSTMENT_MODES, adjustment.mode), 'CONTRACT_ADJUSTMENT_INVALID');
  check(adjustment.mode === 'indice' ? oneOf(ADJUSTMENT_INDEXES, adjustment.index) : adjustment.index === undefined, 'CONTRACT_ADJUSTMENT_INVALID');
  check(oneOf(CONTRACT_ADJUSTMENT_STATUSES, adjustment.status), 'CONTRACT_ADJUSTMENT_INVALID');
  check(adjustment.accumulatedPercent === undefined || isAccumulated(adjustment.accumulatedPercent), 'CONTRACT_ADJUSTMENT_INVALID');
  check(isCents(adjustment.beforeCents), 'CONTRACT_ADJUSTMENT_INVALID');
  check(adjustment.afterCents === undefined || isCents(adjustment.afterCents), 'CONTRACT_ADJUSTMENT_INVALID');
  check(!['proposto', 'aplicado'].includes(adjustment.status)
    || (adjustment.accumulatedPercent !== undefined && adjustment.afterCents !== undefined), 'CONTRACT_ADJUSTMENT_INVALID');
  check(adjustment.notifiedAt === undefined || isIsoTimestamp(adjustment.notifiedAt), 'CONTRACT_ADJUSTMENT_INVALID');
  check(adjustment.decidedAt === undefined || isIsoTimestamp(adjustment.decidedAt), 'CONTRACT_ADJUSTMENT_INVALID');
  check(optionalText(adjustment.decidedBy, 200), 'CONTRACT_ADJUSTMENT_INVALID');
  check(optionalText(adjustment.note, 1000, 0), 'CONTRACT_ADJUSTMENT_INVALID');
}

/** F2-D3: a transição `from → to` está na tabela (mesmo estado não é transição). */
export function contractTransitionAllowed(from: ContractStatus, to: ContractStatus): boolean {
  return CONTRACT_TRANSITIONS.some(([source, target]) => source === from && target === to);
}

/** F2-D3: recusa com `CONTRACT_TRANSITION_INVALID` o que o gatilho do banco também recusa. */
export function assertContractTransition(from: ContractStatus, to: ContractStatus): void {
  if (from !== to && !contractTransitionAllowed(from, to)) throw new ContractError('CONTRACT_TRANSITION_INVALID');
}

/**
 * Aplica um patch: `undefined` mantém, `null` limpa o opcional. Nas chaves de `nullValued` (ex.:
 * `adjustment`), `null` é um valor de verdade ("sem reajuste") e fica gravado.
 */
export function applyPatch<T extends object>(current: T, patch: object, nullValued: readonly string[] = []): T {
  const next: Record<string, unknown> = { ...(current as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null && !nullValued.includes(key)) delete next[key];
    else next[key] = value;
  }
  return next as T;
}
