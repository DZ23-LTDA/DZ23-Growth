/**
 * ONB-T18: identificação da EMISSÃO MANUAL (avulsa pela tela de notas) — o que o emissor exige e o pedido manual não traz
 * pronto. Lida no servidor, na transação da emissão, a partir do que o usuário informou:
 *  - destinatário: a pessoa escolhida (`recipientPartyId`), do cadastro (mesmo mapeamento da venda, `recipientFromParty`);
 *    pessoa apagada ou anonimizada não volta (a NF-e recusa com "destinatário");
 *  - itens: código (SKU), unidade e GTIN do produto informado em cada linha (`productId`); linha sem produto do cadastro não
 *    ganha código (a tradução recusa com o item); cTribNac do serviço (`ctribnacOf`), fora do previewHash;
 *  - pagamentos e observação: os do pedido (`payments`, `notes`).
 * O emitente e o `dhEmi` saem do cadastro do estabelecimento no compositor (`withOriginDrafts`), como na venda. A identificação
 * não entra no previewHash.
 */
import { ctribnacOf, recipientFromParty } from './origin-mapping.js';
import { partyIdentification } from './origin-identification.js';
import { originNotFound } from './sale-origin.reader.js';

import type { FiscalOriginReader, FiscalOriginSnapshot } from '../issuance/fiscal-document.types.js';
import type { ManualFiscalItem, ManualFiscalPayment } from '../issuance/manual-origin.js';
import type { IdentificationParts } from './origin-identification.js';
import type { FiscalOriginSources } from './origin-sources.js';

/** Onde o leitor deixa a identificação da manual (lida pelo compositor). */
export interface ManualIdentificationPayload {
  parts: IdentificationParts;
  /** cTribNac por linha de serviço (NFS-e), do cadastro do produto. */
  nationalTaxCodes: Array<{ itemId: string; nationalTaxCode: string | null }>;
}

export function manualIdentificationOf(origin: FiscalOriginSnapshot): ManualIdentificationPayload | null {
  if (origin.kind !== 'manual') return null;
  return (origin.payload as { identificacao?: ManualIdentificationPayload }).identificacao ?? null;
}

/** Embrulha o leitor da origem manual: acrescenta a identificação lida do cadastro (pessoa e produtos). */
export function withManualIdentification(base: FiscalOriginReader, sources: Pick<FiscalOriginSources, 'party' | 'products'>): FiscalOriginReader {
  return {
    async read(tx, scope, origin, actor): Promise<FiscalOriginSnapshot> {
      const snapshot = await base.read(tx, scope, origin, actor);
      if (snapshot.kind !== 'manual') return snapshot;
      const payload = snapshot.payload as { items: ManualFiscalItem[]; notes: string | null; payments?: ManualFiscalPayment[] };
      // F4-FIX-O8 (item 9): a pessoa é lida na data do fato da nota manual (nome do país vigente nela).
      const party = snapshot.recipientPartyId ? await sources.party(tx, scope, snapshot.recipientPartyId, snapshot.factDate) : null;
      // Pedido de uma pessoa: o destinatário escolhido precisa existir e estar ao alcance dela; a recusa é a mesma nos dois casos.
      if (snapshot.recipientPartyId && actor.reachesParty && !(party && actor.reachesParty(party))) throw originNotFound('A pessoa do destinatário');
      const itens: IdentificationParts['itens'] = [];
      const nationalTaxCodes: ManualIdentificationPayload['nationalTaxCodes'] = [];
      const products = await sources.products(tx, scope, payload.items.flatMap((item) => item.productId ?? []));
      for (const item of payload.items) {
        const product = (item.productId ? products.get(item.productId) : undefined) ?? null;
        if (product?.sku && product.unit) itens.push({ itemId: item.itemId, codigo: product.sku, unidade: product.unit, gtin: product.gtin ?? null });
        nationalTaxCodes.push({ itemId: item.itemId, nationalTaxCode: ctribnacOf(product) });
      }
      const notes = typeof payload.notes === 'string' && payload.notes.trim() !== '' ? payload.notes.trim() : null;
      const identificacao: ManualIdentificationPayload = {
        parts: {
          presenca: 'nao_presencial',
          destinatario: partyIdentification(party ? recipientFromParty(party) : null),
          itens,
          pagamentos: (payload.payments ?? []).map((payment) => ({ forma: payment.method, valorCents: payment.amountCents, vencimento: payment.dueDate })),
          informacoesAdicionais: notes,
        },
        nationalTaxCodes,
      };
      return { ...snapshot, payload: { ...snapshot.payload, identificacao } };
    },
  };
}
