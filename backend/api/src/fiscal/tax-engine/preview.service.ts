/**
 * F4-C5 (REQ-F4-028, REQ-F4-092): prévia e simulação de impostos — o motor (C3 + C4) ligado ao perfil fiscal, à regra
 * de operação (C2), ao estabelecimento (A3), ao catálogo de regras (C1) e às tabelas oficiais de códigos (B1–B6).
 *
 * - Uma montagem só (`fiscalEngineDependencies`): a mesma usada pela prévia na tela, pela emissão (compositor da D4,
 *   `issuance/tax-composer.ts`) e pelos cenários de tabela. Regime atual da C3 + extensão da Reforma da C4.
 * - Devolve, por item e por imposto, QUAL regra decidiu e a FONTE dela (ato, artigo, link, situação, quem validou);
 *   quando recusa, a lista do que falta (`TAX_CALCULATION_GAPS`, 422, com as lacunas em `details`).
 * - `previewHash` = SHA-256 do insumo (sem o `knownAt`) + resultado (itens, totais e regras com versão). A emissão recalcula
 *   com o próprio `knownAt`: se nada mudou dá o mesmo hash; se uma regra, o perfil, a regra de operação ou a venda
 *   mudaram, o hash muda e a emissão recusa (`409 FISCAL_PREVIEW_STALE`, regra 6).
 * - Recusas das pendências: PEND-63 (importado interestadual) e PEND-64 (DIFAL sem regra da empresa) vêm do motor;
 *   PEND-67 (IS com valor junto de ICMS/ISS: circularidade não tratada) recusa aqui; PEND-65 (ICMS dentro da base do
 *   PIS/COFINS) é aviso na prévia.
 *
 * Sem relógio próprio: o `knownAt` padrão vem do relógio injetado; nada de data do servidor no cálculo.
 */

import { createHash } from 'node:crypto';

import { z } from 'zod';

import { canonicalJson } from './calculation.repository.js';
import { calculateTaxes } from './calculate.js';
import { ORIGINAL_NOTE_RULE_PREFIX, TaxCalculationError } from './calculation.types.js';
import { createReformItemTaxes } from './reform-extension.js';
import { isCalendarDate } from '../tax-rules/tax-rule.model.js';
import { icmsBaseExceptionOf } from '../tax-rules/icms-base-choice.js';
import { TaxRuleError } from '../tax-rules/tax-rule.types.js';
import { OPERATION_PURPOSES } from '../profile/fiscal-profile.types.js';
import { bindTaxRuleResolver } from './engine-ports.js';
import { confirmedIcmsBase } from './confirmed-icms-base.js';
import { assertSameAsRecorded, barredBase, contraryGuidance, payableOf, withComposedPrice } from '../price-composition/composition-input.js';
import { PriceCompositionError } from '../price-composition/composition.types.js';
import { composePrice } from '../price-composition/solve-inclusive.js';
import { icmsBaseExceptionRisk } from '../../../../shared/src/icms-base-choice.js';

import type { PriceTaxMode, SaleTaxSplit } from '../../../../shared/src/price-tax.js';
import type { ComposedAmounts, PriceComposition } from '../price-composition/composition.types.js';
import type { FiscalProfileVersion, OperationRule } from '../profile/fiscal-profile.types.js';
import type { TaxClock, TaxRule, TaxRuleResolver, TaxRuleSourceStatus } from '../tax-rules/tax-rule.types.js';
import type {
  BoundTaxRuleResolve,
  FiscalCodeLookup,
  ItemTaxLine,
  OriginalIbsCbs,
  OriginalTaxes,
  TaxCalculationInput,
  TaxCalculationResult,
  TaxDocumentType,
  TaxEngineDependencies,
  TaxGap,
} from './calculation.types.js';

export const FISCAL_PREVIEW_HASH_INFO = 'dz23:fiscal-preview:v1';

/** Modelos com cálculo de impostos ligado (C3/C4). CT-e, NFCom, NFGas e os demais chegam com as tarefas M*. */
export const PREVIEW_DOCUMENT_MODELS = ['nfe', 'nfce', 'nfse', 'nfse_nacional'] as const;
export type PreviewDocumentModel = (typeof PREVIEW_DOCUMENT_MODELS)[number];

