/**
 * F4-C2 (ADR-0004 §2.1–§2.3; DEC-69): perfil fiscal do estabelecimento, versionado e bi-temporal, e regras por
 * operação (natureza de operação).
 *
 * - Vigência (`validFrom` inclusivo, `validTo` exclusivo, data de negócio no fuso do estabelecimento) × conhecimento
 *   (`recordedAt`, `supersededAt`, instantes do banco). Toda leitura é `(factDate, knownAt)`.
 * - Mudar nunca edita a linha: a versão corrente é fechada (uma vez) e a nova entra na mesma transação.
 * - O regime (`TaxRegime`) é o da C1 (`fiscal/tax-rules`): importado, nunca redefinido.
 * - DEC-69: o provedor padrão de todos os modelos é o `open_notas_br`; `fiscalProviderOverride = 'focus_nfe'` liga a
 *   reserva (padrão `null`), só com `fiscal_setup.approve` e confirmação ligada ao `previewHash`. O mesmo vale para
 *   ligar o ambiente de produção (`emissionEnvironment = 'producao'`).
 * - Regra por operação: CFOP por abrangência, CST/CSOSN, cClassTrib. Nenhuma alíquota legal mora aqui: as regras
 *   padrão nascem sem alíquota; alíquota interna e ISS são configuração da empresa, preenchida pelo contador.
 *
 * Este módulo não lê o relógio: o "agora" entra por `TaxClock` injetado (teste `f4-sem-relogio-no-motor`).
 */
import { TAX_REGIMES } from '../tax-rules/index.js';

import type { TaxRegime } from '../tax-rules/index.js';

export { TAX_REGIMES };
export type { TaxRegime };

export type FiscalProfileScope = { tenantId: string; companyId: string };

/** Código de Regime Tributário da NF-e (MOC 7.0 Anexo I, campo CRT): 1 Simples; 2 Simples com excesso de sublimite; 3 normal; 4 MEI. */
export const CRT_VALUES = ['1', '2', '3', '4'] as const;
export type Crt = (typeof CRT_VALUES)[number];

export const PIS_COFINS_REGIMES = ['cumulativo', 'nao_cumulativo', 'simples'] as const;
export type PisCofinsRegime = (typeof PIS_COFINS_REGIMES)[number];

export const IBS_CBS_REGIMES = ['regular', 'simples', 'simples_hibrido'] as const;
export type IbsCbsRegime = (typeof IBS_CBS_REGIMES)[number];

/** DEC-69: só a reserva Focus pode ser escolhida; `null` = o padrão (`open_notas_br`). */
export const FISCAL_PROVIDER_OVERRIDES = ['focus_nfe'] as const;
export type FiscalProviderOverride = (typeof FISCAL_PROVIDER_OVERRIDES)[number];

/**
 * F4-FOCUS-PONTE: modelos que podem ir para a reserva, um a um (os modelos com motor do catálogo; a mesma lista do CHECK
 * `dz23_private.f4_fiscal_provider_models_is_valid` da migração 20261210001200).
 */
export const FISCAL_PROVIDER_MODELS = [
  'nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas',
] as const;
export type FiscalProviderModel = (typeof FISCAL_PROVIDER_MODELS)[number];

/** Ambiente de emissão do estabelecimento. Produção só com `fiscal_setup.approve` + confirmação. */
export const EMISSION_ENVIRONMENTS = ['homologacao', 'producao'] as const;
export type EmissionEnvironment = (typeof EMISSION_ENVIRONMENTS)[number];

/** Regimes do Simples (LC 123/2006): CSOSN, PIS/COFINS no DAS, IBS/CBS pelo Simples ou híbrido. */
export const SIMPLES_REGIMES = ['simples_nacional', 'simples_excesso_sublimite', 'mei'] as const satisfies readonly TaxRegime[];

