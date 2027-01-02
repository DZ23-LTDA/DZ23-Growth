/**
 * F4-C5: compositor do documento fiscal — a porta `FiscalDocumentComposer` que a D4 deixou (antes: 409
 * FISCAL_ENGINE_NOT_READY). Liga o motor (C3 + C4, pela prévia da C5) ao documento: resolve estabelecimento, perfil e
 * regra de operação na data do fato, calcula, devolve o `previewHash` da MESMA prévia que a tela mostrou, o snapshot do
 * cálculo (C1) e o corpo do provedor (centavos e ppm; a conversão para decimal é do adaptador, na fronteira).
 *
 * - Os dados fiscais da operação (regra de operação, destinatário, itens com NCM/serviço, cClassTrib e o fato gerador do
 *   IS) vêm da origem, em `payload.fiscal` (mesmo formato do corpo da prévia, `fiscalCalculationDraftSchema`). A venda,
 *   o contrato e o PDV montam esse bloco no leitor de origem deles (H1); a emissão manual manda o bloco no pedido.
 * - Sem o bloco: 422 FISCAL_CALCULATION_DRAFT_MISSING com o que falta. Modelo sem cálculo ligado (CT-e, NFCom, NFGas…):
 *   409 FISCAL_ENGINE_NOT_READY (as tarefas M* ligam). Nunca imposto inventado.
 * - Não mexe na máquina de estados nem no repositório da D4: só implementa a porta.
 */

import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { DZ23_FISCAL_DOCUMENT_FORMAT } from '../providers/translation/dz23-document.js';
import { TAX_KINDS } from '../tax-rules/tax-rule.types.js';
import { taxCalculationId, taxInputSha256 } from '../tax-engine/calculation.repository.js';
import { FISCAL_ENGINE_VERSION } from '../tax-engine/calculation.types.js';
import { FiscalPreviewError, fiscalCalculationDraftSchema, isPreviewDocumentModel, returnCalculationDraftSchema } from '../tax-engine/preview.service.js';
import { multiplyQuantity, sumCents } from '../../../../shared/src/money.js';
import { composedUnitPrice } from '../price-composition/composition-input.js';
import { FiscalIssuanceError } from './fiscal-document.types.js';

import type { ComposedItemPrice, ItemTaxLineDetail } from '../tax-engine/calculation.types.js';
import type { Dz23TaxLineDetail } from '../providers/translation/dz23-document.js';
import type { DocumentPrice, FiscalPreview, FiscalPreviewService } from '../tax-engine/preview.service.js';
import type { TaxCalculationSnapshotInput } from '../tax-engine/calculation.repository.js';
import type { FiscalDocumentComposer, FiscalDocumentComposition, FiscalOriginSnapshot } from './fiscal-document.types.js';

/** Formato do documento interno (tipos e tradutores em `providers/translation/dz23-document.ts`). */
export const FISCAL_PROVIDER_DOCUMENT_FORMAT = DZ23_FISCAL_DOCUMENT_FORMAT;

export interface TaxComposerOptions {
  /** Onde a origem leva os dados fiscais. Padrão: `origin.payload.fiscal`. */
  draftOf?: (origin: FiscalOriginSnapshot) => unknown;
}

const defaultDraftOf = (origin: FiscalOriginSnapshot): unknown => (origin.payload as { fiscal?: unknown }).fiscal;

/** Snapshot do cálculo (C1): o insumo inteiro e o resultado; total = soma das linhas de todos os itens. */
export function calculationSnapshotOf(preview: FiscalPreview, scope: { tenantId: string; companyId: string }, actorId: string): TaxCalculationSnapshotInput {
  const discounts = new Map(preview.input.items.map((item) => [item.itemId, item.composedPrice?.discountCents ?? item.discountCents]));
  const totalCents = preview.result.items.reduce((sum, item) => sum + item.taxes.reduce((lines, line) => lines + line.amountCents, 0), 0);
  return {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    establishmentId: preview.establishmentId,
    input: preview.input,
    factDate: preview.factDate,
    knownAt: preview.input.knownAt,
    engineVersion: preview.result.engineVersion,
    roundingRule: preview.result.roundingRule,
    rules: preview.result.rules,
    result: {
      // O desconto da linha vai junto: a nova tentativa compara o que foi vendido e por quanto.
      items: preview.result.items.map((item) => ({ ...item, discountCents: discounts.get(item.itemId) ?? 0 })),
      totals: preview.result.totals,
      warnings: preview.result.warnings,
      previewHash: preview.previewHash,
      model: preview.model,
    },
    totalCents,
    createdBy: actorId,
  };
}