export function isPreviewDocumentModel(value: unknown): value is PreviewDocumentModel {
  return typeof value === 'string' && (PREVIEW_DOCUMENT_MODELS as readonly string[]).includes(value);
}

/** Modelo do documento → modelo do motor (a NFS-e Nacional calcula como NFS-e). */
export function engineDocumentType(model: PreviewDocumentModel): TaxDocumentType {
  return model === 'nfse_nacional' ? 'nfse' : model;
}

/* ------------------------------------------------------------------------------------------------
 * Rascunho fiscal (o que a tela, a venda ou a emissão manual mandam)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use AAAA-MM-DD.');
const CENTS = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const IBGE = z.string().regex(/^\d{7}$/u, 'Município IBGE com 7 dígitos.');
const code = (digits: number, label: string) => z.string().regex(new RegExp(`^\\d{${digits}}$`, 'u'), `${label} com ${digits} dígitos.`).nullable();

const DRAFT_ITEM = z.object({
  itemId: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(120),
  ncm: code(8, 'NCM'),
  cest: code(7, 'CEST'),
  origin: z.number().int().min(0).max(8).nullable(),
  nbs: code(9, 'NBS'),
  lc116: code(4, 'Item da LC 116'),
  cclasstrib: code(6, 'cClassTrib'),
  indOp: code(6, 'indOp'),
  quantity: z.string().regex(/^\d{1,9}(\.\d{1,4})?$/u, 'Quantidade em texto decimal de até 4 casas.'),
  unitCents: CENTS,
  discountCents: CENTS.default(0),
  /** A operação é fato gerador do Imposto Seletivo para o item (primeiro fornecimento, extração…)? Revenda: false. */
  selectiveTaxTrigger: z.boolean(),
}).strict();

/** Formato público (tela, venda e emissão manual). Não aceita CBS e IBS prontos: quem os copia da original é só o servidor. */
export const fiscalCalculationDraftSchema = z.object({
  operationRuleId: UUID,
  recipient: z.object({
    kind: z.enum(['pj', 'pf', 'exterior']),
    uf: z.string().regex(/^[A-Z]{2}$/u, 'UF com 2 letras (EX para o exterior).'),
    cityIbge: IBGE.nullable(),
    icmsTaxpayer: z.enum(['1', '2', '9']),
    finalConsumer: z.boolean(),
  }).strict(),
  header: z.object({
    freightCents: CENTS.default(0),
    insuranceCents: CENTS.default(0),
    otherCents: CENTS.default(0),
    discountCents: CENTS.default(0),
    serviceCityIbge: IBGE.nullable().optional(),
    withholding: z.object({ federal: z.enum(['nenhuma', 'pj_privada', 'orgao_federal']), irrf: z.boolean(), inss: z.boolean() }).strict().optional(),
  }).strict().default({ freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 }),
  /** Devolução/complementar: data do fato da nota original (IBS/CBS usam as regras dela). */
  originalFactDate: DATE.nullable().optional(),
  items: z.array(DRAFT_ITEM).min(1).max(990),
}).strict();

export type FiscalCalculationDraft = z.infer<typeof fiscalCalculationDraftSchema>;

const PPM = z.number().int().min(0).max(1_000_000);

/** R27-JAN: o formato público mais a parte da nota original. Só a devolução e a complementar montadas pelo servidor passam por aqui. */
export const returnCalculationDraftSchema = fiscalCalculationDraftSchema.extend({
  items: z.array(DRAFT_ITEM.extend({
    originalIbsCbs: z.object({
      accessKey: z.string().regex(/^[0-9A-Z]{44}$/u, 'Chave de acesso com 44 posições.'),
      baseCents: CENTS,
      lines: z.array(z.object({ taxKind: z.enum(['cbs', 'ibs_uf', 'ibs_mun']), ratePpm: PPM, nominalRatePpm: PPM.optional(), rateReductionPpm: PPM.optional(), amountCents: CENTS,
        informative: z.boolean() }).strict()).max(3),
    }).strict().nullable().optional(),
    originalTaxes: z.object({
      accessKey: z.string().regex(/^[0-9A-Z]{44}$/u, 'Chave de acesso com 44 posições.'),
      pisCofins: z.boolean(),
      lines: z.array(z.object({ taxKind: z.enum(['icms', 'icms_difal', 'fcp', 'pis', 'cofins']), baseCents: CENTS, ratePpm: PPM, amountCents: CENTS, informative: z.boolean(),
        detail: z.object({ baseReductionPpm: PPM.optional(), interstateRatePpm: PPM.optional() }).strict().optional() }).strict()).max(5),
    }).strict().nullable().optional(),
    /** R27-B6: as partes da linha da nota original que saiu com o preço composto (já sem CBS e IBS), na proporção devolvida. */
    composedPrice: z.object({ productCents: CENTS, discountCents: CENTS, freightCents: CENTS, insuranceCents: CENTS, otherCents: CENTS, adjusted: z.tuple([]) }).strict().optional(),
    /** R27: a parte do valor do produto da nota original que esta devolução leva. */
    originalGrossCents: CENTS.optional(),
  originalDiscountCents: CENTS.optional(),
    /** R-R27-B6-05: a parte do IPI e do ICMS-ST da nota original. */
    originalOnTop: z.object({ ipi: CENTS.optional(), icms_st: CENTS.optional() }).strict().optional(),
  })).min(1).max(990),
});

