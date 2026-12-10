/**
 * F4-A3 (ADR-0005): estabelecimento da empresa (matriz e filiais).
 *
 * - CNPJ sempre normalizado por `normalizeCnpj` (backend/shared/src/cnpj.ts): 14 posições, letras maiúsculas aceitas
 *   nas 12 primeiras (CNPJ alfanumérico, NTC 2025.001 e IN RFB 2.229/2024).
 * - IE: dígitos sem máscara ou o valor explícito "ISENTO"; a UF da IE (`stateRegistrationUf`) é guardada à parte
 *   (padrão: a UF do estabelecimento).
 * - Município: código IBGE de 7 dígitos da UF informada (os 2 primeiros dígitos são o código IBGE da UF). A conferência
 *   contra a tabela IBGE oficial entra quando a B3 entregar a tabela; antes, só formato e UF.
 * - Fuso: nome IANA (`isBusinessTimeZone`); padrão = `companies.timezone` (ADR-0002, F3-FUSO). O código novo da F4
 *   usa o fuso do estabelecimento para a data do fato gerador.
 * - Cidade, UF e endereço só ficam em branco na matriz criada pela migração a partir de cadastro incompleto; a API
 *   exige tudo e `missingFiscalData` diz o que falta para emitir.
 */
import type { Uf } from '../../../shared/src/state-registration.js';

export type EstablishmentScope = { tenantId: string; companyId: string };

export type EstablishmentAddress = {
  street: string | null;
  number: string | null;
  district: string | null;
  postalCode: string | null;
  complement: string | null;
};

export const ESTABLISHMENT_REQUIRED_FIELDS = ['cityIbge', 'uf', 'street', 'number', 'district', 'postalCode'] as const;
export type EstablishmentMissingField = (typeof ESTABLISHMENT_REQUIRED_FIELDS)[number];

export interface Establishment {
  id: string;
  companyId: string;
  isHeadOffice: boolean;
  name: string;
  /** 14 posições, sem máscara (alfanumérico aceito). */
  cnpj: string;
  /** "ISENTO" aceito como valor explícito. */
  stateRegistration: string | null;
  stateRegistrationUf: Uf | null;
  municipalRegistration: string | null;
  cityIbge: string | null;
  uf: Uf | null;
  address: EstablishmentAddress;
  /** Nome IANA; padrão = companies.timezone. */
  timeZone: string;
  active: boolean;
  /** O que falta para emitir nota por este estabelecimento (vazio = cadastro completo). */
  missingFiscalData: EstablishmentMissingField[];
  createdAt: string;
  updatedAt: string;
}

/** Endereço informado pela API: tudo obrigatório, menos o complemento. */
export type EstablishmentAddressInput = {
  street: string;
  number: string;
  district: string;
  postalCode: string;
  complement?: string | null | undefined;
};

export interface EstablishmentInput {
  name: string;
  cnpj: string;
  /** Padrão: false (filial). A primeira unidade da empresa precisa ser a matriz. */
  isHeadOffice?: boolean;
  stateRegistration?: string | null;
  /** Padrão: a UF do estabelecimento. */
  stateRegistrationUf?: string | null;
  municipalRegistration?: string | null;
  cityIbge: string;
  uf: string;
  address: EstablishmentAddressInput;
  /** Padrão: o fuso da empresa. */
  timeZone?: string;
}

/** Ausente = não muda. A indicação de matriz não muda depois de criada. */
export interface EstablishmentPatch {
  name?: string;
  /** Trava depois da primeira nota do estabelecimento (409 ESTABLISHMENT_CNPJ_LOCKED). */
  cnpj?: string;
  stateRegistration?: string | null;
  stateRegistrationUf?: string | null;
  municipalRegistration?: string | null;
  cityIbge?: string;
  uf?: string;
  address?: EstablishmentAddressInput;
  timeZone?: string;
  active?: boolean;
}

/** Linha gravada (valores já normalizados). */
export type EstablishmentRow = {
  id: string;
  tenantId: string;
  companyId: string;
  isHeadOffice: boolean;
  name: string;
  cnpj: string;
  stateRegistration: string | null;
  stateRegistrationUf: string | null;
  municipalRegistration: string | null;
  cityIbge: string | null;
  uf: string | null;
  street: string | null;
  addressNumber: string | null;
  district: string | null;
  postalCode: string | null;
  complement: string | null;
  timeZone: string;
  active: boolean;
  createRequestSha256: string | null;
  legacySource: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
};

/** Colunas que a aplicação pode alterar (o GRANT UPDATE do banco é o mesmo). */
export type EstablishmentEditable = Pick<EstablishmentRow, 'name' | 'cnpj' | 'stateRegistration' | 'stateRegistrationUf' | 'municipalRegistration'
  | 'cityIbge' | 'uf' | 'street' | 'addressNumber' | 'district' | 'postalCode' | 'complement' | 'timeZone' | 'active'>;