/** A nota cobra CBS e IBS de empresa do Simples que paga os dois por fora: só então ela declara a opção (NT 2026.005, 2.1). */
function declaresOutsideGuide({ input, result }: FiscalPreview): boolean {
  return input.emitter.profile.ibsCbsRegime === 'simples_hibrido'
    && result.items.some((item) => item.taxes.some((line) => (line.taxKind === 'cbs' || line.taxKind === 'ibs_uf' || line.taxKind === 'ibs_mun') && !line.informative));
}

/**
 * Corpo do documento para o adaptador do provedor (centavos e ppm; nada de decimal aqui). Os tradutores por emissor ×
 * modelo (`providers/*\/translate`) leem este formato; a identificação (emitente, destinatário, itens, pagamentos) vem da
 * origem (`origins/origin-identification.ts`).
 *  - `calculoId`: o id do snapshot do cálculo que a emissão grava (mesma fórmula do repositório da C1; ONB-015);
 *  - `operacao.impostos`: a configuração da regra de operação (C2) para os grupos sem linha de imposto (CST/CSOSN sem ICMS,
 *    PIS/COFINS não tributados);
 *  - `itens[].reforma`: CST e cClassTrib do IBS/CBS que o motor usou (a do item ou, sem ela, a da regra de operação — a
 *    mesma escolha de `tax-engine/reform-extension.ts`; o CST é o prefixo de 3 dígitos da cClassTrib);
 *  - `estabelecimento.tpRegimeIbsCbs`: só na nota que cobra CBS e IBS de empresa do Simples que paga por fora da guia única;
 *  - R27: `totais.aPagarCents`, `itens[].totalItemCents`, `tributosExtintos` e `motorCalculo` só aparecem quando o motor os devolve; em
 *    2026 o documento é o mesmo de sempre.
 */