export type ReturnCalculationDraft = z.infer<typeof returnCalculationDraftSchema>;
/** Finalidades que copiam CBS e IBS da nota original. */
export const copiesOriginalNote = (purpose: OperationRule['purpose']): boolean => purpose === 'devolucao' || purpose === 'complementar';

export interface FiscalPreviewRequest {
  establishmentId: string;
  model: PreviewDocumentModel;
  purpose: OperationRule['purpose'];
  /** Data do fato gerador (AAAA-MM-DD, no fuso do estabelecimento). */
  factDate: string;
  draft: ReturnCalculationDraft;
  /** R27-B6: o preço da operação (só o servidor preenche). Os valores do rascunho são os combinados; a nota sai com os da composição. */
  price?: DocumentPrice;
}

export interface DocumentPrice {
  mode: PriceTaxMode;
  /** Composição gravada quando a pessoa confirmou: a conta de agora tem de ser igual a ela. */
  recorded?: SaleTaxSplit;
}

/* ------------------------------------------------------------------------------------------------
 * Portas
 * ---------------------------------------------------------------------------------------------- */

export interface FiscalPreviewScope {
  tenantId: string;
  companyId: string;
}

export interface FiscalPreviewEstablishment {
  id: string;
  uf: string | null;
  cityIbge: string | null;
  active: boolean;
}

/** O que a prévia lê fora do motor (A3 e C2). Erros do perfil (`FISCAL_PROFILE_MISSING`…) passam como vieram. */
export interface FiscalPreviewContext {
  establishment(scope: FiscalPreviewScope, establishmentId: string): Promise<FiscalPreviewEstablishment | null>;
  profileAt(scope: FiscalPreviewScope, establishmentId: string, factDate: string, knownAt: Date): Promise<FiscalProfileVersion>;
  operationRuleAt(scope: FiscalPreviewScope, ruleId: string, factDate: string, knownAt: Date): Promise<OperationRule>;
}

export interface FiscalPreviewDependencies {
  context: FiscalPreviewContext;
  /** Resolvedor da C1 (repositório + relógio injetados). */
  resolver: TaxRuleResolver;
  /** Consulta das tabelas oficiais de códigos do inquilino. */
  codes: (tenantId: string) => FiscalCodeLookup;
  clock: TaxClock;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação; `details` vai na resposta)
 * ---------------------------------------------------------------------------------------------- */

export type FiscalPreviewErrorCode =
  | 'TAX_CALCULATION_GAPS'
  | 'TAX_CALCULATION_INPUT_INVALID'
  | 'FISCAL_ESTABLISHMENT_NOT_FOUND'
  | 'FISCAL_PREVIEW_MODEL_WITHOUT_ENGINE'
  | 'FISCAL_CALCULATION_DRAFT_MISSING';

const STATUS: Readonly<Record<FiscalPreviewErrorCode, 400 | 404 | 409 | 422>> = {
  TAX_CALCULATION_GAPS: 422,
  TAX_CALCULATION_INPUT_INVALID: 400,
  FISCAL_ESTABLISHMENT_NOT_FOUND: 404,
  FISCAL_PREVIEW_MODEL_WITHOUT_ENGINE: 409,
  FISCAL_CALCULATION_DRAFT_MISSING: 422,
};

