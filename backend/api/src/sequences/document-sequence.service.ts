import { DOCUMENT_SEQUENCE_KINDS } from './document-sequence.schema.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { DocumentSequenceRepository, DocumentSequenceScope } from './document-sequence.repository.js';
import type { DocumentSequenceKind } from './document-sequence.schema.js';

export type DocumentSequenceErrorCode =
  | 'SEQUENCE_CANNOT_GO_BACK'
  | 'SEQUENCE_INVALID_VALUE'
  | 'SEQUENCE_INVALID_KIND'
  | 'SEQUENCE_SCOPE_REQUIRED';

const messages: Record<DocumentSequenceErrorCode, string> = {
  SEQUENCE_CANNOT_GO_BACK: 'A numeração só pode avançar. Informe um número maior que o último emitido.',
  SEQUENCE_INVALID_VALUE: 'Informe um número inteiro a partir de 1.',
  SEQUENCE_INVALID_KIND: 'Tipo de documento sem numeração. Use orçamento, pedido, venda ou contrato.',
  SEQUENCE_SCOPE_REQUIRED: 'Empresa não identificada. Entre de novo e escolha a empresa.',
};

/** Erro de domínio da numeração: `{ code, message }` com próxima ação, para a rota responder 409/422. */
export class DocumentSequenceError extends Error {
  constructor(readonly code: DocumentSequenceErrorCode) {
    super(messages[code]);
    this.name = 'DocumentSequenceError';
  }
}

const kinds = new Set<string>(DOCUMENT_SEQUENCE_KINDS);

/**
 * F2-A3: numeração sem buraco por empresa e tipo (orçamento, pedido, venda, contrato). Sempre na
 * transação do documento: se a gravação do documento falhar, o número volta.
 */
export class DocumentSequenceService<Tx = DatabaseTransaction> {
  constructor(private readonly repository: DocumentSequenceRepository<Tx>) {}

  async next(tx: Tx, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number> {
    return this.repository.claimNext(tx, normalizeScope(scope), assertKind(kind));
  }

  /**
   * Define o próximo número a emitir (ex.: continuar a numeração do sistema anterior). Só para
   * cima: valor menor que o próximo (ou seja, igual ou menor que o último emitido) repetiria número.
   */
  async setNext(tx: Tx, scope: DocumentSequenceScope, kind: DocumentSequenceKind, value: number): Promise<void> {
    const normalized = normalizeScope(scope);
    const checkedKind = assertKind(kind);
    if (!Number.isSafeInteger(value) || value < 1) throw new DocumentSequenceError('SEQUENCE_INVALID_VALUE');
    const current = await this.repository.lockNext(tx, normalized, checkedKind);
    if (current !== null && value < current) throw new DocumentSequenceError('SEQUENCE_CANNOT_GO_BACK');
    await this.repository.storeNext(tx, normalized, checkedKind, value);
  }
}

function normalizeScope(scope: DocumentSequenceScope): DocumentSequenceScope {
  const tenantId = typeof scope?.tenantId === 'string' ? scope.tenantId.trim() : '';
  const companyId = typeof scope?.companyId === 'string' ? scope.companyId.trim() : '';
  if (!tenantId || !companyId) throw new DocumentSequenceError('SEQUENCE_SCOPE_REQUIRED');
  return { tenantId, companyId };
}

function assertKind(kind: string): DocumentSequenceKind {
  if (!kinds.has(kind)) throw new DocumentSequenceError('SEQUENCE_INVALID_KIND');
  return kind as DocumentSequenceKind;
}
