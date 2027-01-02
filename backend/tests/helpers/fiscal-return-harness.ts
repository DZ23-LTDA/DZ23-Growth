import {
  FiscalComplementaryService,
  FiscalReturnService,
  emittedReturnOriginals,
  inMemoryFiscalReturnBackend,
  returnFinanceEffects,
  withFiscalReturns,
} from '../../api/src/fiscal/events/returns/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../../api/src/fiscal/issuance/index.js';
import { operationFor } from './fiscal-cenarios.js';
import { authorizedOutcome, fakeQuota } from './fiscal-issuance-fakes.js';
import { salesFiscalHarness } from './sales-fiscal-harness.js';

import type { HeldReturnEffectsPort, ReceivedReturnSource } from '../../api/src/fiscal/events/returns/index.js';
import type { FiscalAccountingPort } from '../../api/src/accounting-events/index.js';
import type { FiscalScope, ProviderRequestVault } from '../../api/src/fiscal/issuance/index.js';
import type { ModelCapabilities, ProviderCapabilities } from '../../api/src/fiscal/providers/index.js';

/*
 * F4-E4: devolução e complementar sobre a emissão REAL da D4 + prévia REAL da C5 (catálogo nacional + reforma, ICMS interno
 * SINTETICO de SP), com o provedor falso e a porta financeira (H4) em memória. Dados SINTETICOS.
 */
export const RETURN_RULE = '0c5a0000-0000-4000-8000-00000000b0d1';
export const RETURN_PURCHASE_RULE = '0c5a0000-0000-4000-8000-00000000b0d2';
export const COMPLEMENTARY_RULE = '0c5a0000-0000-4000-8000-00000000b0c1';
const REFORM = { cstIbsCbs: '000', cclasstrib: '000001' };

export const NFE_MODEL_CAPABILITIES: ModelCapabilities = {
  events: ['cancelamento', 'carta_correcao'], voidNumbers: { available: true, until: null }, received: true, contingency: [], pdf: true,
  finalities: ['devolucao', 'complementar'],
};

/** Para o aviso ao financeiro de uma nota sem pedido gravado (só o aviso está em teste). */
export const noReturnRequests = inMemoryFiscalReturnBackend(inMemoryFiscalIssuanceBackend()).requests;

export class RecordingFinanceReturns implements HeldReturnEffectsPort<unknown> {
  readonly calls: Array<{ fiscalDocumentId: string; originalDocumentId: string; amountCents: number; factDate: string; settledCents?: number }> = [];
  async recordReturn(_tx: unknown, _scope: FiscalScope, input: { fiscalDocumentId: string; originalDocumentId: string; amountCents: number; factDate: string; settledCents?: number }) {
    const replayed = this.calls.some((call) => call.fiscalDocumentId === input.fiscalDocumentId);
    if (!replayed) this.calls.push({ ...input });
    return { outcome: 'credito_cliente' as const, replayed };
  }
  handDiscount = 0;
  async handDiscountCents() { return this.handDiscount; }
  readonly undone: unknown[] = [];
  async undoHeld(_tx: unknown, _scope: FiscalScope, input: unknown) { this.undone.push(input); }
}

export async function fiscalReturnHarness(scope: FiscalScope, options: {
  nfeCapabilities?: ModelCapabilities | null; received?: ReceivedReturnSource;
  /** Junção H3+E4+E5: o gravador contábil (H3) e o cofre do reenvio com a mesma referência (E5) na emissão da devolução. */
  accounting?: FiscalAccountingPort; requestVault?: ProviderRequestVault;
} = {}) {
  const h = await salesFiscalHarness(scope);
  h.context.state.operations.set(RETURN_RULE, operationFor({ id: RETURN_RULE, name: 'Devolução de venda SINTETICO', purpose: 'devolucao',
    cfopInternal: '1202', cfopInterstate: '2202', cfopExport: null, ibsCbs: REFORM }));
  h.context.state.operations.set(RETURN_PURCHASE_RULE, operationFor({ id: RETURN_PURCHASE_RULE, name: 'Devolução de compra SINTETICO', purpose: 'devolucao',
    cfopInternal: '5202', cfopInterstate: '6202', cfopExport: null, ibsCbs: REFORM }));
  h.context.state.operations.set(COMPLEMENTARY_RULE, operationFor({ id: COMPLEMENTARY_RULE, name: 'Complemento de preço SINTETICO', purpose: 'complementar',
    ibsCbs: REFORM }));
  const base = h.provider.capabilities();
  const nfe = options.nfeCapabilities === undefined ? NFE_MODEL_CAPABILITIES : options.nfeCapabilities;
  const capabilities: ProviderCapabilities = { ...base, byModel: { ...base.byModel, ...(nfe ? { nfe } : {}) } };
  h.provider.capabilities = () => capabilities;

  const returnsBackend = inMemoryFiscalReturnBackend(h.fiscal);
  const finance = new RecordingFinanceReturns();
  const routing = withFiscalReturns({ origins: h.origins, composer: h.issuanceComposer }, returnsBackend, h.drafts);
  const quota = fakeQuota();
  const issuance = new FiscalIssuanceService({
    backend: h.fiscal, origins: routing.origins, composer: routing.composer, calculations: h.calculationSink, providers: h.providers, quota,
    clock: { now: () => new Date('2026-12-20T12:00:00.000Z') }, returnEffects: returnFinanceEffects(finance, returnsBackend.requests),
    ...(options.accounting ? { accounting: options.accounting } : {}), ...(options.requestVault ? { requestVault: options.requestVault } : {}),
  });
  const originals = emittedReturnOriginals({ documents: h.fiscal, origins: h.origins, drafts: h.drafts, calculations: h.calculationSink });
  const deps = {
    backend: returnsBackend, documents: h.fiscal, originals, ...(options.received ? { received: options.received } : {}), drafts: h.drafts,
    preview: h.preview, issuance, providers: h.providers, clock: { now: () => new Date('2026-12-20T12:00:00.000Z') }, effects: finance,
  };
  const returns = new FiscalReturnService(deps);
  const complementary = new FiscalComplementaryService(deps);

  /** Venda de 5 mesas (R$ 1.000,00 cada) faturada em NF-e autorizada. */
  let saleSeq = 0;
  const invoicedSale = async (items: Array<{ itemId: string; quantity: string; unitPriceCents: number }> = [{ itemId: h.mesa.id, quantity: '5', unitPriceCents: 100000 }]) => {
    const sale = await h.sale(items, { key: `venda-e4-${++saleSeq}` });
    const origin = { kind: 'venda' as const, id: sale.id };
    const preview = await h.service.preview(h.actor(), origin, { type: 'nfe' });
    const issued = await h.service.issue(h.actor(), origin, { type: 'nfe', previewHash: preview.previewHash, idempotencyKey: `chave-venda-e4-SINTETICO-${saleSeq}` });
    // Itens da nota pelo saldo do servidor (o id do item é o da linha da venda, não o do produto).
    const related = await returns.related(h.actor(), issued.document.id);
    return { sale, document: issued.document, items: (related.balance ?? []).map((line) => line.itemId) };
  };

  return { ...h, returnsBackend, finance, issuance, returns, complementary, invoicedSale, quota, authorizedOutcome };
}

export type FiscalReturnHarness = Awaited<ReturnType<typeof fiscalReturnHarness>>;
