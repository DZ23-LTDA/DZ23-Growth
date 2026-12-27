/**
 * F4-D4: origem "manual" (emissão avulsa pela tela de notas) e as portas padrão enquanto as tarefas seguintes não ligam
 * as suas partes:
 *  - `manualFiscalOriginReader`: lê a operação manual que veio no pedido (itens e destinatário); o dono é quem emite.
 *    Venda, ciclo de contrato, PDV, devolução, complementar e os modelos da DEC-69 (transporte, manifesto, declaração de
 *    conteúdo) entram pela H1/E4/M* com leitores próprios: aqui respondem 409 FISCAL_ORIGIN_KIND_NOT_AVAILABLE.
 *  - `notReadyFiscalComposer`: o cálculo dos impostos é da C3/C4 (e a prévia da C5); sem ele, nada sai (409
 *    FISCAL_ENGINE_NOT_READY — "pronto, aguardando o cálculo"), nunca imposto inventado.
 *  - `notConnectedFiscalProviders`: a escolha do provedor é do roteador da D5; sem ele, 409 FISCAL_PROVIDER_NOT_CONNECTED.
 */

import { PAYMENT_METHODS } from '../../../../shared/src/sales.js';
import { isCalendarDate } from '../tax-rules/tax-rule.model.js';
import { ProviderError } from '../providers/provider-errors.js';
import { FiscalIssuanceError } from './fiscal-document.types.js';
import { UUID_PATTERN } from './reference.js';

import type { PaymentMethod } from '../../../../shared/src/sales.js';
import type { FiscalDocumentComposer, FiscalOriginReader, FiscalOriginSnapshot, FiscalProviderResolver } from './fiscal-document.types.js';

export interface ManualFiscalItem {
  itemId: string;
  description: string;
  /** Quantidade em texto decimal de até 4 casas (F2). */
  quantity: string;
  unitPriceCents: number;
  productId: string | null;
}

export interface ManualFiscalDraft {
  /** Data do fato gerador (AAAA-MM-DD) no fuso do estabelecimento. */
  factDate: string;
  recipientPartyId: string | null;
  referencedDocumentId?: string | null;
  items: ManualFiscalItem[];
  notes?: string | null;
  /**
   * ONB-T18: pagamentos informados pelo usuário (forma da venda, valor em centavos, vencimento AAAA-MM-DD) — vão à identificação
   * do documento (detPag). Sem eles, a NF-e/NFC-e recusa na tradução com o motivo (nada inventado).
   */
  payments?: ManualFiscalPayment[];
  /**
   * F4-C5: dados fiscais da operação para o cálculo (mesmo formato do corpo da prévia, `fiscalCalculationDraftSchema`);
   * o compositor (`tax-composer.ts`) confere a forma. Ausente: o compositor recusa (422 FISCAL_CALCULATION_DRAFT_MISSING).
   */
  fiscal?: unknown;
}

export interface ManualFiscalPayment {
  method: PaymentMethod;
  amountCents: number;
  dueDate: string;
}

/** Referência à origem; a manual leva os dados no próprio pedido. */
export type FiscalOriginRef = Parameters<FiscalOriginReader['read']>[2] & { manual?: ManualFiscalDraft };

const QUANTITY = /^\d{1,9}(\.\d{1,4})?$/u;

function assertDraft(draft: ManualFiscalDraft): void {
  const invalid = (detail: string) => new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', `Emissão manual incompleta: ${detail}`);
  if (!isCalendarDate(draft.factDate)) throw invalid('informe a data do fato (AAAA-MM-DD).');
  if (draft.recipientPartyId !== null && !UUID_PATTERN.test(draft.recipientPartyId)) throw invalid('destinatário inválido.');
  if (!Array.isArray(draft.items) || draft.items.length === 0 || draft.items.length > 990) throw invalid('informe de 1 a 990 itens.');
  const ids = new Set<string>();
  for (const item of draft.items) {
    if (typeof item.itemId !== 'string' || item.itemId.trim() === '' || ids.has(item.itemId)) throw invalid('cada item precisa de um id único.');
    ids.add(item.itemId);
    if (!QUANTITY.test(item.quantity) || Number(item.quantity) <= 0) throw invalid(`quantidade do item ${item.itemId} fora do formato.`);
    if (!Number.isSafeInteger(item.unitPriceCents) || item.unitPriceCents < 0) throw invalid(`preço do item ${item.itemId} em centavos inteiros.`);
  }
  if (draft.payments !== undefined) {
    if (!Array.isArray(draft.payments) || draft.payments.length > 60) throw invalid('informe até 60 pagamentos.');
    for (const payment of draft.payments) {
      if (!(PAYMENT_METHODS as readonly string[]).includes(payment?.method)) throw invalid('forma de pagamento desconhecida.');
      if (!Number.isSafeInteger(payment.amountCents) || payment.amountCents <= 0) throw invalid('valor do pagamento em centavos inteiros, maior que zero.');
      if (!isCalendarDate(payment.dueDate)) throw invalid('vencimento do pagamento em AAAA-MM-DD.');
    }
  }
}

export function manualFiscalOriginReader(): FiscalOriginReader {
  return {
    async read(_tx, _scope, origin, actor): Promise<FiscalOriginSnapshot> {
      if (origin.kind !== 'manual') throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: origin.kind });
      const draft = (origin as FiscalOriginRef).manual;
      if (!draft) {
        throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', 'Os dados da emissão manual não vieram no pedido. Abra a emissão de novo e confirme.');
      }
      assertDraft(draft);
      return {
        kind: 'manual',
        id: origin.id,
        ownerUserId: actor.actorId,
        factDate: draft.factDate,
        recipientPartyId: draft.recipientPartyId,
        referencedDocumentId: draft.referencedDocumentId ?? null,
        payload: { items: draft.items.map((item) => ({ ...item })), notes: draft.notes ?? null,
          ...(draft.payments === undefined ? {} : { payments: draft.payments.map((payment) => ({ ...payment })) }),
          ...(draft.fiscal === undefined ? {} : { fiscal: draft.fiscal }) },
      };
    },
  };
}

export const notReadyFiscalComposer: FiscalDocumentComposer = {
  async compose() {
    throw new FiscalIssuanceError('FISCAL_ENGINE_NOT_READY');
  },
};

export const notConnectedFiscalProviders: FiscalProviderResolver = {
  async forIssue() {
    throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
      message: 'O emissor de notas desta empresa não está pronto agora. Veja a situação em Configurações fiscais, em Emissor e ambiente.',
    });
  },
  async forDocument() {
    throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', {
      message: 'O emissor que enviou esta nota não está disponível agora. Tente de novo em alguns minutos; se continuar, fale com o suporte do DZ23.',
    });
  },
};
