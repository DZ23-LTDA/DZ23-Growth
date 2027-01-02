/**
 * F4-E4: a nota ORIGINAL da devolução/complementar, com os itens como foram faturados.
 *
 * - Emitida pelo DZ23: o snapshot do cálculo (C1) guarda só o hash do insumo, então os itens (NCM, quantidade, preço,
 *   desconto) são relidos da operação de origem pelo MESMO leitor e rascunho da H1 (`buildOriginDraft`) e conferidos contra
 *   o snapshot da nota autorizada: item a item, o valor bruto tem de bater (senão 409 FISCAL_RETURN_ORIGINAL_CHANGED —
 *   nunca devolução de item que não foi faturado). Emissão avulsa (origem manual) não guarda os itens fora do pedido: 409
 *   FISCAL_RETURN_SOURCE_UNAVAILABLE.
 * - Recebida (F1): a linha recebida (autorizada, NF-e) e o XML completo guardado (G1), lidos pela porta
 *   `ReceivedReturnSource`; os itens saem do XML (`received-return-xml.ts`).
 */

import { FISCAL_MODEL_INFO } from '../../../../../shared/src/fiscal-document-models.js';
import { multiplyQuantity } from '../../../../../shared/src/money.js';
import { buildOriginDraft, originPayloadOf } from '../../origins/origin-composer.js';
import { originIdentificationParts } from '../../origins/origin-identification.js';
import { FiscalOriginError, isSalesOriginKind } from '../../origins/index.js';
import { composedUnitPrice } from '../../price-composition/composition-input.js';
import { REFORM_TAX_KINDS, composedOfSnapshot, onTopOfSnapshot, reformOfSnapshot, taxesOfSnapshot } from './return-mirror.js';
import { receivedOriginalFromXml } from './received-return-xml.js';
import { FiscalReturnError, RETURNABLE_MODELS } from './return.types.js';

import type { FiscalIssuanceBackend } from '../../issuance/fiscal-document.repository.js';
import type { FiscalDocumentRow, FiscalOriginReader, FiscalScope } from '../../issuance/fiscal-document.types.js';
import type { OriginDraftDependencies } from '../../origins/origin-composer.js';
import type { TaxCalculationRepository } from '../../tax-engine/calculation.repository.js';
import type { OriginFiscalPayload } from '../../origins/origin.types.js';
import type { ReturnIdentity, ReturnOriginal, ReturnableModel } from './return.types.js';

/** Por que cada modelo NÃO tem devolução/complementar pelo DZ23 (a tela mostra). */
const NOT_RETURNABLE: Readonly<Record<string, string>> = {
  nfse: 'NFS-e não tem nota de devolução: cancele a nota no prazo da prefeitura ou emita outra.',
  nfse_nacional: 'NFS-e não tem nota de devolução: cancele a nota no prazo do Emissor Nacional ou emita outra.',
  cte: 'CT-e não tem devolução: use cancelamento, carta de correção ou CT-e de anulação/substituição.',
  cteos: 'CT-e OS não tem devolução: use cancelamento, carta de correção ou CT-e de anulação/substituição.',
  cte_simplificado: 'CT-e Simplificado não tem devolução: use cancelamento ou carta de correção.',
  mdfe: 'MDF-e não tem devolução: cancele ou encerre o manifesto.',
  dce: 'DC-e não tem devolução: cancele a declaração.',
  nfcom: 'NFCom: devolução e complementar ainda não estão ligadas no DZ23.',
  nfgas: 'NFGás: devolução e complementar ainda não estão ligadas no DZ23.',
};

export function notReturnableReason(model: string): string {
  return NOT_RETURNABLE[model] ?? `${FISCAL_MODEL_INFO[model as keyof typeof FISCAL_MODEL_INFO]?.label ?? model} não tem devolução pelo DZ23.`;
}

export const isReturnableModel = (model: string): model is ReturnableModel => (RETURNABLE_MODELS as readonly string[]).includes(model);

