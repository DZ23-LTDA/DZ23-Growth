/**
 * F4-C1 (ADR-0004 §2.1, §2.2, §2.3 e §2.7): tipos das regras tributárias versionadas e bi-temporais.
 *
 * - Vigência (`validFrom` inclusivo, `validTo` exclusivo, data de negócio) diz quando a regra vale no mundo;
 *   conhecimento (`recordedAt`, `supersededAt`) diz quando o DZ23 soube dela. Toda consulta é `(factDate, knownAt)`.
 * - Correção = versão nova; a anterior recebe `supersededAt` uma única vez e o conteúdo nunca muda.
 * - Toda regra carrega a fonte (`act`, `url`, artigo, publicação, captura, SHA-256 do documento oficial guardado pela
 *   K1) e o estado: `oficial` | `configurada_empresa` | `pendente_fonte` (o cálculo recusa).
 *
 * Nenhuma alíquota legal mora no código: o número vem sempre da regra carregada (catálogo nacional com ato oficial ou
 * configuração da empresa). Este módulo não lê relógio: o "agora" entra por `TaxClock` injetado.
 */

export const TAX_KINDS = ['icms', 'icms_st', 'icms_difal', 'fcp', 'ipi', 'pis', 'cofins', 'iss',
  'irrf', 'csll', 'inss', 'pis_retido', 'cofins_retido', 'cbs', 'ibs_uf', 'ibs_mun', 'is'] as const;
export type TaxKind = (typeof TAX_KINDS)[number];

/** Regime tributário (mesma lista do perfil fiscal da C2, `FiscalProfileVersion.regime`). */
export const TAX_REGIMES = ['simples_nacional', 'simples_excesso_sublimite', 'mei', 'lucro_presumido', 'lucro_real', 'imune_isenta'] as const;
export type TaxRegime = (typeof TAX_REGIMES)[number];

export const TAX_RULE_SCOPE_KINDS = ['nacional', 'uf', 'municipio', 'empresa', 'estabelecimento'] as const;
export type TaxRuleScopeKind = (typeof TAX_RULE_SCOPE_KINDS)[number];
/** Escopos do catálogo sem inquilino (`public.fiscal_tax_rules`, escrito só pelo migrador). */
export const CATALOG_SCOPE_KINDS = ['nacional', 'uf', 'municipio'] as const satisfies readonly TaxRuleScopeKind[];
/** Escopos da empresa (`public.fiscal_company_tax_rules`, RLS por empresa). */
export const COMPANY_SCOPE_KINDS = ['empresa', 'estabelecimento'] as const satisfies readonly TaxRuleScopeKind[];

export type TaxRuleScope = { kind: 'nacional' } | { kind: 'uf'; uf: string } | { kind: 'municipio'; ibge: string }
  | { kind: 'empresa'; companyId: string } | { kind: 'estabelecimento'; establishmentId: string };

export const TAX_RULE_SOURCE_STATUSES = ['oficial', 'configurada_empresa', 'pendente_fonte'] as const;
export type TaxRuleSourceStatus = (typeof TAX_RULE_SOURCE_STATUSES)[number];

export interface TaxRuleSource {
  act: string;
  url: string;
  article: string | null;
  publishedOn: string | null;
  capturedOn: string;
  documentSha256: string;
  status: TaxRuleSourceStatus;
  validatedBy: string | null;
}

export const RECIPIENT_ICMS_TAXPAYER = ['1', '2', '9'] as const;
export const TAX_DOCUMENT_TYPES = ['nfe', 'nfce', 'nfse'] as const;
export type TaxDocumentType = (typeof TAX_DOCUMENT_TYPES)[number];

/**
 * Critérios da regra (critério ausente = vale para qualquer valor). Na consulta, o mesmo tipo descreve o ITEM:
 * `ncmPrefix` leva a NCM inteira (8 dígitos) e a regra bate quando a NCM do item começa pelo prefixo dela.
 */