export interface FiscalProfileVersion {
  /** Id da linha (versão) gravada. */
  id: string;
  establishmentId: string;
  regime: TaxRegime;
  crt: Crt;
  pisCofinsRegime: PisCofinsRegime;
  ibsCbsRegime: IbsCbsRegime;
  issRetentionDefault: boolean;
  /** Só "configurado: sim/não"; o CSC em si fica cifrado na conexão do provedor (D6). */
  nfceCscConfigured: boolean;
  /** DEC-69: `null` = `open_notas_br` (padrão); `'focus_nfe'` = reserva ligada pelo dono. */
  fiscalProviderOverride: FiscalProviderOverride | null;
  /**
   * F4-FOCUS-PONTE: modelos que saem pela reserva (`null` = todos; lista = só eles, os outros no `open_notas_br`). Sem
   * reserva, sempre `null`. Lista canônica: sem repetição, na ordem do catálogo.
   */
  fiscalProviderModels: FiscalProviderModel[] | null;
  emissionEnvironment: EmissionEnvironment;
  validFrom: string;
  validTo: string | null;
  recordedAt: string;
  supersededAt: string | null;
  changedBy: string;
  reason: string;
}

/** Conteúdo do perfil (o que uma mudança pode alterar). */
export type FiscalProfileContent = Pick<FiscalProfileVersion, 'regime' | 'crt' | 'pisCofinsRegime' | 'ibsCbsRegime' | 'issRetentionDefault'
  | 'nfceCscConfigured' | 'fiscalProviderOverride' | 'fiscalProviderModels' | 'emissionEnvironment'>;

export interface RegimeChangeInput {
  regime: TaxRegime;
  /** Primeiro dia (AAAA-MM-DD) em que o regime vale. */
  validFrom: string;
  reason: string;
  /** Ausente: o padrão do regime (`profileDefaultsFor`). */
  crt?: Crt;
  pisCofinsRegime?: PisCofinsRegime;
  /** R27-A5: ausente, dentro do Simples (menos o MEI) mantém a opção da versão que cobre a data; nos demais, o padrão do regime. */
  ibsCbsRegime?: IbsCbsRegime;
  issRetentionDefault?: boolean;
  /** R27-A5: id da versão que cobria `validFrom` na tela da pessoa (`null` = não havia). Mudou → 409. Ausente: não confere. */
  expectedVersionId?: string | null;
}

/** Ação sensível (regra 6): ligar/desligar produção ou a reserva Focus. Ao menos um dos dois. */
export interface ActivationInput {
  emissionEnvironment?: EmissionEnvironment;
  fiscalProviderOverride?: FiscalProviderOverride | null;
  /** F4-FOCUS-PONTE: modelos que saem pela reserva (`null` = todos). Só com a reserva ligada. */
  fiscalProviderModels?: FiscalProviderModel[] | null;
  validFrom: string;
  reason: string;
}

export interface ActivationPreview {
  previewHash: string;
  establishmentId: string;
  validFrom: string;
  current: Pick<FiscalProfileContent, 'emissionEnvironment' | 'fiscalProviderOverride' | 'fiscalProviderModels'>;
  proposed: Pick<FiscalProfileContent, 'emissionEnvironment' | 'fiscalProviderOverride' | 'fiscalProviderModels'>;
  /**
   * C7: cada vigência que a confirmação altera (a que cobre `validFrom`, a partir dela, e as futuras que mudam), com o
   * antes e o depois. Nunca vazia: sem mudança a prévia recusa (`FISCAL_PROFILE_UNCHANGED`).
   */
  affected: Array<{
    validFrom: string;
    validTo: string | null;
    current: Pick<FiscalProfileContent, 'emissionEnvironment' | 'fiscalProviderOverride' | 'fiscalProviderModels'>;
    proposed: Pick<FiscalProfileContent, 'emissionEnvironment' | 'fiscalProviderOverride' | 'fiscalProviderModels'>;
  }>;
  /** Frases do que vai acontecer, para a tela de confirmação. */
  effects: string[];
}

/* ------------------------------------------------------------------------------------------------
 * Regras por operação (natureza de operação)
 * ---------------------------------------------------------------------------------------------- */