/** Confere a nota que se quer devolver/complementar: autorizada, finalidade normal, modelo com devolução. */
export function assertOriginalDocument(row: FiscalDocumentRow): void {
  if (!isReturnableModel(row.type)) throw new FiscalReturnError('FISCAL_RETURN_NOT_AVAILABLE', notReturnableReason(row.type), { model: row.type });
  if (row.purpose !== 'normal') {
    throw new FiscalReturnError('FISCAL_RETURN_NOT_AVAILABLE', 'Esta nota já é de devolução ou complementar: não se devolve nem se complementa de novo.', { purpose: row.purpose });
  }
  if (row.status !== 'autorizada' || row.accessKey === null) throw new FiscalReturnError('FISCAL_RETURN_NOT_AUTHORIZED', undefined, { status: row.status });
}

export interface EmittedReturnOriginals {
  /** `owner` = "só os seus" (dono da operação de origem); nota de outra pessoa → 404. */
  load(tx: unknown, scope: FiscalScope, documentId: string, owner?: string): Promise<{ row: FiscalDocumentRow; original: ReturnOriginal }>;
}

const onTopOf = (item: Parameters<typeof onTopOfSnapshot>[0] | undefined) => {
  const onTop = item ? onTopOfSnapshot(item) : {};
  return Object.keys(onTop).length > 0 ? { onTop } : {};
};

export function emittedReturnOriginals(deps: {
  documents: FiscalIssuanceBackend<unknown>;
  origins: FiscalOriginReader;
  drafts: OriginDraftDependencies;
  calculations: Pick<TaxCalculationRepository<unknown>, 'get'>;
}): EmittedReturnOriginals {
  return {
    async load(tx, scope, documentId, owner) {
      const row = await deps.documents.repository.findById(tx, scope, documentId, owner);
      if (!row) throw new FiscalReturnError('FISCAL_RETURN_ORIGINAL_NOT_FOUND');
      assertOriginalDocument(row);
      if (!isSalesOriginKind(row.origin.kind)) throw new FiscalReturnError('FISCAL_RETURN_SOURCE_UNAVAILABLE', undefined, { originKind: row.origin.kind });
      let draft;
      let snapshot;
      try {
        snapshot = await deps.origins.read(tx, scope, row.origin, { actorId: row.originOwnerId });
        draft = await buildOriginDraft(deps.drafts, scope, snapshot, row.type, row.establishmentId, tx);
      } catch (error) {
        if (error instanceof FiscalOriginError) {
          throw new FiscalReturnError('FISCAL_RETURN_ORIGINAL_CHANGED', undefined, { originCode: error.code });
        }
        throw error;
      }
      const calculation = await deps.calculations.get(tx, scope, row.calculationId);
      const invoiced = new Map((calculation?.result.items ?? []).map((item) => [item.itemId, item.grossCents]));
      const calculated = new Map((calculation?.result.items ?? []).map((item) => [item.itemId, item]));
      // R27-JAN: a classificação de CBS e IBS é a do item ou, sem ela, a da regra de operação da venda (a mesma escolha do motor).
      const reform = [...calculated.values()].some((item) => item.taxes.some((line) => (REFORM_TAX_KINDS as readonly string[]).includes(line.taxKind)));
      const saleRule = reform && draft.items.some((item) => item.cclasstrib === null)
        ? (await deps.drafts.operationRules(scope, row.factDate, tx)).find((rule) => rule.id === draft.operationRuleId) : undefined;
      const reformOf = (item: (typeof draft.items)[number]) => {
        const source = calculated.get(item.itemId);
        return source ? reformOfSnapshot(source, item.discountCents, item.cclasstrib ?? saleRule?.ibsCbs.cclasstrib ?? null) : null;
      };
      const price = originPayloadOf(snapshot).price;
      const recorded = new Map((price?.recorded?.lines ?? []).map((line) => [line.itemId, line]));
      // R27-B6: preço que já tem CBS e IBS dentro: a nota saiu com as partes da composição, não com as combinadas. O desconto é o que falta para o líquido.
      const composedOf = (itemId: string) => {
        const source = calculated.get(itemId);
        const line = recorded.get(itemId);
        return price && source && line ? { ...composedOfSnapshot(source, line.netCents), recordedCents: line.payableCents } : null;
      };
      const priced = new Map(draft.items.map((item) => [item.itemId, composedOf(item.itemId)]));
      const items = draft.items.map((agreed) => {
        const composed = price?.mode === 'inclui' ? priced.get(agreed.itemId)?.parts : undefined;
        return composed ? { ...agreed, composed, unitCents: composedUnitPrice(composed.productCents, agreed.quantity).unitCents, discountCents: composed.discountCents } : { ...agreed, composed };
      }).map((item) => ({
        itemId: item.itemId, description: item.description, ncm: item.ncm, cest: item.cest, origin: item.origin, nbs: item.nbs, lc116: item.lc116,
        cclasstrib: item.cclasstrib, indOp: item.indOp, quantity: item.quantity, unitCents: item.unitCents, discountCents: item.discountCents,
        grossCents: item.composed?.productCents ?? multiplyQuantity(item.unitCents, item.quantity), ...(item.composed ? { composed: item.composed } : {}), ibsCbs: reformOf(item), taxes: taxesOfSnapshot(calculated.get(item.itemId) ?? { taxes: [] }),
        ...onTopOf(calculated.get(item.itemId)),
      }));
      const same = calculation !== null && invoiced.size === items.length && items.every((item) => invoiced.get(item.itemId) === item.grossCents
        && (!price || (priced.get(item.itemId)?.payableCents === priced.get(item.itemId)?.recordedCents && (item.composed?.discountCents ?? 0) >= 0)));
      if (!same) throw new FiscalReturnError('FISCAL_RETURN_ORIGINAL_CHANGED', undefined, { documentId: row.id });
      return {
        row,
        original: {
          source: 'emitida', documentId: row.id, receivedId: null, model: row.type as ReturnableModel, accessKey: row.accessKey!,
          establishmentId: row.establishmentId, factDate: row.factDate, ownerUserId: row.originOwnerId, recipientPartyId: row.recipientPartyId,
          recipient: { ...draft.recipient }, counterpart: null,
          // Com o preço composto, frete e despesas já estão nas partes de cada linha.
          header: price?.mode === 'inclui' ? { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 } : { freightCents: draft.header.freightCents,
            insuranceCents: draft.header.insuranceCents, otherCents: draft.header.otherCents, discountCents: draft.header.discountCents },
          items, ...(price ? { priceMode: price.mode } : {}),
          identity: emittedIdentity(originPayloadOf(snapshot), new Set(items.map((item) => item.itemId))),
        },
      };
    },
  };
}

