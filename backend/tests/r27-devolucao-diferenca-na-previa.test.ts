import { describe, expect, it } from 'vitest';

import { januaryHarness } from './helpers/fiscal-january-harness.js';

/** R27 (R-R27-B6-05): quem devolve a última parte vê, antes de confirmar, se as notas de devolução não somam o que o cliente pagou. */
const SCOPE = { tenantId: 'tenant-SINTETICO-r27a3', companyId: 'company-SINTETICO-r27a3' };
const IPI = { ipi: { cst: '50', useTipi: true } };
type Options = NonNullable<Parameters<typeof januaryHarness>[1]>;

describe('prévia da última devolução compara com o que o cliente pagou', () => {
  it('imposto que deixou de ser cobrado: a última parte mostra o pago, a soma das notas e a diferença; as outras partes, não', async () => {
    const h = await januaryHarness(SCOPE, { sale: IPI } as unknown as Options);
    const { document, items } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '2', unitPriceCents: 100_000 }] });
    const itemId = items[0]!;
    const paid = document.totals.documentCents;
    const first = await h.giveBack(document.id, [{ itemId, quantity: '1' }]);
    expect(first.seen.closing).toBeUndefined();
    const last = await h.returns.preview(h.actor(), h.refOf(document.id), { lines: [{ itemId, quantity: '1' }] });
    const returnedCents = first.document.totals.documentCents + last.preview.result.totals.documentCents;
    expect(returnedCents).toBeLessThan(paid);
    expect(last.closing).toEqual({ paidCents: paid, returnedCents, rounding: false });
  });

  it('devolução cancelada não entra na soma', async () => {
    const h = await januaryHarness(SCOPE, { sale: IPI } as unknown as Options);
    const { document, items } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '2', unitPriceCents: 100_000 }] });
    const itemId = items[0]!;
    const mistake = await h.giveBack(document.id, [{ itemId, quantity: '1' }]);
    await h.cancel(mistake.document.id);
    const whole = await h.returns.preview(h.actor(), h.refOf(document.id), { lines: [{ itemId, quantity: '2' }] });
    expect(whole.closing).toEqual({ paidCents: document.totals.documentCents, returnedCents: whole.preview.result.totals.documentCents, rounding: false });
  });

  it('soma igual ao pago: nada a avisar', async () => {
    const h = await januaryHarness(SCOPE, {});
    const { document, items } = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 3_333 }] });
    await h.giveBack(document.id, [{ itemId: items[0]!, quantity: '1' }]);
    const last = await h.returns.preview(h.actor(), h.refOf(document.id), { lines: [{ itemId: items[0]!, quantity: '2' }] });
    expect(last.closing).toBeUndefined();
  });
});