export interface TaxRuleMatch {
  ncmPrefix?: string;
  cest?: string;
  nbs?: string;
  lc116?: string;
  cclasstrib?: string;
  cfop?: string;
  operationId?: string;
  regime?: TaxRegime;
  ufOrigin?: string;
  ufDestination?: string;
  recipientIcmsTaxpayer?: '1' | '2' | '9';
  finalConsumer?: boolean;
  documentType?: TaxDocumentType;
}
export type TaxRuleMatchKey = keyof TaxRuleMatch;
export const TAX_RULE_MATCH_KEYS = ['ncmPrefix', 'cest', 'nbs', 'lc116', 'cclasstrib', 'cfop', 'operationId', 'regime', 'ufOrigin',
  'ufDestination', 'recipientIcmsTaxpayer', 'finalConsumer', 'documentType'] as const satisfies readonly TaxRuleMatchKey[];

export interface TaxRule {
  id: string;
  version: number;
  taxKind: TaxKind;
  scope: TaxRuleScope;
  match: TaxRuleMatch;
  ratePpm: number | null;
  baseReductionPpm: number;
  mvaPpm: number | null;
  cst: string | null;
  csosn: string | null;
  cstIbsCbs: string | null;
  validFrom: string;
  validTo: string | null;
  /** Instante (ISO 8601, UTC) em que o banco gravou esta versão. */
  recordedAt: string;
  /** Instante (ISO 8601, UTC) em que uma versão nova a substituiu; `null` = versão corrente. */
  supersededAt: string | null;
  source: TaxRuleSource;
  scenarios: string[];
  /** Observação da regra (ex.: de onde sai o fim da vigência). Não decide nada. */
  notes?: string | null;
}

/** Etiqueta (`scenarios`) da regra do catálogo que diz que o tributo acabou (LC 214, arts. 502, 509 e 542). */
export const ENDED_TAX_TAG = 'efeito:tributo-extinto';
/** Só destaque na nota: nada a cobrar nem a recolher. */
export const INFORMATIVE_TAX_TAG = 'efeito:destaque-sem-recolhimento';

/**
 * Critério reservado (`operationId`) da regra de ICMS que responde se a CBS e o IBS entram na base do imposto. A regra da empresa diz o
 * estado em `ufOrigin`: na pergunta, ele é o estado cuja legislação se consulta (o de destino, no DIFAL).
 */
export const ICMS_BASE_DECISION_CRITERION = 'base-do-icms:cbs-ibs';
export const ICMS_BASE_TAGS = {
  included: 'efeito:cbs-ibs-na-base-do-icms',
  excluded: 'efeito:cbs-ibs-fora-da-base-do-icms',
} as const;
/** Etiqueta da regra que é orientação publicada pela Receita do estado, sem citar lei nem decreto: responde a venda nova e avisa, mas não barra nota. */
export const STATE_GUIDANCE_TAG = 'fonte:orientacao-do-estado';
/** Escolha da empresa que vence a orientação do estado (nunca a lei nem o decreto), na vigência dela. */
export const GUIDANCE_EXCEPTION_TAG = 'excecao:orientacao-do-estado';
/** Exceção desfeita antes de começar: fica guardada e não responde nada. */
export const VOID_EXCEPTION_TAG = 'excecao:desfeita';

/** `TAX_RULE_NOT_APPLICABLE`: há regra da empresa, mas o tributo está extinto na data do fato. */
export type ResolveFailureCode = 'TAX_RULE_NOT_APPLICABLE' | 'TAX_RULE_NOT_FOUND' | 'TAX_RULE_PENDING_OFFICIAL_SOURCE' | 'TAX_RULE_AMBIGUOUS';
export type ResolveOutcome = { ok: true; rule: TaxRule } | { ok: false; code: ResolveFailureCode; taxKind: TaxKind; missing: string;
  /** Ids@versão das regras envolvidas (a pendente ou as empatadas). */
  ruleIds?: string[] };

export interface TaxRuleResolverScope {
  tenantId: string;
  companyId: string;
  establishmentId: string;
}