/**
 * ONB-T18: a identificação da venda original (cliente, catálogo e parcelas) para o documento da devolução/complementar — a
 * mesma que a emissão da venda levou (`originIdentificationParts`), só dos itens da nota.
 */
function emittedIdentity(payload: OriginFiscalPayload, itemIds: ReadonlySet<string>): ReturnIdentity {
  const parts = originIdentificationParts('venda', payload);
  // A autorização da maquininha é da venda: o complemento é outro valor, cobrado depois.
  return { destinatario: parts.destinatario, itens: parts.itens.filter((item) => itemIds.has(item.itemId)), pagamentos: parts.pagamentos.map(({ integracao: _integracao, ...payment }) => payment) };
}

/** A nota recebida (F1) e o XML completo guardado (G1); `xml: null` = ainda sem XML completo. */
export interface ReceivedReturnRecord {
  receivedId: string;
  model: string;
  accessKey: string;
  providerStatus: string;
  establishmentId: string;
  xml: Uint8Array | null;
}

export interface ReceivedReturnSource {
  load(scope: FiscalScope, receivedId: string): Promise<ReceivedReturnRecord | null>;
}

export async function loadReceivedOriginal(source: ReceivedReturnSource | undefined, scope: FiscalScope, receivedId: string, ownerUserId: string): Promise<ReturnOriginal> {
  const record = source ? await source.load(scope, receivedId) : null;
  if (!record) throw new FiscalReturnError('FISCAL_RETURN_ORIGINAL_NOT_FOUND');
  if (record.model !== 'nfe') throw new FiscalReturnError('FISCAL_RETURN_NOT_AVAILABLE', notReturnableReason(record.model), { model: record.model });
  if (record.providerStatus !== 'autorizada') throw new FiscalReturnError('FISCAL_RETURN_NOT_AUTHORIZED', undefined, { status: record.providerStatus });
  if (record.xml === null) throw new FiscalReturnError('FISCAL_RETURN_RECEIVED_XML_MISSING');
  return receivedOriginalFromXml(record.xml, { receivedId: record.receivedId, accessKey: record.accessKey, establishmentId: record.establishmentId, ownerUserId });
}
