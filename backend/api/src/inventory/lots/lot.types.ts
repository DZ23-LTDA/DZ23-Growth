/**
 * F5-B3 (ADR-0007 §2.7): lotes e validade.
 *
 * - O lote nasce SÓ pelo razão (`StockMovementRequest.newLot` → `inventory/ledger/lot-upsert.ts`, da B2, em T2). A B3 não
 *   cria lote por fora: lista, corrige fabricação/fornecedor e gera os alertas de vencimento.
 * - A validade não muda depois do 1º movimento do lote (`409 INVENTORY_LOT_EXPIRY_LOCKED`): o FEFO, os alertas e o que
 *   já saiu dependem dela. Lote nasce junto com a entrada (mesma transação), então na prática a validade nunca muda.
 * - Saldo por depósito × lote vem de `inventory_location_balances` (projeção do razão); "com saldo" = em mãos > 0.
 * - Vencido = validade ANTES de hoje (vence hoje ainda sai), a mesma regra do FEFO (`isExpired`, B2). "Hoje" é a data de
 *   negócio injetada (sem `new Date()` solto).
 *
 * Alertas de vencimento (rotina `alertas-validade`, `expiry-alerts.job.ts`): faixas = a antecedência da empresa
 * (`inventory_settings.expiry_alert_days`, padrão 30), 7 dias (se menor que a antecedência) e 0 (vence hoje ou venceu).
 * Um alerta por lote e faixa, id idempotente `deterministicUuid('dz23:inventory-expiry-alert:v1', [inquilino, empresa,
 * lote, faixa])` e `UNIQUE (lote, faixa)` no banco (migração 20261213000520). O sino lê `GET /api/inventory/v2/lots/expiry-alerts`
 * (padrão F4: tabela de alertas do domínio + rota de leitura do sino; sem canal novo).
 */
import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';

import type { InventoryActorContext, InventoryScope } from '../locations/location.types.js';
import type { PartyReach } from '../../parties/party-reach.js';

export type { InventoryActorContext, InventoryScope } from '../locations/location.types.js';

export interface InventoryLot {
  id: string;
  productId: string;
  code: string;
  /** AAAA-MM-DD ou nulo. */
  manufacturedOn: string | null;
  /** AAAA-MM-DD ou nulo (sem validade). */
  expiresOn: string | null;
  supplierPartyId: string | null;
}

/** Uma linha por lote × depósito com saldo (em mãos > 0). Quantidades em milésimos. */
export interface InventoryLotBalance extends InventoryLot {
  productName: string;
  locationId: string;
  locationCode: string;
  businessUnitId: string | null;
  onHandMilli: number;
  reservedMilli: number;
  blockedMilli: number;
  /** em mãos − reservado − bloqueado (nunca negativo). */
  availableMilli: number;
  /** Validade antes de hoje (data de negócio). */
  expired: boolean;
}

export interface LotListQuery {
  productId?: string;
  /** Só lotes com validade ATÉ esta data (AAAA-MM-DD, inclusive). Lote sem validade fica de fora. */
  expiringBefore?: string;
  locationId?: string;
}

/** Correção do lote: fabricação e fornecedor (nulo limpa). A validade só antes do 1º movimento (na prática, nunca). */
export interface LotPatch {
  manufacturedOn?: string | null;
  supplierPartyId?: string | null;
  expiresOn?: string | null;
}

/** Linha da tabela de alertas (só-inserção). */
export interface LotExpiryAlertRow {
  id: string;
  lotId: string;
  productId: string;
  thresholdDays: number;
  expiresOn: string;
  /** Σ em mãos do lote (todos os depósitos) no momento do alerta. */
  onHandMilli: number;
  businessDate: string;
  createdAt: string;
}

/** O alerta como o sino mostra (só os acionáveis: lote ainda com saldo nos depósitos que a pessoa enxerga). */
export interface LotExpiryAlertView {
  id: string;
  lotId: string;
  lotCode: string;
  productId: string;
  productName: string;
  thresholdDays: number;
  expiresOn: string;
  /** Dias até a validade a partir de hoje (negativo = venceu há N dias). */
  daysLeft: number;
  onHandMilli: number;
  createdAt: string;
  title: string;
}

/** Lote candidato a alerta (com saldo, validade até hoje + antecedência). */
export interface ExpiringLotRow {
  lotId: string;
  productId: string;
  code: string;
  expiresOn: string;
  onHandMilli: number;
}

export const DEFAULT_EXPIRY_ALERT_DAYS = 30;
export const EXPIRY_ALERT_ID_INFO = 'dz23:inventory-expiry-alert:v1';
export const EXPIRY_ALERTS_BELL_LIMIT = { default: 50, max: 200 } as const;

/* ------------------------------------------------------------------------------------------------
 * Datas e faixas (funções puras)
 * ---------------------------------------------------------------------------------------------- */

const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