export function providerDocumentOf(preview: FiscalPreview, origin: FiscalOriginSnapshot, companyId: string): Record<string, unknown> {
  const { input, result } = preview;
  const totals = Object.fromEntries(TAX_KINDS
    .filter((kind) => result.items.some((item) => item.taxes.some((line) => line.taxKind === kind)))
    .map((kind) => [kind, { baseCents: result.totals[kind].baseCents, valorCents: result.totals[kind].amountCents }]));
  const operation = input.operation;
  // R27-B6: com o preço composto, frete e despesas da nota são a soma das linhas, já sem CBS e IBS.
  const header = (pick: (parts: ComposedItemPrice) => number, agreed: number) => (input.items[0]?.composedPrice ? sumCents(input.items.map((item) => pick(item.composedPrice!))) : agreed);
  return {
    formato: FISCAL_PROVIDER_DOCUMENT_FORMAT,
    modelo: preview.model,
    finalidade: preview.purpose,
    dataFato: preview.factDate,
    previewHash: preview.previewHash,
    calculoId: taxCalculationId(companyId, taxInputSha256(input), input.knownAt),
    origem: { tipo: origin.kind, id: origin.id },
    documentoReferenciadoId: origin.referencedDocumentId,
    estabelecimento: { id: input.emitter.establishmentId, uf: input.emitter.uf, municipioIbge: input.emitter.cityIbge,
      regime: input.emitter.profile.regime, crt: input.emitter.profile.crt,
      ...(declaresOutsideGuide(preview) ? { tpRegimeIbsCbs: '1' as const } : {}) },
    destinatario: { parteId: origin.recipientPartyId, tipo: input.recipient.kind, uf: input.recipient.uf, municipioIbge: input.recipient.cityIbge,
      contribuinteIcms: input.recipient.icmsTaxpayer, consumidorFinal: input.recipient.finalConsumer },
    operacao: { id: operation.id, versao: operation.version, nome: operation.name, cBenef: operation.icms.cBenef,
      codigoTributacaoMunicipal: operation.iss.municipalTaxCode,
      impostos: {
        icms: { cst: operation.icms.cst, csosn: operation.icms.csosn, reducaoBasePpm: operation.icms.baseReductionPpm },
        // ONB-T13: o cEnq vai também aqui para o IPI sem destaque (CST 51-55, grupo IPINT, sem linha do motor).
        ipi: { cst: operation.ipi.cst, ...(operation.ipi.cEnq ? { cEnq: operation.ipi.cEnq } : {}) },
        pisCofins: { cst: operation.pisCofins.cst },
        ibsCbs: { cst: operation.ibsCbs.cstIbsCbs, cClassTrib: operation.ibsCbs.cclasstrib },
      } },
    cabecalho: { freteCents: header((item) => item.freightCents, input.header.freightCents), seguroCents: header((item) => item.insuranceCents, input.header.insuranceCents),
      outrasCents: header((item) => item.otherCents, input.header.otherCents), descontoCents: header(() => 0, input.header.discountCents), municipioIssIbge: input.header.serviceCityIbge ?? null },
    itens: result.items.map((item) => {
      const source = input.items.find((entry) => entry.itemId === item.itemId)!;
      // R27-JAN: o MEI não informa IBSCBS (NT 2026.005) e original sem CBS e IBS não tem o que copiar (NT 2025.002, UB12-10, exceção 1).
      const original = source.originalIbsCbs;
      const withoutGroup = original !== undefined && (input.emitter.profile.crt === '4' || original?.lines.length === 0);
      const classification = withoutGroup ? null : source.cclasstrib ?? operation.ibsCbs.cclasstrib ?? null;
      const composed = source.composedPrice;
      // Preço × quantidade não dá o valor da linha (preço composto ou parte de uma devolução): o unitário vai com casas decimais.
      const exact = !composed && multiplyQuantity(source.unitCents, source.quantity) === item.grossCents;
      const unit = exact ? { unitCents: source.unitCents } : composedUnitPrice(item.grossCents, source.quantity);
      return {
        itemId: item.itemId, descricao: source.description, ncm: source.ncm, cest: source.cest, origem: source.origin, nbs: source.nbs,
        lc116: source.lc116, cclasstrib: source.cclasstrib, indOp: source.indOp, quantidade: source.quantity, valorUnitarioCents: unit.unitCents,
        ...(unit.unitDec === undefined ? {} : { valorUnitarioDec: unit.unitDec }), ...(composed && composed.adjusted.length > 0 ? { ajusteCentavo: [...composed.adjusted] } : {}),
        valorBrutoCents: item.grossCents, descontoCents: composed?.discountCents ?? source.discountCents, cfop: item.cfop,
        rateio: { freteCents: item.allocated.freightCents, seguroCents: item.allocated.insuranceCents, outrasCents: item.allocated.otherCents,
          descontoCents: item.allocated.discountCents },
        impostos: item.taxes.map((line) => ({ tipo: line.taxKind, cst: line.cst, baseCents: line.baseCents, aliquotaPpm: line.ratePpm,
          valorCents: line.amountCents, informativo: line.informative, retido: line.withheld, regra: `${line.ruleId}@v${line.ruleVersion}`,
          ...(line.detail ? { detalhe: dz23TaxLineDetailOf(line.detail) } : {}) })),
        reforma: classification ? { cst: classification.slice(0, 3), cClassTrib: classification } : null,
        ...(item.payableCents !== undefined ? { totalItemCents: item.payableCents } : {}),
      };
    }),
    totais: { produtosCents: result.totals.productsCents, documentoCents: result.totals.documentCents, retidoCents: result.totals.withheldCents,
      liquidoEsperadoCents: result.totals.expectedNetCents, impostos: totals,
      ...(result.totals.payableCents !== undefined ? { aPagarCents: result.totals.payableCents } : {}) },
    ...(result.endedTaxes ? { tributosExtintos: [...result.endedTaxes] } : {}),
    ...(result.engineVersion !== FISCAL_ENGINE_VERSION ? { motorCalculo: result.engineVersion } : {}),
  };
}

