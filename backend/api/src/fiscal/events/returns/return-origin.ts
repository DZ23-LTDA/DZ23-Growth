/**
 * F4-E4: a devolução e a complementar entram na emissão da D4 como ORIGEM (`devolucao` / `complementar`, id = pedido) e o
 * documento ganha a referência à nota original — nada de rota de emissão paralela.
 *
 * - Leitor de origem: lê o pedido na transação da emissão e a situação da original naquele instante (cancelada depois da prévia → 409
 *   FISCAL_RETURN_NOT_AUTHORIZED); na devolução, TRAVA a nota original e confere de novo o saldo
 *   (soma das devoluções com nota viva + esta ≤ faturado; 409 FISCAL_RETURN_EXCEEDS_ORIGINAL), então duas devoluções
 *   concorrentes da mesma nota nunca passam do faturado. Monta `payload.fiscal` (o rascunho da C5) com as mesmas regras da
 *   prévia: mesmo insumo, mesmo `previewHash`.
 * - Compositor: o da emissão (C5) calcula; aqui se acrescenta ao corpo do provedor a IDENTIFICAÇÃO (ONB-T18: emitente do
 *   cadastro do estabelecimento; destinatário, itens e pagamentos da original congelada no pedido), a referência à chave original
 *   (`referencias`, NF-e grupo BA — NFref/refNFe, MOC 7.0 Anexo I), o sentido (`tipoOperacao`, tpNF: entrada/saída pelo
 *   CFOP) e, na devolução de compra, o fornecedor (`contraparte`).
 * - `withFiscalReturns(routing, backend, establishments)`: embrulha o despachante e o compositor da junção O4 (`fiscalIssuanceRouting`).
 */

import { allocateProportionally } from '../../../../../shared/src/money.js';
import { generatesFinancialEffect } from '../../issuance/financial-effects.js';
import { FiscalIssuanceError } from '../../issuance/fiscal-document.types.js';
import { payableOf } from '../../price-composition/composition-input.js';
import { identificationFor } from '../../origins/origin-identification.js';
import { assertOriginReach } from '../../origins/sale-origin.reader.js';
import { productionReleaseGates } from '../../release-gates/index.js';
import { reformCharges } from '../../tax-rules/index.js';
import { returnDifferenceTask, returnMoneyReference } from './held-return.js';
import { FiscalReturnError } from './return.types.js';
import { assertWithinInvoiced, buildComplementaryDraft, buildReturnDraft, directionOfCfop } from './return-rules.js';

import type { PriceTaxMode } from '../../../../../shared/src/price-tax.js';
import type { FiscalDocumentComposer, FiscalOriginReader, FiscalOriginSnapshot, FiscalReturnEffectsPort } from '../../issuance/fiscal-document.types.js';
import type { OriginDraftDependencies } from '../../origins/origin-composer.js';
import type { Dz23Identification } from '../../providers/translation/dz23-document.js';
import type { FinanceReturnPort, FiscalReturnBackend, ReturnIdentity, ReturnRequestRepository, ReturnRequestRow, ReturnedLine } from './return.types.js';

/** Cadastro do estabelecimento (A3) para o emitente da devolução/complementar (as mesmas peças da H1). */
export type ReturnEstablishments = Pick<OriginDraftDependencies, 'establishment'>;

const FISCAL_RETURN_ACTOR = 'sistema:devolucao-fiscal';
export const RETURN_ORIGIN_KINDS = ['devolucao', 'complementar'] as const;
export const isReturnOriginKind = (kind: string): kind is (typeof RETURN_ORIGIN_KINDS)[number] => (RETURN_ORIGIN_KINDS as readonly string[]).includes(kind);

/** Onde o snapshot da origem leva a referência (lido pelo compositor). */
interface ReturnPayloadInfo {
  accessKey: string;
  model: '55' | '65';
  counterpart: { document: string; name: string | null } | null;
  reason: string | null;
  /** ONB-T18: identificação da original congelada no pedido (`null` = pedido anterior: a tradução recusa com o motivo). */
  identity: ReturnIdentity | null;
  priceMode?: PriceTaxMode;
}