/** Dias corridos de `from` até `to` (AAAA-MM-DD), sem fuso: datas civis. Negativo se `to` é antes. */
export function daysBetween(from: string, to: string): number {
  if (!isIsoDate(from) || !isIsoDate(to)) throw new InventoryLotError('INVENTORY_LOT_REQUEST_INVALID', 'Data fora do formato AAAA-MM-DD.');
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** `date` + `days` dias (AAAA-MM-DD). */
export function addDays(date: string, days: number): string {
  if (!isIsoDate(date) || !Number.isSafeInteger(days)) throw new InventoryLotError('INVENTORY_LOT_REQUEST_INVALID', 'Data fora do formato AAAA-MM-DD.');
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Faixas de alerta, da maior para a menor: [antecedência, 7 (se menor), 0]. Antecedência entre 1 e 365 (CHECK do banco). */
export function expiryThresholds(alertDays: number): number[] {
  if (!Number.isSafeInteger(alertDays) || alertDays < 1 || alertDays > 365) {
    throw new InventoryLotError('INVENTORY_LOT_REQUEST_INVALID', 'Antecedência do alerta de validade fora das regras: use de 1 a 365 dias.');
  }
  return [...new Set([alertDays, ...(alertDays > 7 ? [7] : []), 0])].sort((left, right) => right - left);
}

/** A faixa do lote hoje: a MENOR faixa que cobre os dias que faltam; `null` se ainda está longe. */
export function thresholdFor(daysLeft: number, thresholds: readonly number[]): number | null {
  const covering = thresholds.filter((threshold) => daysLeft <= threshold);
  return covering.length === 0 ? null : Math.min(...covering);
}

export function expiryAlertId(scope: InventoryScope, lotId: string, thresholdDays: number): string {
  return deterministicUuid(EXPIRY_ALERT_ID_INFO, [scope.tenantId, scope.companyId, lotId.toLowerCase(), String(thresholdDays)]);
}

/** Texto do aviso do sino. */
export function expiryAlertTitle(lotCode: string, productName: string, daysLeft: number): string {
  const what = `Lote ${lotCode} de ${productName}`;
  if (daysLeft < 0) return `${what} venceu há ${-daysLeft} ${-daysLeft === 1 ? 'dia' : 'dias'}`;
  if (daysLeft === 0) return `${what} vence hoje`;
  return `${what} vence em ${daysLeft} ${daysLeft === 1 ? 'dia' : 'dias'}`;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type InventoryLotErrorCode =
  | 'INVENTORY_LOT_NOT_FOUND'
  | 'INVENTORY_LOT_EXPIRY_LOCKED'
  | 'INVENTORY_LOT_DATES_INVALID'
  | 'INVENTORY_LOT_EXPIRY_REQUIRED'
  | 'INVENTORY_LOT_SUPPLIER_NOT_FOUND'
  | 'INVENTORY_LOT_REQUEST_INVALID'
  | 'INVENTORY_LOT_CONCURRENT_UPDATE';

const ERRORS: Record<InventoryLotErrorCode, { status: number; message: string }> = {
  INVENTORY_LOT_NOT_FOUND: { status: 404, message: 'Lote não encontrado nesta empresa. Confira o lote na aba Lotes e validade do estoque.' },
  INVENTORY_LOT_EXPIRY_LOCKED: {
    status: 409,
    message: 'A validade deste lote não muda depois do primeiro movimento: o estoque e os alertas já dependem dela. Se a etiqueta está errada, lance a saída deste lote por ajuste e a entrada num lote novo com a validade certa.',
  },
  INVENTORY_LOT_DATES_INVALID: { status: 422, message: 'A fabricação do lote não pode ser depois da validade. Confira as datas.' },
  INVENTORY_LOT_EXPIRY_REQUIRED: { status: 422, message: 'Este produto controla validade: o lote precisa de validade.' },
  INVENTORY_LOT_SUPPLIER_NOT_FOUND: { status: 422, message: 'Fornecedor não encontrado nesta empresa. Escolha uma pessoa cadastrada em Cadastros.' },
  INVENTORY_LOT_REQUEST_INVALID: { status: 422, message: 'Pedido do lote fora do formato. Confira as datas (AAAA-MM-DD) e o fornecedor.' },
  INVENTORY_LOT_CONCURRENT_UPDATE: { status: 409, message: 'O lote mudou ao mesmo tempo por outra operação. Atualize a tela e tente de novo.' },
};

export class InventoryLotError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: InventoryLotErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'InventoryLotError';
    this.statusCode = ERRORS[code].status;
  }
}

export const INVENTORY_LOT_ERROR_CODES = Object.keys(ERRORS) as InventoryLotErrorCode[];

export function inventoryLotErrorStatus(code: InventoryLotErrorCode): number {
  return ERRORS[code].status;
}

/** Ator do sistema da rotina (trilha). */
export const EXPIRY_ALERTS_SYSTEM_ACTOR = 'sistema:alertas-validade';

/**
 * Quem corrige o lote. FIX-F5-O3 (M4): `visibleLocationIds` = depósitos que a pessoa enxerga (`null` = todos, o dono). O lote
 * com saldo só em depósitos fora dessa lista some (404 igual ao inexistente).
 */
/** `reachesParty`: alcance sobre o fornecedor escolhido agora (`partyReach`); sem ele, chamada interna. */
export type LotActorContext = InventoryActorContext & { visibleLocationIds?: readonly string[] | null; reachesParty?: PartyReach | undefined };