export type EstablishmentNewRow = EstablishmentEditable & { isHeadOffice: boolean; createRequestSha256: string | null };

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type EstablishmentErrorCode =
  | 'ESTABLISHMENT_NOT_FOUND'
  | 'ESTABLISHMENT_HEAD_OFFICE_NOT_FOUND'
  | 'ESTABLISHMENT_INVALID'
  | 'ESTABLISHMENT_CNPJ_INVALID'
  | 'ESTABLISHMENT_CNPJ_ROOT_MISMATCH'
  | 'ESTABLISHMENT_CITY_UF_MISMATCH'
  | 'ESTABLISHMENT_STATE_REGISTRATION_INVALID'
  | 'ESTABLISHMENT_TIME_ZONE_INVALID'
  | 'ESTABLISHMENT_CNPJ_DUPLICATE'
  | 'ESTABLISHMENT_CNPJ_LOCKED'
  | 'ESTABLISHMENT_HEAD_OFFICE_EXISTS'
  | 'ESTABLISHMENT_HEAD_OFFICE_REQUIRED'
  | 'ESTABLISHMENT_HEAD_OFFICE_INACTIVE'
  | 'ESTABLISHMENT_IDEMPOTENCY_CONFLICT'
  | 'ESTABLISHMENT_KEY_IMMUTABLE'
  | 'ESTABLISHMENT_PATCH_EMPTY';

const ERRORS: Record<EstablishmentErrorCode, { status: number; message: string }> = {
  ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa. Confira a lista em Configurações fiscais.' },
  ESTABLISHMENT_HEAD_OFFICE_NOT_FOUND: {
    status: 404,
    message: 'Esta empresa ainda não tem a matriz cadastrada. Cadastre a matriz (CNPJ, endereço e fuso) em Configurações fiscais.',
  },
  ESTABLISHMENT_INVALID: { status: 422, message: 'Dados do estabelecimento fora do formato. Confira os campos e tente de novo.' },
  ESTABLISHMENT_CNPJ_INVALID: { status: 422, message: 'CNPJ inválido. Confira os 14 caracteres e os dois dígitos finais (letras só nas 12 primeiras posições).' },
  ESTABLISHMENT_CNPJ_ROOT_MISMATCH: {
    status: 422,
    message: 'O CNPJ da filial precisa ter a mesma raiz (8 primeiras posições) do CNPJ da matriz. Outra raiz é outra empresa: cadastre como empresa separada.',
  },
  ESTABLISHMENT_CITY_UF_MISMATCH: { status: 422, message: 'O município (código IBGE) não é da UF informada. Confira a UF e o código do município.' },
  ESTABLISHMENT_STATE_REGISTRATION_INVALID: {
    status: 422,
    message: 'Inscrição estadual inválida para a UF. Confira os dígitos ou informe "ISENTO" se o estabelecimento não tem inscrição.',
  },
  ESTABLISHMENT_TIME_ZONE_INVALID: { status: 422, message: 'Fuso inválido. Use um fuso da lista (por exemplo, America/Sao_Paulo ou America/Manaus).' },
  ESTABLISHMENT_CNPJ_DUPLICATE: { status: 409, message: 'Já existe um estabelecimento com este CNPJ nesta empresa. Abra o cadastro existente.' },
  ESTABLISHMENT_CNPJ_LOCKED: {
    status: 409,
    message: 'O CNPJ não pode mudar depois da primeira nota deste estabelecimento. Para outro CNPJ, cadastre um novo estabelecimento e desative este.',
  },
  ESTABLISHMENT_HEAD_OFFICE_EXISTS: { status: 409, message: 'Esta empresa já tem matriz. Cadastre este estabelecimento como filial.' },
  ESTABLISHMENT_HEAD_OFFICE_REQUIRED: { status: 409, message: 'Cadastre primeiro a matriz da empresa; depois, as filiais.' },
  ESTABLISHMENT_HEAD_OFFICE_INACTIVE: { status: 409, message: 'A matriz não pode ser desativada. Desative só as filiais.' },
  ESTABLISHMENT_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
  ESTABLISHMENT_KEY_IMMUTABLE: { status: 409, message: 'Id, empresa e indicação de matriz de um estabelecimento não mudam.' },
  ESTABLISHMENT_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie ao menos um campo.' },
};

export class EstablishmentError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: EstablishmentErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'EstablishmentError';
    this.statusCode = ERRORS[code].status;
  }
}

export const ESTABLISHMENT_ERROR_CODES = Object.keys(ERRORS) as EstablishmentErrorCode[];

export function establishmentErrorStatus(code: EstablishmentErrorCode): number {
  return ERRORS[code].status;
}