/**
 * O rascunho da C5 do pedido (devolução: com o saldo de AGORA; complementar: o complemento). Documento de antes da virada: a conta de
 * sempre; a partir dela, CBS e IBS copiados da original (R27-JAN; a data está no arquivo da trava). O que já é cobrança e se PIS e
 * COFINS ainda existem sai do catálogo de regras (`reform-calendar.ts`).
 */
export function draftOfRequest(request: Pick<ReturnRequestRow, 'kind' | 'original' | 'lines' | 'complement' | 'operationRuleId' | 'factDate'>, prior: ReturnedLine[]) {
  const startsOn = productionReleaseGates.startsOn;
  const mirror = request.factDate >= startsOn ? { beforeStart: !reformCharges(request.original.factDate), pisCofinsEnded: reformCharges(request.factDate) } : undefined;
  return request.kind === 'devolucao'
    ? buildReturnDraft(request.original, request.lines, prior, request.operationRuleId, mirror)
    : buildComplementaryDraft(request.original, request.complement!, request.operationRuleId, mirror);
}

export function fiscalReturnOriginReader(backend: FiscalReturnBackend<unknown>, base: FiscalOriginReader): FiscalOriginReader {
  return {
    async read(tx, scope, origin, actor): Promise<FiscalOriginSnapshot> {
      if (!isReturnOriginKind(origin.kind)) return base.read(tx, scope, origin, actor);
      const request = await backend.requests.findById(tx, scope, origin.id);
      if (!request || request.kind !== origin.kind) throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND');
      assertOriginReach(actor, request.ownerUserId, () => new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND'));
      const original = { documentId: request.originalDocumentId, receivedId: request.originalReceivedId };
      let prior: ReturnedLine[] = [];
      if (request.kind === 'devolucao') {
        await backend.requests.lockOriginal(tx, scope, original);
        if ((await backend.requests.findHold(tx, scope, request.id))?.undone) throw new FiscalReturnError('FISCAL_RETURN_HOLD_UNDONE');
        prior = await backend.requests.liveReturnedLines(tx, scope, original, request.id);
        assertWithinInvoiced(request.original, request.lines, prior);
      }
      const status = await backend.requests.originalStatus(tx, scope, original);
      if (status !== 'autorizada') throw new FiscalReturnError('FISCAL_RETURN_NOT_AUTHORIZED', undefined, { status });
      const info: ReturnPayloadInfo = {
        accessKey: request.originalAccessKey, model: request.original.model === 'nfce' ? '65' : '55', counterpart: request.original.counterpart,
        reason: request.complement?.reason ?? null, identity: request.original.identity ?? null,
        ...(request.original.priceMode ? { priceMode: request.original.priceMode } : {}),
      };
      return {
        kind: request.kind, id: request.id, ownerUserId: request.ownerUserId, factDate: request.factDate,
        recipientPartyId: request.original.recipientPartyId, referencedDocumentId: request.originalDocumentId,
        payload: { fiscal: draftOfRequest(request, prior), retorno: info },
      };
    },
  };
}

export function fiscalReturnComposer(base: FiscalDocumentComposer, establishments: ReturnEstablishments): FiscalDocumentComposer {
  return {
    // FIX-O15: a leitura do emissor fora da transação (CT-e, MDF-e, DC-e) passa direto para o compositor de baixo.
    ...(base.preflight ? { preflight: (scope, input) => base.preflight!(scope, input) } : {}),
    async compose(tx, input) {
      const composition = await base.compose(tx, input);
      if (!isReturnOriginKind(input.origin.kind)) return composition;
      const info = (input.origin.payload as { retorno?: ReturnPayloadInfo }).retorno;
      if (!info) throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND');
      const items = (composition.document as { itens?: Array<{ cfop?: string | null }> }).itens ?? [];
      const direction = directionOfCfop(items[0]?.cfop ?? null);
      let identificacao: Dz23Identification | undefined;
      if (info.identity) {
        const establishment = await establishments.establishment(input.scope, input.establishmentId, tx);
        if (!establishment) throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');
        // A cobrança do complemento nasce desta nota: as formas são as da venda, no valor dela. A devolução não tem pagamento.
        const { payableCents, documentCents } = composition.totals;
        const amounts = info.identity.pagamentos.map((payment) => payment.valorCents);
        const shares = input.origin.kind === 'complementar' && amounts.some((amount) => amount > 0) ? allocateProportionally(payableCents ?? documentCents, amounts) : amounts;
        const pagamentos = info.identity.pagamentos.map((payment, index) => ({ ...payment, valorCents: shares[index]! }));
        identificacao = identificationFor({ presenca: 'nao_presencial', ...info.identity, pagamentos, informacoesAdicionais: null }, establishment, input.knownAt);
      }
      return {
        ...composition,
        ...(info.priceMode ? { priceMode: info.priceMode } : {}),
        document: {
          ...composition.document,
          ...(identificacao ? { identificacao } : {}),
          referencias: [{ chaveAcesso: info.accessKey, modelo: info.model }],
          tipoOperacao: direction ?? 'saida',
          ...(info.counterpart ? { contraparte: { documento: info.counterpart.document, nome: info.counterpart.name } } : {}),
          ...(info.reason ? { motivoComplemento: info.reason } : {}),
        },
      };
    },
  };
}

/** Junção O4: as peças da emissão v2 com a devolução e a complementar ligadas. */
export function withFiscalReturns<T extends { origins: FiscalOriginReader; composer: FiscalDocumentComposer }>(routing: T, backend: FiscalReturnBackend<unknown>,
  establishments: ReturnEstablishments): T {
  return { ...routing, origins: fiscalReturnOriginReader(backend, routing.origins), composer: fiscalReturnComposer(routing.composer, establishments) };
}

/**
 * ADR-0006 §2.4: a devolução de VENDA autorizada avisa a F3 (H4: abatimento ou crédito do cliente, `FinanceReturnService`).
 * Devolução de compra (nota recebida, sem nota original do DZ23) não é crédito de cliente: não chama a F3 (o lado do
 * fornecedor fica com a pessoa, na conta a pagar da nota recebida). Ruling R-F4-18 (`generatesFinancialEffect`): nota de
 * HOMOLOGAÇÃO nunca mexe no financeiro; simulação e produção abatem.
 *
 * Devolução que foi guardada: o dinheiro já entrou, então nada é lançado; valor diferente vira tarefa, e a tarefa da nota pendente se conclui. O que a
 * pessoa disse que já tinha acertado por fora nunca entra (`settledByHandCents` do pedido).
 */
export function returnFinanceEffects(finance: Pick<FinanceReturnPort<unknown>, 'recordReturn'>,
  requests: Pick<ReturnRequestRepository<unknown>, 'findById' | 'findHold' | 'hasCancelledNote' | 'openTask' | 'closeTask'>): FiscalReturnEffectsPort {
  return {
    async onReturnAuthorized(tx, scope, document, taxes) {
      if (document.origin.kind !== 'devolucao' || document.referencedDocumentId === null) return;
      const request = await requests.findById(tx, scope, document.origin.id);
      const guarded = request ? await requests.findHold(tx, scope, request.id) : null;
      if (guarded) await requests.closeTask(tx, scope, FISCAL_RETURN_ACTOR, guarded.taskId);
      if (!generatesFinancialEffect(document.environment)) return;
      const amountCents = payableOf(document.totals);
      const { hold } = request ? await returnMoneyReference(requests, tx, scope, request.id, document.id) : { hold: null };
      if (request && hold) {
        if (hold.amountCents !== amountCents) await requests.openTask(tx, scope, FISCAL_RETURN_ACTOR, returnDifferenceTask(scope, request, document.id, hold.amountCents, amountCents));
        return;
      }
      const settledCents = Math.min(request?.settledByHandCents ?? 0, amountCents);
      await finance.recordReturn(tx, scope, {
        fiscalDocumentId: document.id, originalDocumentId: document.referencedDocumentId, amountCents, factDate: document.factDate, ...(settledCents > 0 ? { settledCents } : {}),
        ...(taxes && taxes.cbsIbsCents + taxes.otherOnTopCents > 0 ? { taxes } : {}),
      });
    },
  };
}
