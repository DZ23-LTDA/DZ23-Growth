/**
 * F4-D4: referência do provedor, id do documento e hashes de idempotência (Plano §18.10, ONB-021).
 *
 * - Referência = `deterministicUuid('dz23:fiscal-ref:v1', [empresa, origem, id da origem, modelo, finalidade, tentativa])`
 *   sem hífens: 32 caracteres `[a-f0-9]`, cabe no CHECK `^[A-Za-z0-9]{1,64}$` de `fiscal_documents.reference`. Uma por
 *   TENTATIVA: a tentativa nova depois de rejeição tem referência nova (a do `open_notas_br` fica "queimada", PEND-51) e
 *   leva a anterior em `substitui_referencia`; situação incerta reconsulta com a MESMA referência.
 * - Id do documento = `deterministicUuid('dz23:fiscal-doc:v1', [empresa, referência])`: duas emissões concorrentes da
 *   mesma tentativa colidem na chave primária além do índice "uma viva por origem".
 * - Chave de idempotência (16–128) vira SHA-256 (nunca gravada em claro); o pedido vira SHA-256 do JSON canônico.
 */

import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { canonicalJson } from '../tax-engine/calculation.repository.js';

import type { FiscalDocumentType, FiscalOriginKind, FiscalPurpose } from './fiscal-document.types.js';

export const FISCAL_REFERENCE_INFO = 'dz23:fiscal-ref:v1';
export const FISCAL_DOCUMENT_ID_INFO = 'dz23:fiscal-doc:v1';

export interface FiscalReferenceParts {
  companyId: string;
  originKind: FiscalOriginKind;
  originId: string;
  type: FiscalDocumentType;
  purpose: FiscalPurpose;
  attempt: number;
}

export function fiscalReference(parts: FiscalReferenceParts): string {
  return deterministicUuid(FISCAL_REFERENCE_INFO, [
    parts.companyId, parts.originKind, parts.originId, parts.type, parts.purpose, String(parts.attempt),
  ]).replace(/-/gu, '');
}

export function fiscalDocumentId(companyId: string, reference: string): string {
  return deterministicUuid(FISCAL_DOCUMENT_ID_INFO, [companyId, reference]);
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function idempotencyKeyHash(key: string): string {
  return sha256Hex(key);
}

/** Hash do pedido (operação + o que define a nota). Mesma chave com outro hash → 409 FISCAL_IDEMPOTENCY_CONFLICT. */
export function fiscalRequestHash(operation: 'issue' | 'retry', body: Record<string, unknown>): string {
  return sha256Hex(canonicalJson({ operation, ...body }));
}

/** Finalidade pela origem: devolução e complementar têm a sua; o resto é normal. */
export function purposeForOrigin(kind: FiscalOriginKind): FiscalPurpose {
  if (kind === 'devolucao') return 'devolucao';
  if (kind === 'complementar') return 'complementar';
  return 'normal';
}

export const PREVIEW_HASH_PATTERN = /^[0-9a-f]{64}$/u;
export const ORIGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