/** Modelos que levam natureza de operação (DEC-69: transporte, comunicação e gás entram na F4). */
export const OPERATION_DOCUMENT_TYPES = ['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'nfcom', 'nfgas'] as const;
export type OperationDocumentType = (typeof OPERATION_DOCUMENT_TYPES)[number];
/** NFS-e não tem CFOP. */
export const DOCUMENT_TYPES_WITHOUT_CFOP: readonly OperationDocumentType[] = ['nfse', 'nfse_nacional'];

export const OPERATION_PURPOSES = ['normal', 'devolucao', 'complementar', 'ajuste', 'remessa'] as const;
export type OperationPurpose = (typeof OPERATION_PURPOSES)[number];

export interface OperationRuleTaxes {
  icms: { cst: string | null; csosn: string | null; ratePpm: number | null; baseReductionPpm: number; cBenef: string | null };
  /**
   * ONB-T13: `cEnq` = código de enquadramento legal do IPI (3 dígitos, tabela `cenq`; MOC 7.0 Anexo I, O06). Só aparece quando foi
   * informado (versões antigas não têm a chave); a faixa por CST é a da regra O06-10 (`shared/src/ipi-cenq.ts`).
   */
  ipi: { cst: string | null; useTipi: boolean; cEnq?: string };
  pisCofins: { cst: string | null };
  iss: { lc116: string | null; ratePpm: number | null; retained: boolean | null; municipalTaxCode: string | null };
  ibsCbs: { cstIbsCbs: string | null; cclasstrib: string | null };
}

export interface OperationRule extends OperationRuleTaxes {
  /** Regra lógica (uuid): o mesmo em todas as versões. */
  id: string;
  version: number;
  /** Chave da regra padrão criada pelo DZ23 (`venda_mercadoria`…); `null` = criada pela empresa. */
  defaultKey: string | null;
  name: string;
  documentType: OperationDocumentType;
  purpose: OperationPurpose;
  cfopInternal: string | null;
  cfopInterstate: string | null;
  cfopExport: string | null;
  validFrom: string;
  validTo: string | null;
  validatedBy: string | null;
  recordedAt: string;
  supersededAt: string | null;
  changedBy: string;
}

export interface OperationRuleInput {
  /** Regra existente (nova versão). Ausente: regra nova (id derivado da chave de envio). */
  ruleId?: string;
  /** Versão corrente que a pessoa viu (obrigatória com `ruleId`). */
  expectedVersion?: number;
  name: string;
  documentType: OperationDocumentType;
  purpose: OperationPurpose;
  cfopInternal?: string | null;
  cfopInterstate?: string | null;
  cfopExport?: string | null;
  icms?: Partial<OperationRuleTaxes['icms']>;
  ipi?: Partial<Omit<OperationRuleTaxes['ipi'], 'cEnq'>> & { cEnq?: string | null };
  pisCofins?: Partial<OperationRuleTaxes['pisCofins']>;
  iss?: Partial<OperationRuleTaxes['iss']>;
  ibsCbs?: Partial<OperationRuleTaxes['ibsCbs']>;
  validFrom: string;
  validTo?: string | null;
  validatedBy?: string | null;
}

/** Conteúdo normalizado de uma versão de regra (o que é gravado). */
export type OperationRuleContent = Pick<OperationRule, 'name' | 'documentType' | 'purpose' | 'cfopInternal' | 'cfopInterstate' | 'cfopExport'
  | 'validFrom' | 'validTo' | 'validatedBy'> & { taxes: OperationRuleTaxes };

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type FiscalProfileErrorCode =
  | 'FISCAL_PROFILE_MISSING'
  | 'FISCAL_PROFILE_INVALID'
  | 'FISCAL_PROFILE_DATE_INVALID'
  | 'FISCAL_PROFILE_ESTABLISHMENT_NOT_FOUND'
  | 'FISCAL_PROFILE_IDEMPOTENCY_CONFLICT'
  | 'FISCAL_PROFILE_UNCHANGED'
  | 'FISCAL_PROFILE_VERSION_CONFLICT'
  | 'FISCAL_ACTIVATION_EMPTY'
  | 'FISCAL_PREVIEW_STALE'
  | 'FISCAL_KNOWN_AT_INVALID'
  | 'FISCAL_KNOWN_AT_IN_FUTURE'
  | 'FISCAL_OPERATION_RULE_INVALID'
  | 'FISCAL_OPERATION_RULE_NOT_FOUND'
  | 'FISCAL_OPERATION_RULE_VERSION_CONFLICT'
  | 'FISCAL_OPERATION_RULE_NAME_TAKEN'
  | 'FISCAL_OPERATION_RULE_IDEMPOTENCY_CONFLICT';

const ERRORS: Readonly<Record<FiscalProfileErrorCode, { status: number; message: string }>> = {
  FISCAL_PROFILE_MISSING: {
    status: 409,
    message: 'Este estabelecimento não tem regime tributário nesta data. Configure o regime tributário em Configurações fiscais antes de emitir.',
  },
  FISCAL_PROFILE_INVALID: { status: 422, message: 'Perfil fiscal fora do formato. Confira regime, CRT, regimes de PIS/COFINS e IBS/CBS, data e motivo.' },
  FISCAL_PROFILE_DATE_INVALID: { status: 400, message: 'Data inválida: use AAAA-MM-DD (data de negócio no fuso do estabelecimento).' },
  FISCAL_PROFILE_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa. Confira a lista em Configurações fiscais.' },
  FISCAL_PROFILE_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
  FISCAL_PROFILE_UNCHANGED: { status: 409, message: 'Nada muda com este pedido: o perfil já está assim nesta data e nas vigências seguintes. Escolha outra configuração ou outra data.' },
  FISCAL_PROFILE_VERSION_CONFLICT: {
    status: 409,
    message: 'O regime ou a opção de CBS e IBS desta data mudou enquanto você preenchia. Nada foi gravado: confira a situação atual e confirme de novo.',
  },
  FISCAL_ACTIVATION_EMPTY: { status: 400, message: 'Informe o que ligar ou desligar: o ambiente de emissão, a Focus NFe (ponte) ou os modelos que saem por ela.' },
  FISCAL_PREVIEW_STALE: {
    status: 409,
    message: 'O perfil fiscal mudou depois da prévia. Gere a prévia de novo, confira e confirme.',
  },
  FISCAL_KNOWN_AT_INVALID: { status: 400, message: 'Instante de conhecimento inválido: informe data e hora (ISO 8601).' },
  FISCAL_KNOWN_AT_IN_FUTURE: { status: 422, message: 'O instante de conhecimento está no futuro: não se consulta o que o DZ23 ainda não sabe.' },
  FISCAL_OPERATION_RULE_INVALID: {
    status: 422,
    message: 'Regra de operação fora do formato. Confira nome, modelo, finalidade, CFOP de cada abrangência, CST/CSOSN, cClassTrib, alíquotas e vigência.',
  },
  FISCAL_OPERATION_RULE_NOT_FOUND: { status: 404, message: 'Regra de operação não encontrada nesta empresa. Recarregue a lista.' },
  FISCAL_OPERATION_RULE_VERSION_CONFLICT: {
    status: 409,
    message: 'A regra mudou enquanto você editava. Recarregue a versão corrente e grave de novo.',
  },
  FISCAL_OPERATION_RULE_NAME_TAKEN: { status: 409, message: 'Já existe outra regra de operação com este nome nesta vigência. Use outro nome ou edite a existente.' },
  FISCAL_OPERATION_RULE_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).',
  },
};

export class FiscalProfileError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalProfileErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalProfileError';
    this.statusCode = ERRORS[code].status;
  }
}

export const FISCAL_PROFILE_ERROR_CODES = Object.keys(ERRORS) as FiscalProfileErrorCode[];

export function fiscalProfileErrorStatus(code: FiscalProfileErrorCode): number {
  return ERRORS[code].status;
}

/* ------------------------------------------------------------------------------------------------
 * Apoio comum (sem relógio)
 * ---------------------------------------------------------------------------------------------- */

/** JSON com as chaves em ordem: o hash do pedido não depende da ordem dos campos. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort()
    .filter((field) => (value as Record<string, unknown>)[field] !== undefined)
    .map((field) => `${JSON.stringify(field)}:${canonicalJson((value as Record<string, unknown>)[field])}`).join(',')}}`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value);