export interface TaxRuleQuery {
  taxKind: TaxKind;
  /** Data do fato gerador (AAAA-MM-DD, no fuso do estabelecimento; `fiscalFactDate`, A6). */
  factDate: string;
  /** Instante de conhecimento. Maior que o relógio injetado → `TAX_KNOWN_AT_IN_FUTURE`. */
  knownAt: Date;
  /** Atributos do item e da operação. */
  match: TaxRuleMatch;
  /**
   * Jurisdição cuja legislação se pergunta (regras de escopo `uf` e `municipio`). Sem ela, vale a UF de origem
   * (`match.ufOrigin`) e nenhuma regra municipal. Ex.: DIFAL pergunta a UF de destino; ISS, o município.
   */
  jurisdiction?: { uf?: string; cityIbge?: string };
}

export interface TaxRuleResolver {
  resolve(scope: TaxRuleResolverScope, query: TaxRuleQuery): Promise<ResolveOutcome>;
}

/** Relógio injetado (obrigatório no motor: nunca tem valor padrão). */
export interface TaxClock {
  readonly now: () => Date;
}

export type TaxRuleErrorCode =
  | 'TAX_KNOWN_AT_IN_FUTURE'
  | 'TAX_KNOWN_AT_INVALID'
  | 'TAX_FACT_DATE_INVALID'
  | 'TAX_RULE_QUERY_INVALID'
  | 'TAX_RULE_INVALID'
  | 'TAX_RULE_SOURCE_HASH_MISMATCH'
  | 'TAX_RULE_CATALOG_INVALID'
  | 'TAX_RULE_VERSION_CONFLICT'
  | 'TAX_CALCULATION_INVALID'
  | 'TAX_CALCULATION_CONFLICT';

const MESSAGES: Readonly<Record<TaxRuleErrorCode, string>> = {
  TAX_KNOWN_AT_IN_FUTURE: 'O instante de conhecimento está no futuro: não se consulta o que o DZ23 ainda não sabe.',
  TAX_KNOWN_AT_INVALID: 'Instante de conhecimento inválido: informe um instante (data e hora).',
  TAX_FACT_DATE_INVALID: 'Data do fato gerador inválida: use AAAA-MM-DD (data de negócio no fuso do estabelecimento).',
  TAX_RULE_QUERY_INVALID: 'Consulta de regra tributária inválida: confira o imposto, os critérios e o escopo.',
  TAX_RULE_INVALID: 'Regra tributária inválida: confira imposto, escopo, critérios, alíquota, vigência e fonte.',
  TAX_RULE_SOURCE_HASH_MISMATCH: 'O SHA-256 da fonte da regra não bate com o arquivo oficial guardado: confira o documento.',
  TAX_RULE_CATALOG_INVALID: 'Arquivo de regras nacionais inválido: confira o formato e as fontes.',
  TAX_RULE_VERSION_CONFLICT: 'A regra mudou enquanto você editava: recarregue a versão corrente e tente de novo.',
  TAX_CALCULATION_INVALID: 'Snapshot de cálculo inválido: confira insumo, regras e totais (total = soma dos itens).',
  TAX_CALCULATION_CONFLICT: 'Já existe um cálculo com o mesmo insumo e instante, mas com outro resultado.',
};

const STATUS: Readonly<Record<TaxRuleErrorCode, 400 | 409 | 422>> = {
  TAX_KNOWN_AT_IN_FUTURE: 422,
  TAX_KNOWN_AT_INVALID: 400,
  TAX_FACT_DATE_INVALID: 400,
  TAX_RULE_QUERY_INVALID: 400,
  TAX_RULE_INVALID: 422,
  TAX_RULE_SOURCE_HASH_MISMATCH: 422,
  TAX_RULE_CATALOG_INVALID: 422,
  TAX_RULE_VERSION_CONFLICT: 409,
  TAX_CALCULATION_INVALID: 422,
  TAX_CALCULATION_CONFLICT: 409,
};

export class TaxRuleError extends Error {
  readonly statusCode: 400 | 409 | 422;

  constructor(readonly code: TaxRuleErrorCode, readonly detail?: string) {
    super(detail ? `${code}: ${MESSAGES[code]} ${detail}` : `${code}: ${MESSAGES[code]}`);
    this.name = 'TaxRuleError';
    this.statusCode = STATUS[code];
  }
}
