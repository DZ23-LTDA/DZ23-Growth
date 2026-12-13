import { beforeEach, describe, expect, it } from 'vitest';

import { COMPLEMENTARY_RULE, fiscalReturnHarness } from './helpers/fiscal-return-harness.js';

import type { FiscalReturnHarness } from './helpers/fiscal-return-harness.js';

/*
 * F4-E4: nota complementar (finalidade 2) — só para valor faltante, referenciando a original; nunca "corrige para baixo"
 * (para isso, devolução ou ajuste conforme o ato). Mesmo serviço de emissão da D4 (prévia, previewHash, chave). SINTETICO.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-e4c', companyId: 'company-SINTETICO-e4c-A' };
let h: FiscalReturnHarness;

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

beforeEach(async () => {
  h = await fiscalReturnHarness(SCOPE);
});

describe('F4-E4: nota complementar', () => {
  it('complementar só aumenta', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    for (const amountCents of [0, -100]) {
      const refused = await failure(h.complementary.preview(h.actor(), original.id, { kind: 'valor', itemId: mesa!, amountCents, reason: 'Reajuste SINTETICO de preço' }));
      expect(refused, String(amountCents)).toMatchObject({ code: 'FISCAL_COMPLEMENTARY_ONLY_INCREASES', statusCode: 422 });
    }
    expect(h.provider.issued).toHaveLength(1);
  });

  it('complementar de valor referencia a original, finalidade complementar, impostos da C5 sobre o complemento', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const input = { kind: 'valor' as const, itemId: mesa!, amountCents: 5000, reason: 'Reajuste SINTETICO de preço contratado' };
    const preview = await h.complementary.preview(h.actor(), original.id, input);
    expect(preview.operationRule).toMatchObject({ id: COMPLEMENTARY_RULE });
    expect(preview.preview.purpose).toBe('complementar');
    expect(preview.preview.result.totals.productsCents).toBe(5000);
    const issued = await h.complementary.issue(h.actor(), original.id, { ...input, previewHash: preview.previewHash, idempotencyKey: 'chave-complementar-e4-SINTETICO-01' });
    expect(issued.document).toMatchObject({ purpose: 'complementar', status: 'autorizada', referencedDocumentId: original.id, origin: { kind: 'complementar' } });
    const sent = h.provider.issued.at(-1)!.document as { finalidade: string; referencias: unknown; itens: Array<{ valorBrutoCents: number }> };
    expect(sent.finalidade).toBe('complementar');
    expect(sent.referencias).toEqual([{ chaveAcesso: original.accessKey, modelo: '55' }]);
    expect(sent.itens[0]!.valorBrutoCents).toBe(5000);
    // A complementar não é devolução: nada vai à porta financeira da devolução.
    expect(h.finance.calls).toEqual([]);
    const replay = await h.complementary.issue(h.actor(), original.id, { ...input, previewHash: preview.previewHash, idempotencyKey: 'chave-complementar-e4-SINTETICO-01' });
    expect(replay).toMatchObject({ replayed: true, document: { id: issued.document.id } });
    const related = await h.returns.related(h.actor(), original.id);
    expect(related.items).toEqual([expect.objectContaining({ kind: 'complementar', complement: expect.objectContaining({ amountCents: 5000 }) })]);
  });

  it('complementar só de imposto ou de frete → 422 sem enviar (o cálculo ainda não monta)', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    for (const kind of ['imposto', 'frete'] as const) {
      const refused = await failure(h.complementary.preview(h.actor(), original.id, { kind, itemId: mesa!, amountCents: 100, reason: 'Complemento SINTETICO' }));
      expect(refused, kind).toMatchObject({ code: 'FISCAL_COMPLEMENTARY_KIND_NOT_SUPPORTED', statusCode: 422 });
    }
  });

  it('complementar só de NF-e autorizada; prévia velha → 409', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const input = { kind: 'valor' as const, itemId: mesa!, amountCents: 5000, reason: 'Reajuste SINTETICO de preço contratado' };
    const preview = await h.complementary.preview(h.actor(), original.id, input);
    const stale = await failure(h.complementary.issue(h.actor(), original.id, { ...input, amountCents: 6000, previewHash: preview.previewHash, idempotencyKey: 'chave-complementar-e4-SINTETICO-02' }));
    expect(stale).toMatchObject({ code: 'FISCAL_PREVIEW_STALE' });
    await h.posSale('0c5a0000-0000-4000-8000-0000000e4c01', [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }]);
    const posOrigin = { kind: 'pdv' as const, id: '0c5a0000-0000-4000-8000-0000000e4c01' };
    const posPreview = await h.service.preview(h.actor(), posOrigin, { type: 'nfce' });
    const nfce = await h.service.issue(h.actor(), posOrigin, { type: 'nfce', previewHash: posPreview.previewHash, idempotencyKey: 'chave-nfce-e4-SINTETICO-01' });
    expect(await failure(h.complementary.preview(h.actor(), nfce.document.id, input))).toMatchObject({ code: 'FISCAL_RETURN_NOT_AVAILABLE' });
  });
});