/** Detalhe do leiaute da linha do motor nos nomes do documento do DZ23 (só os componentes presentes). */
export function dz23TaxLineDetailOf(detail: ItemTaxLineDetail): Dz23TaxLineDetail {
  const out: Dz23TaxLineDetail = {};
  if (detail.baseReductionPpm !== undefined) out.reducaoBasePpm = detail.baseReductionPpm;
  if (detail.interstateRatePpm !== undefined) out.aliquotaInterestadualPpm = detail.interstateRatePpm;
  if (detail.mvaPpm !== undefined) out.mvaPpm = detail.mvaPpm;
  if (detail.stBaseReductionPpm !== undefined) out.reducaoBaseStPpm = detail.stBaseReductionPpm;
  if (detail.nominalRatePpm !== undefined) out.aliquotaCheiaPpm = detail.nominalRatePpm;
  if (detail.rateReductionPpm !== undefined) out.reducaoAliquotaPpm = detail.rateReductionPpm;
  if (detail.legalFrameworkCode !== undefined) out.cEnq = detail.legalFrameworkCode;
  return out;
}

/** Preço gravado da venda, do ciclo ou do caixa (o leitor da origem, no servidor, é quem põe). Devolução e emissão manual não têm. */
export function originPriceOf(origin: Pick<FiscalOriginSnapshot, 'kind' | 'payload'>): { price?: DocumentPrice } {
  if (origin.kind !== 'venda' && origin.kind !== 'contrato_ciclo' && origin.kind !== 'pdv') return {};
  const price = (origin.payload.origin as { price?: DocumentPrice } | undefined)?.price;
  return price ? { price } : {};
}

/** Compositor ligado à prévia da C5 (a mesma conta que a tela mostrou). */
export function createTaxFiscalDocumentComposer(preview: Pick<FiscalPreviewService, 'preview'>, options: TaxComposerOptions = {}): FiscalDocumentComposer {
  const draftOf = options.draftOf ?? defaultDraftOf;
  return {
    async compose(_tx, input): Promise<FiscalDocumentComposition> {
      if (!isPreviewDocumentModel(input.type)) {
        const label = FISCAL_MODEL_INFO[input.type]?.label ?? input.type;
        throw new FiscalIssuanceError('FISCAL_ENGINE_NOT_READY', `O cálculo dos impostos de ${label} ainda não está ligado no DZ23 (chega com a tarefa do `
          + 'modelo). Nada foi enviado.', { type: input.type });
      }
      const raw = draftOf(input.origin);
      if (raw === undefined || raw === null) {
        throw new FiscalPreviewError('FISCAL_CALCULATION_DRAFT_MISSING', 'A operação de origem não trouxe os dados fiscais para calcular os impostos: '
          + 'regra de operação, destinatário (UF, município, contribuinte) e, por item, NCM ou serviço da LC 116. Abra a prévia, complete e emita de novo.',
          { origin: { kind: input.origin.kind, id: input.origin.id } });
      }
      // Só a devolução e a complementar, que o servidor monta, trazem CBS e IBS da nota original; de outra origem o campo é recusado.
      const fromOriginal = input.origin.kind === 'devolucao' || input.origin.kind === 'complementar';
      const parsed = (fromOriginal ? returnCalculationDraftSchema : fiscalCalculationDraftSchema).safeParse(raw);
      if (!parsed.success) {
        throw new FiscalPreviewError('TAX_CALCULATION_INPUT_INVALID', 'Os dados fiscais da operação de origem estão fora do formato. Abra a prévia de novo.',
          { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })) });
      }
      const result = await preview.preview(input.scope, {
        establishmentId: input.establishmentId, model: input.type, purpose: input.purpose, factDate: input.origin.factDate, draft: parsed.data,
        ...originPriceOf(input.origin),
      }, { knownAt: input.knownAt });
      return {
        previewHash: result.previewHash,
        ...(result.composition ? { priceMode: result.composition.mode } : {}),
        calculation: calculationSnapshotOf(result, input.scope, input.actorId),
        totals: { documentCents: result.result.totals.documentCents, withheldCents: result.result.totals.withheldCents,
          expectedNetCents: result.result.totals.expectedNetCents,
          ...(result.result.totals.payableCents !== undefined ? { payableCents: result.result.totals.payableCents } : {}) },
        document: providerDocumentOf(result, input.origin, input.scope.companyId),
        cityIbge: result.input.emitter.cityIbge,
      };
    },
  };
}