export const FISCAL_PREVIEW_ERROR_CODES = Object.keys(STATUS) as FiscalPreviewErrorCode[];
export const fiscalPreviewErrorStatus = (code: FiscalPreviewErrorCode) => STATUS[code];

export class FiscalPreviewError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalPreviewErrorCode, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'FiscalPreviewError';
    this.statusCode = STATUS[code];
  }
}

/** Lacunas agrupadas por item (o que falta em cada um; `null` = a nota inteira). */
export function missingByItem(gaps: readonly TaxGap[]): Array<{ itemId: string | null; missing: string[] }> {
  const groups = new Map<string | null, string[]>();
  for (const gap of gaps) groups.set(gap.itemId, [...(groups.get(gap.itemId) ?? []), gap.message]);
  return [...groups.entries()].map(([itemId, missing]) => ({ itemId, missing }));
}

function refused(gaps: TaxGap[]): FiscalPreviewError {
  const error = new TaxCalculationError('TAX_CALCULATION_GAPS', gaps);
  return new FiscalPreviewError('TAX_CALCULATION_GAPS', error.message, { gaps, items: missingByItem(gaps) });
}

const isStale = (error: unknown): boolean => error instanceof PriceCompositionError && error.code === 'PRICE_COMPOSITION_STALE';

function translate(error: unknown): unknown {
  if (!(error instanceof TaxCalculationError)) return error;
  if (error.code === 'TAX_CALCULATION_GAPS') return refused(error.gaps);
  return new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', error.message);
}

/* ------------------------------------------------------------------------------------------------
 * Montagem do motor (uma só para prévia, emissão e cenários)
 * ---------------------------------------------------------------------------------------------- */

/**
 * Dependências do motor: o resolvedor ligado ao escopo, a consulta de códigos e a extensão da Reforma da C4 com o que o
 * integrador informa (fato gerador do IS por item e a data da nota original).
 */
export function fiscalEngineDependencies(base: { resolve: BoundTaxRuleResolve; codes: FiscalCodeLookup },
  reform: { selectiveTaxTrigger: (itemId: string) => boolean; originalFactDate: string | null }): TaxEngineDependencies {
  return {
    resolve: base.resolve,
    codes: base.codes,
    originalFactDate: reform.originalFactDate,
    extraItemTaxes: [createReformItemTaxes({
      selectiveTaxTrigger: (context) => reform.selectiveTaxTrigger(context.item.itemId),
      originalFactDate: () => reform.originalFactDate,
    })],
  };
}

/* ------------------------------------------------------------------------------------------------
 * Pendências que a prévia trata (PEND-65 aviso; PEND-67 recusa)
 * ---------------------------------------------------------------------------------------------- */

const charged = (line: ItemTaxLine) => !line.informative;

/** PEND-67: IS com valor junto de ICMS/ISS cobrado — a circularidade (CF, art. 153, § 6º, IV) ainda não é tratada. */
export function unsupportedCombinationGaps(result: Pick<TaxCalculationResult, 'items'>): TaxGap[] {
  const gaps: TaxGap[] = [];
  for (const item of result.items) {
    const selective = item.taxes.some((line) => line.taxKind === 'is' && line.amountCents > 0);
    const icmsOrIss = item.taxes.some((line) => (line.taxKind === 'icms' || line.taxKind === 'iss') && charged(line));
    if (selective && icmsOrIss) {
      gaps.push({ code: 'TAX_CALCULATION_UNSUPPORTED', itemId: item.itemId, taxKind: 'is',
        message: `Item ${item.itemId}: há Imposto Seletivo com valor e ICMS/ISS na mesma operação; o IS integra a base desses impostos `
          + '(CF, art. 153, § 6º, IV) e o DZ23 ainda não faz essa conta (PEND-67). Fale com o contador antes de emitir.' });
    }
  }
  return gaps;
}

/** A nota que usa uma exceção à orientação do estado leva sempre o aviso de risco. */
const exceptionWarnings = (rules: ReadonlyArray<TaxRule | undefined>): string[] =>
  [...new Set(rules.flatMap((rule) => (rule && icmsBaseExceptionOf(rule) ? [icmsBaseExceptionRisk(rule.match.ufOrigin ?? '')] : [])))];

