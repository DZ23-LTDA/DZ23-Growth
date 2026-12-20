/**
 * F5-D1 (ADR-0008 §2.1): terminal do PDV — o ponto físico de venda ("Caixa 1", "Caixa 2").
 *
 * - Pertence a uma unidade de negócio (ou a nenhuma, em empresa sem unidade); aponta o estabelecimento fiscal (ADR-0005)
 *   e o depósito padrão de saída (decisão 20). Código único por empresa, em maiúsculas.
 * - Os códigos `CAIXA-1` e `CAIXA-1-<código da unidade>` são do "Caixa 1" do caminho antigo (criado pela migração ou pelo
 *   gatilho do turno, `isLegacyDefault`); a API não cria terminal com eles.
 * - Configurar (criar, renomear, trocar estabelecimento/depósito, desativar) exige `pos.approve`; ver exige `pos.view`.
 * - Nunca apagado: desativado (terminal com turno aberto ou em fechamento não desativa).
 */
export type TerminalScope = { tenantId: string; companyId: string; businessUnitIds?: string[] };

export interface PosTerminal {
  id: string;
  companyId: string;
  businessUnitId: string | null;
  establishmentId: string | null;
  name: string;
  code: string;
  defaultLocationId: string | null;
  active: boolean;
  /** "Caixa 1" do caminho antigo (um por unidade e um sem unidade). */
  isLegacyDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TerminalInput {
  name: string;
  code: string;
  businessUnitId?: string | null;
  establishmentId?: string | null;
  defaultLocationId?: string | null;
}

/** Ausente = não muda. Unidade e código não mudam depois de criados. */
export interface TerminalPatch {
  name?: string;
  establishmentId?: string | null;
  defaultLocationId?: string | null;
  active?: boolean;
}

export type TerminalRow = {
  id: string;
  tenantId: string;
  companyId: string;
  businessUnitId: string | null;
  establishmentId: string | null;
  name: string;
  code: string;
  defaultLocationId: string | null;
  active: boolean;
  isLegacyDefault: boolean;
  createRequestSha256: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
};

export type TerminalNewRow = Pick<TerminalRow, 'name' | 'code' | 'businessUnitId' | 'establishmentId' | 'defaultLocationId'> & {
  createRequestSha256: string;
};

/** Colunas que a aplicação pode alterar (o GRANT UPDATE do banco é o mesmo). */
export type TerminalEditable = Pick<TerminalRow, 'name' | 'establishmentId' | 'defaultLocationId' | 'active'>;

/** Códigos reservados ao "Caixa 1" do caminho antigo (mesma regra do CHECK pos_terminals_legacy_code_check). */
export const RESERVED_TERMINAL_CODE = /^CAIXA-1(-|$)/u;
/** Mesma regra do CHECK pos_terminals_code_check. */
export const TERMINAL_CODE = /^[A-Z0-9][A-Z0-9_-]{0,39}$/u;

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type TerminalErrorCode =
  | 'POS_TERMINAL_NOT_FOUND'
  | 'POS_TERMINAL_INVALID'
  | 'POS_TERMINAL_CODE_RESERVED'
  | 'POS_TERMINAL_CODE_TAKEN'
  | 'POS_TERMINAL_BUSINESS_UNIT_INVALID'
  | 'POS_TERMINAL_ESTABLISHMENT_INVALID'
  | 'POS_TERMINAL_LOCATION_INVALID'
  | 'POS_TERMINAL_HAS_OPEN_SHIFT'
  | 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN'
  | 'POS_TERMINAL_IDEMPOTENCY_CONFLICT'
  | 'POS_TERMINAL_KEY_IMMUTABLE'
  | 'POS_TERMINAL_PATCH_EMPTY';

const ERRORS: Record<TerminalErrorCode, { status: number; message: string }> = {
  POS_TERMINAL_NOT_FOUND: { status: 404, message: 'Terminal de caixa não encontrado nesta empresa. Confira a lista em Caixa → Terminais.' },
  POS_TERMINAL_INVALID: { status: 422, message: 'Dados do terminal fora do formato. Confira os campos e tente de novo.' },
  POS_TERMINAL_CODE_RESERVED: {
    status: 422,
    message: 'Os códigos CAIXA-1 e CAIXA-1-<unidade> são do Caixa 1 criado pelo sistema. Escolha outro código (por exemplo, CAIXA-2).',
  },
  POS_TERMINAL_CODE_TAKEN: { status: 409, message: 'Já existe um terminal com este código nesta empresa. Escolha outro código ou abra o terminal existente.' },
  POS_TERMINAL_BUSINESS_UNIT_INVALID: { status: 422, message: 'A unidade de negócio não existe nesta empresa ou está fora do seu acesso. Escolha uma unidade da lista.' },
  POS_TERMINAL_ESTABLISHMENT_INVALID: {
    status: 422,
    message: 'O estabelecimento não existe nesta empresa ou está desativado. Escolha um estabelecimento ativo em Configurações fiscais.',
  },
  POS_TERMINAL_LOCATION_INVALID: { status: 422, message: 'O depósito padrão não existe nesta empresa. Escolha um depósito da lista em Estoque → Depósitos.' },
  POS_TERMINAL_HAS_OPEN_SHIFT: { status: 409, message: 'Este terminal tem um turno aberto ou em fechamento. Feche o turno antes de desativar o terminal.' },
  // Junção F5 onda 2 (FIX-F5-O1): o gatilho da 000300 recusa desativar o "Caixa 1" do caminho antigo (a L1 tira a regra).
  POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN: {
    status: 409,
    message: 'O Caixa 1 é usado pelo PDV antigo e não pode ser desativado enquanto ele estiver em uso. Desative outro terminal ou mude só o nome deste.',
  },
  POS_TERMINAL_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
  POS_TERMINAL_KEY_IMMUTABLE: { status: 409, message: 'Unidade e código de um terminal não mudam. Para outra unidade ou código, cadastre um terminal novo.' },
  POS_TERMINAL_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie ao menos um campo.' },
};

/**
 * FIX-O10A (M-01): mensagens do POS_TERMINAL_LOCATION_INVALID por motivo (mesmo código e status 422). O depósito padrão é de
 * onde a venda do caixa baixa o estoque: só da MESMA unidade do terminal (terminal sem unidade: depósito sem unidade) e ativo.
 */
export const TERMINAL_LOCATION_MESSAGES = {
  otherUnit: 'O depósito padrão precisa ser da mesma unidade do terminal (terminal sem unidade: depósito sem unidade), porque a venda deste caixa baixa o estoque desse depósito. Escolha um depósito da unidade do terminal em Estoque → Depósitos.',
  inactive: 'O depósito padrão está desativado. Escolha um depósito ativo da unidade do terminal em Estoque → Depósitos.',
} as const;

export class TerminalError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: TerminalErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'TerminalError';
    this.statusCode = ERRORS[code].status;
  }
}

export const TERMINAL_ERROR_CODES = Object.keys(ERRORS) as TerminalErrorCode[];

export function terminalErrorStatus(code: TerminalErrorCode): number {
  return ERRORS[code].status;
}
