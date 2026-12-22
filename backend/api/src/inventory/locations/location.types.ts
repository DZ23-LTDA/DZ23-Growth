/**
 * F5-B1 (ADR-0007 §2.7): depósito de estoque (`public.inventory_locations`, migração 20261213000200).
 *
 * - Pertence a UMA unidade de negócio ou a nenhuma (`businessUnitId` nulo = depósito da empresa, ex.: "Depósito
 *   principal"). A unidade não muda depois do 1º movimento (o banco recusa) e não é campo do patch.
 * - Um depósito "padrão de venda" por (empresa, unidade), inclusive a unidade nula. PDV, OS e Vendas usam o padrão da
 *   unidade da venda (sem unidade → o da empresa); sem padrão → `409 INVENTORY_DEFAULT_LOCATION_MISSING` (sem cair no
 *   da empresa). O padrão está sempre ativo.
 * - Depósito com saldo (em mãos, reservado ou bloqueado) não se desativa: `409 INVENTORY_LOCATION_HAS_STOCK`.
 * - Código: maiúsculas, `^[A-Z0-9][A-Z0-9_-]{0,39}$`, único na empresa, imutável (o banco recusa a troca).
 *
 * `InventoryScope` e `InventoryActorContext` são os tipos de escopo do estoque da F5: a B2 (`inventory/ledger`) os
 * reaproveita (reexporta) em vez de criar outros.
 */
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';

/** Inquilino + empresa da operação (a transação roda no escopo dela: RLS do dz23_app). */
export type InventoryScope = { tenantId: string; companyId: string };

/** Grava o evento da trilha na MESMA transação da mudança (`undefined` em memória). */
export type InventoryAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

/** Quem age e onde: a rota monta a partir da sessão (nunca do corpo). */
export type InventoryActorContext = { scope: InventoryScope; actorId: string; audit: InventoryAuditWriter };

export interface InventoryLocation {
  id: string;
  businessUnitId: string | null;
  name: string;
  code: string;
  isDefaultForSales: boolean;
  active: boolean;
}

export interface InventoryLocationInput {
  businessUnitId: string | null;
  name: string;
  code: string;
  isDefaultForSales?: boolean;
}

/** Ausente = não muda. A unidade e o código não mudam por aqui. */
export interface InventoryLocationPatch {
  name?: string;
  active?: boolean;
  isDefaultForSales?: boolean;
}

/** Linha gravada (valores já normalizados). */
export type InventoryLocationRow = InventoryLocation & {
  tenantId: string;
  companyId: string;
  createRequestSha256: string | null;
  legacySource: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
};

/** O que a aplicação pode alterar (o banco recusa o resto). */
export type InventoryLocationEditable = Pick<InventoryLocationRow, 'name' | 'active' | 'isDefaultForSales'>;

export type InventoryLocationNewRow = Pick<InventoryLocationRow, 'businessUnitId' | 'name' | 'code' | 'isDefaultForSales' | 'active'> & {
  createRequestSha256: string;
};

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type InventoryLocationErrorCode =
  | 'INVENTORY_LOCATION_NOT_FOUND'
  | 'INVENTORY_LOCATION_INVALID'
  | 'INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND'
  | 'INVENTORY_LOCATION_CODE_DUPLICATE'
  | 'INVENTORY_LOCATION_DEFAULT_EXISTS'
  | 'INVENTORY_LOCATION_DEFAULT_INACTIVE'
  | 'INVENTORY_LOCATION_HAS_STOCK'
  | 'INVENTORY_LOCATION_UNIT_LOCKED'
  | 'INVENTORY_LOCATION_KEY_IMMUTABLE'
  | 'INVENTORY_LOCATION_IDEMPOTENCY_CONFLICT'
  | 'INVENTORY_LOCATION_PATCH_EMPTY'
  | 'INVENTORY_LOCATION_CONCURRENT_UPDATE'
  | 'INVENTORY_DEFAULT_LOCATION_MISSING';

const ERRORS: Record<InventoryLocationErrorCode, { status: number; message: string }> = {
  INVENTORY_LOCATION_NOT_FOUND: { status: 404, message: 'Depósito não encontrado nesta empresa. Confira a lista em Estoque → Depósitos.' },
  INVENTORY_LOCATION_INVALID: {
    status: 422,
    message: 'Dados do depósito fora do formato. Use um nome de até 120 caracteres e um código de até 40 letras, números, hífen ou sublinhado (começando por letra ou número).',
  },
  INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND: {
    status: 422,
    message: 'Unidade de negócio não encontrada nesta empresa. Escolha uma unidade da lista ou deixe sem unidade para um depósito da empresa.',
  },
  INVENTORY_LOCATION_CODE_DUPLICATE: { status: 409, message: 'Já existe um depósito com este código nesta empresa. Use outro código ou abra o depósito existente.' },
  INVENTORY_LOCATION_DEFAULT_EXISTS: {
    status: 409,
    message: 'Esta unidade já tem um depósito padrão de venda. Desmarque o padrão atual antes de marcar outro depósito como padrão de venda.',
  },
  INVENTORY_LOCATION_DEFAULT_INACTIVE: {
    status: 409,
    message: 'O depósito padrão de venda precisa estar ativo. Desmarque-o como padrão de venda antes de desativar, ou ative o depósito antes de marcá-lo.',
  },
  INVENTORY_LOCATION_HAS_STOCK: {
    status: 409,
    message: 'Este depósito ainda tem saldo (em mãos, reservado ou bloqueado). Transfira ou baixe o saldo antes de desativar o depósito.',
  },
  INVENTORY_LOCATION_UNIT_LOCKED: {
    status: 409,
    message: 'A unidade de um depósito com movimentos não muda. Para usar outra unidade, crie um depósito novo e transfira o saldo.',
  },
  INVENTORY_LOCATION_KEY_IMMUTABLE: { status: 409, message: 'Id, empresa e código de um depósito não mudam. Para outro código, crie um depósito novo.' },
  INVENTORY_LOCATION_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
  INVENTORY_LOCATION_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie ao menos um campo (nome, ativo ou padrão de venda).' },
  // Junção F5 onda 2 (baixo da B1): impasse ou falha de serialização do banco → 409 (refazer), nunca 500.
  INVENTORY_LOCATION_CONCURRENT_UPDATE: { status: 409, message: 'Outra pessoa mexeu neste depósito ao mesmo tempo. Atualize a tela e tente de novo.' },
  INVENTORY_DEFAULT_LOCATION_MISSING: {
    status: 409,
    message: 'Esta unidade ainda não tem depósito padrão de venda. Marque um depósito da unidade como padrão de venda em Estoque → Depósitos.',
  },
};

export class InventoryLocationError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: InventoryLocationErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'InventoryLocationError';
    this.statusCode = ERRORS[code].status;
  }
}

export const INVENTORY_LOCATION_ERROR_CODES = Object.keys(ERRORS) as InventoryLocationErrorCode[];

export function inventoryLocationErrorStatus(code: InventoryLocationErrorCode): number {
  return ERRORS[code].status;
}