/** PEND-65: a base do PIS/COFINS hoje inclui o ICMS (exclusão do Tema 69 do STF sem fonte capturada). */
export function pendingWarnings(result: Pick<TaxCalculationResult, 'items'>, rules: ReadonlyArray<{ source: RuleSourceView }>): string[] {
  const warnings: string[] = [];
  const pisWithIcms = result.items.some((item) => item.taxes.some((line) => (line.taxKind === 'pis' || line.taxKind === 'cofins') && charged(line))
    && item.taxes.some((line) => line.taxKind === 'icms' && charged(line)));
  if (pisWithIcms) {
    warnings.push('A base do PIS e da COFINS inclui o ICMS: a exclusão do ICMS (Tema 69 do STF) ainda não tem fonte oficial carregada no DZ23 '
      + '(PEND-65). Confira com o contador.');
  }
  const notValidated = rules.filter((rule) => rule.source.status === 'configurada_empresa' && rule.source.validatedBy === null);
  if (notValidated.length > 0) {
    warnings.push(`Regra(s) da empresa ainda não validada(s) pelo contador: ${notValidated.map((rule) => rule.source.label).join('; ')} (PEND-31).`);
  }
  return warnings;
}

/* ------------------------------------------------------------------------------------------------
 * Fonte de cada regra usada
 * ---------------------------------------------------------------------------------------------- */

export interface RuleSourceView {
  /** De onde veio a decisão. */
  kind: 'catalogo' | 'empresa' | 'regra_operacao' | 'tabela_oficial' | 'nota_original' | 'desconhecida';
  status: TaxRuleSourceStatus | 'tabela_oficial' | 'desconhecida';
  act: string;
  article: string | null;
  url: string | null;
  documentSha256: string | null;
  validatedBy: string | null;
  /** Frase pronta para a tela ("Lei nº 9.715/1998, art. 8º, I"). */
  label: string;
}

export interface ExplainedTaxLine extends ItemTaxLine {
  /** `id@vN` da regra que decidiu. */
  rule: string;
  source: RuleSourceView;
}

export interface FiscalPreview {
  previewHash: string;
  establishmentId: string;
  model: PreviewDocumentModel;
  purpose: OperationRule['purpose'];
  factDate: string;
  /** Instante de conhecimento usado (ISO 8601 UTC); vai para o snapshot. */
  knownAt: string;
  input: TaxCalculationInput;
  result: TaxCalculationResult;
  /** Preço separado em valor da empresa e tributos por fora; ausente quando a operação não tem composição. */
  composition?: ComposedAmounts;
  items: Array<{ itemId: string; cfop: string | null; taxes: ExplainedTaxLine[]; warnings: string[] }>;
  rules: Array<{ id: string; version: number; source: RuleSourceView }>;
  warnings: string[];
}

const labelOf = (act: string, article: string | null) => `${act}${article ? `, ${article}` : ''}`;

const ORIGINAL_NOTE_BASIS = {
  reforma: 'base e alíquotas copiadas (LC 214, arts. 12, § 7º, e 17)',
  icms: 'base e alíquota copiadas (Convênio ICMS 54/00 e regulamento do ICMS do estado)',
  pis_cofins: 'base e alíquota copiadas (Lei 10.833, art. 3º, § 18)',
} as const;
const basisOf = (taxKind: string): keyof typeof ORIGINAL_NOTE_BASIS =>
  (['icms', 'icms_difal', 'fcp'].includes(taxKind) ? 'icms' : ['pis', 'cofins'].includes(taxKind) ? 'pis_cofins' : 'reforma');

/** R27-JAN: impostos copiados da nota original, com a chave dela e a norma do imposto da linha. Sem `taxKind` (a lista de regras da nota): só a chave. */
export function originalNoteSource(ruleId: string, taxKind?: string): RuleSourceView | null {
  if (!ruleId.startsWith(ORIGINAL_NOTE_RULE_PREFIX)) return null;
  const act = `Nota original ${ruleId.slice(ORIGINAL_NOTE_RULE_PREFIX.length)}`;
  const article = taxKind === undefined ? 'base e alíquotas copiadas dela' : ORIGINAL_NOTE_BASIS[basisOf(taxKind)];
  return { kind: 'nota_original', status: 'oficial', act, article, url: null, documentSha256: null, validatedBy: null, label: labelOf(act, article) };
}

