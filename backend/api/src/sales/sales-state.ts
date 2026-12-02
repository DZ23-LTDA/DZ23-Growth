import {
  SALE_CONFIRMED_EDITABLE_FIELDS,
  SALES_EDITABLE_STATUSES,
  SALES_TRANSITIONS,
} from '../../../shared/src/sales.js';

import { SalesError } from './sales.errors.js';

import type { SalesDocumentKind } from '../../../shared/src/sales.js';

/**
 * F2-C2: máquina de estados do documento de venda. A tabela de transições é a de
 * `backend/shared/src/sales.ts` (a mesma do banco: `dz23_private.sales_transition_allowed`).
 */
const transitions = new Map<SalesDocumentKind, Set<string>>(
  (Object.keys(SALES_TRANSITIONS) as SalesDocumentKind[]).map((kind) => [
    kind,
    new Set((SALES_TRANSITIONS[kind] as ReadonlyArray<readonly [string, string]>).map(([from, to]) => `${from}>${to}`)),
  ]),
);

const confirmedSaleFields = new Set<string>(SALE_CONFIRMED_EDITABLE_FIELDS);

export function canTransition(kind: SalesDocumentKind, from: string, to: string): boolean {
  return transitions.get(kind)?.has(`${from}>${to}`) ?? false;
}

export function assertTransition(kind: SalesDocumentKind, from: string, to: string): void {
  if (!canTransition(kind, from, to)) throw new SalesError('SALES_TRANSITION_INVALID');
}

/** Itens, valores, parcelas e cabeçalho ainda podem mudar (orçamento rascunho/enviado/aprovado, pedido aberto). */
export function isEditable(kind: SalesDocumentKind, status: string): boolean {
  return (SALES_EDITABLE_STATUSES[kind] as readonly string[]).includes(status);
}

/**
 * Recusa a edição de documento travado (`SALE_LOCKED`). Venda confirmada aceita só `notes` e
 * `internalNotes` (F2-FIX16: o vendedor não muda mais); sem a lista de campos, qualquer edição de
 * documento travado é recusada.
 */
export function assertEditable(doc: { kind: SalesDocumentKind; status: string }, changes?: readonly string[]): void {
  if (isEditable(doc.kind, doc.status)) return;
  if (doc.kind === 'venda' && doc.status === 'confirmada' && changes && changes.length > 0
      && changes.every((field) => confirmedSaleFields.has(field))) {
    return;
  }
  throw new SalesError('SALE_LOCKED');
}