function sourceOfRule(rule: TaxRule): RuleSourceView {
  const company = rule.scope.kind === 'empresa' || rule.scope.kind === 'estabelecimento';
  return {
    kind: company ? 'empresa' : 'catalogo', status: rule.source.status, act: rule.source.act, article: rule.source.article,
    url: rule.source.url === '' ? null : rule.source.url, documentSha256: rule.source.documentSha256 === '' ? null : rule.source.documentSha256,
    validatedBy: rule.source.validatedBy, label: labelOf(rule.source.act, rule.source.article),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

/** Hash da prévia: insumo sem `knownAt` + o que foi calculado (itens, totais e regras com versão). */
export function fiscalPreviewHash(parts: { establishmentId: string; model: PreviewDocumentModel; input: TaxCalculationInput;
  reform: { triggers: Record<string, boolean>; originalFactDate: string | null }; result: TaxCalculationResult }): string {
  const { knownAt: _knownAt, ...input } = parts.input;
  return createHash('sha256').update(canonicalJson({
    info: FISCAL_PREVIEW_HASH_INFO, establishmentId: parts.establishmentId.toLowerCase(), model: parts.model, input, reform: parts.reform,
    result: { items: parts.result.items, totals: parts.result.totals, rules: parts.result.rules, engineVersion: parts.result.engineVersion,
      roundingRule: parts.result.roundingRule },
  }), 'utf8').digest('hex');
}

export class FiscalPreviewService {
  constructor(private readonly deps: FiscalPreviewDependencies) {
    if (!deps?.context || !deps.resolver || typeof deps.codes !== 'function' || typeof deps.clock?.now !== 'function') {
      throw new TypeError('FiscalPreviewService: informe contexto, resolvedor, tabelas de códigos e relógio injetado.');
    }
  }

  /** Quanto o cliente paga por este documento, com os valores combinados do rascunho. Nada é gravado. */
  async composePrice(scope: FiscalPreviewScope, request: Omit<FiscalPreviewRequest, 'price'>, options: { mode: PriceTaxMode; knownAt?: Date; always?: boolean }): Promise<{ price: PriceComposition; knownAt: Date }> {
    const { input, engine, knownAt } = await this.assemble(scope, request, options);
    try {
      return { price: await composePrice(input, engine, { mode: options.mode, otherOnTop: 'soma', always: options.always ?? false }), knownAt };
    } catch (error) {
      throw translate(error);
    }
  }

  /** Lê empresa, perfil e regra e monta o que o motor precisa (uma montagem só para a prévia, a nota e o preço). */
  private async assemble(scope: FiscalPreviewScope, request: FiscalPreviewRequest, options: { knownAt?: Date }) {
    const now = this.deps.clock.now();
    const knownAt = options.knownAt ?? now;
    if (!(knownAt instanceof Date) || Number.isNaN(knownAt.getTime())) throw new TaxRuleError('TAX_KNOWN_AT_INVALID');
    if (knownAt.getTime() > now.getTime()) throw new TaxRuleError('TAX_KNOWN_AT_IN_FUTURE');
    if (!isPreviewDocumentModel(request.model)) {
      throw new FiscalPreviewError('FISCAL_PREVIEW_MODEL_WITHOUT_ENGINE', 'O cálculo de impostos deste modelo ainda não está ligado no DZ23 '
        + '(só NF-e, NFC-e e NFS-e por enquanto). Nada foi calculado.', { model: String(request.model) });
    }
    if (!isCalendarDate(request.factDate)) throw new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', 'Data do fato gerador inválida: use AAAA-MM-DD.');
    if (!(OPERATION_PURPOSES as readonly string[]).includes(request.purpose)) {
      throw new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', 'Finalidade inválida: normal, devolucao, complementar, ajuste ou remessa.');
    }
    const parsed = (copiesOriginalNote(request.purpose) ? returnCalculationDraftSchema : fiscalCalculationDraftSchema).safeParse(request.draft);
    if (!parsed.success) {
      throw new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', 'Dados fiscais da operação fora do formato: confira destinatário, itens e valores.',
        { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })) });
    }
    const draft: ReturnCalculationDraft = parsed.data;
    const establishmentId = request.establishmentId.toLowerCase();

    const establishment = await this.deps.context.establishment(scope, establishmentId);
    if (!establishment) {
      throw new FiscalPreviewError('FISCAL_ESTABLISHMENT_NOT_FOUND', 'Estabelecimento não encontrado nesta empresa. Confira em Configurações fiscais.');
    }
    const setup: TaxGap[] = [];
    if (!establishment.active) setup.push({ code: 'TAX_SETUP_MISSING', itemId: null, taxKind: null, message: 'O estabelecimento está inativo. Ative-o em Configurações fiscais ou emita por outro.' });
    if (!establishment.uf || !establishment.cityIbge) {
      setup.push({ code: 'TAX_SETUP_MISSING', itemId: null, taxKind: null, message: 'Complete a UF e o município (IBGE) do estabelecimento em Configurações fiscais.' });
    }
    if (setup.length > 0) throw refused(setup);

    const profile = await this.deps.context.profileAt(scope, establishmentId, request.factDate, knownAt);
    const operation = await this.deps.context.operationRuleAt(scope, draft.operationRuleId, request.factDate, knownAt);

    const input: TaxCalculationInput = {
      documentType: engineDocumentType(request.model),
      purpose: request.purpose,
      factDate: request.factDate,
      knownAt,
      emitter: { establishmentId, uf: establishment.uf!, cityIbge: establishment.cityIbge!, profile },
      recipient: { ...draft.recipient, uf: draft.recipient.kind === 'exterior' ? 'EX' : draft.recipient.uf },
      operation,
      header: {
        freightCents: draft.header.freightCents, insuranceCents: draft.header.insuranceCents, otherCents: draft.header.otherCents,
        discountCents: draft.header.discountCents,
        ...(draft.header.serviceCityIbge !== undefined ? { serviceCityIbge: draft.header.serviceCityIbge } : {}),
        ...(draft.header.withholding ? { withholding: draft.header.withholding } : {}),
      },
      items: draft.items.map(({ selectiveTaxTrigger: _trigger, originalIbsCbs, originalTaxes, composedPrice, originalGrossCents, originalDiscountCents, originalOnTop, ...item }) => ({
        ...item, ...(composedPrice ? { composedPrice } : {}), ...(originalGrossCents === undefined ? {} : { originalGrossCents }), ...(originalDiscountCents === undefined ? {} : { originalDiscountCents }), ...(originalOnTop === undefined ? {} : { originalOnTop: originalOnTop as NonNullable<TaxCalculationInput['items'][number]['originalOnTop']> }), ...(originalIbsCbs === undefined ? {} : { originalIbsCbs: originalIbsCbs as OriginalIbsCbs | null }),
        ...(originalTaxes === undefined ? {} : { originalTaxes: originalTaxes as OriginalTaxes | null }) })),
    };
    const triggers = Object.fromEntries(draft.items.map((item) => [item.itemId, item.selectiveTaxTrigger]));
    const originalFactDate = draft.originalFactDate ?? null;

    // Registro do que decidiu: regras devolvidas pelo resolvedor e linhas da TIPI consultadas.
    const seen = new Map<string, TaxRule>();
    const tables = new Map<string, { source: string; sourceVersion: string }>();
    const bound = bindTaxRuleResolver(this.deps.resolver, { ...scope, establishmentId });
    // P257: a venda confirmada responde pela base do ICMS com que foi confirmada.
    const saleBase = request.price?.recorded ? confirmedIcmsBase(bound, { ...request.price.recorded, companyId: scope.companyId }) : null;
    const resolve: BoundTaxRuleResolve = async (query) => {
      const outcome = await (saleBase?.resolve ?? bound)(query);
      if (outcome.ok) seen.set(`${outcome.rule.id}@${outcome.rule.version}`, outcome.rule);
      return outcome;
    };
    const lookup = this.deps.codes(scope.tenantId);
    const codes: FiscalCodeLookup = async (type, value, date) => {
      const status = await lookup(type, value, date);
      if (status.status === 'valid' && type === 'tipi') tables.set(`tipi:${value}:${status.validFrom}`, { source: status.source, sourceVersion: status.sourceVersion });
      return status;
    };

    const engine = fiscalEngineDependencies({ resolve, codes }, { selectiveTaxTrigger: (itemId) => triggers[itemId] === true, originalFactDate });
    return { knownAt, establishmentId, operation, input, triggers, originalFactDate, seen, tables, engine, saleBase };
  }

  /** Calcula a prévia (nada é gravado). `knownAt` padrão: o relógio injetado. */
  async preview(scope: FiscalPreviewScope, request: FiscalPreviewRequest, options: { knownAt?: Date } = {}): Promise<FiscalPreview> {
    const assembled = await this.assemble(scope, request, options);
    const { knownAt, establishmentId, operation, triggers, originalFactDate, seen, tables, engine, saleBase } = assembled;
    let { input } = assembled;
    let composition: ComposedAmounts | undefined;
    let result: TaxCalculationResult;
    try {
      if (request.price) {
        const { mode, recorded } = request.price;
        const compose = async () => {
          const price = await composePrice(assembled.input, engine, { mode, otherOnTop: 'soma', always: recorded !== undefined });
          if (price.kind !== 'composta') return undefined;
          if (recorded) assertSameAsRecorded(recorded, price.value, assembled.input.items.map((item) => item.itemId));
          return price.value;
        };
        try {
          composition = await compose();
        } catch (error) {
          if (!saleBase || recorded?.confirmed || !isStale(error)) throw error;
          // Venda gravada sem dizer a base: vale a outra só se ela dá, em centavos, o que foi confirmado.
          saleBase.tryOther();
          composition = await compose().catch((second: unknown) => { throw isStale(second) ? error : second; });
        }
        const barred = saleBase?.barredBy();
        if (barred) throw barredBase(barred);
        if (composition) input = withComposedPrice(input, composition);
      }
      result = await calculateTaxes(input, engine);
      if (composition && payableOf(result.totals) !== composition.payableCents) throw new PriceCompositionError('PRICE_COMPOSITION_ENGINE_INVALID');
    } catch (error) {
      throw translate(error);
    }
    const combination = unsupportedCombinationGaps(result);
    if (combination.length > 0) throw refused(combination);

    const contrary = saleBase?.warnedBy();
    const operationRef = `operacao:${operation.id}`;
    const sourceOf = (ruleId: string, version: number, taxKind?: string): RuleSourceView => {
      const rule = seen.get(`${ruleId}@${version}`);
      if (rule) return sourceOfRule(rule);
      if (ruleId === operationRef) {
        const act = `Regra de operação "${operation.name}" v${operation.version} (configuração da empresa)`;
        return { kind: 'regra_operacao', status: 'configurada_empresa', act, article: null, url: null, documentSha256: null,
          validatedBy: operation.validatedBy, label: act };
      }
      const table = tables.get(ruleId);
      if (table) {
        const [, ncm, validFrom] = ruleId.split(':');
        const article = `NCM ${ncm}, linha vigente desde ${validFrom} (${table.sourceVersion})`;
        return { kind: 'tabela_oficial', status: 'tabela_oficial', act: table.source, article, url: null, documentSha256: null, validatedBy: null,
          label: labelOf(table.source, article) };
      }
      const original = originalNoteSource(ruleId, taxKind);
      if (original) return original;
      return { kind: 'desconhecida', status: 'desconhecida', act: ruleId, article: null, url: null, documentSha256: null, validatedBy: null, label: ruleId };
    };

    const rules = result.rules.map((rule) => ({ id: rule.id, version: rule.version, source: sourceOf(rule.id, rule.version) }));
    const items = result.items.map((item) => ({
      itemId: item.itemId,
      cfop: item.cfop,
      taxes: item.taxes.map((line) => ({ ...line, rule: `${line.ruleId}@v${line.ruleVersion}`, source: sourceOf(line.ruleId, line.ruleVersion, line.taxKind) })),
      warnings: [...item.warnings],
    }));
    return {
      previewHash: fiscalPreviewHash({ establishmentId, model: request.model, input, reform: { triggers, originalFactDate }, result }),
      establishmentId,
      model: request.model,
      purpose: request.purpose,
      factDate: request.factDate,
      knownAt: knownAt.toISOString(),
      input,
      result,
      ...(composition ? { composition } : {}),
      items,
      rules,
      warnings: [...result.warnings, ...pendingWarnings(result, rules), ...(contrary ? [contraryGuidance(contrary)] : []), ...exceptionWarnings(result.rules.map((rule) => seen.get(`${rule.id}@${rule.version}`)))],
    };
  }
}
