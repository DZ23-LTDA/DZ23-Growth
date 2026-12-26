import { CompositionRecordError } from '../../api/src/fiscal/price-composition/index.js';

import type { CompositionOrigin, CompositionOriginRef, CompositionRecord, PriceCompositionRepository } from '../../api/src/fiscal/price-composition/index.js';
import type { SaleTaxSplit } from '../../shared/src/price-tax.js';

/** R27-B6: composições em memória, com a mesma regra do banco: uma por origem, e a segunda gravação só passa se for a mesma conta. */
export class InMemoryPriceCompositions implements PriceCompositionRepository<unknown> {
  /** `tipo:id` da origem → composição (o mesmo mapa que `inMemoryFiscalOriginSources` lê). */
  readonly rows = new Map<string, SaleTaxSplit>();
  recorded = 0;

  async record(_tx: unknown, _scope: unknown, origin: CompositionOrigin, composition: CompositionRecord) {
    const key = `${origin.kind}:${origin.id.toLowerCase()}`;
    const current = this.rows.get(key);
    if (current && current.compositionHash !== composition.compositionHash) throw new CompositionRecordError('PRICE_COMPOSITION_ALREADY_RECORDED');
    if (current) return { split: current, version: 1, replay: true };
    const lines = composition.lines.map((line) => {
      const other = (line.otherOnTop ?? []).reduce((sum, piece) => sum + piece.amountCents, 0);
      return { itemId: line.itemId, lineIndex: line.lineIndex, netCents: line.net.totalCents, cbsCents: line.taxes.cbsCents,
        ibsCents: line.taxes.ibsUfCents + line.taxes.ibsMunCents, payableCents: line.payableCents, ...(other > 0 ? { otherOnTopCents: other } : {}) };
    });
    const total = (pick: (line: (typeof lines)[number]) => number) => lines.reduce((sum, line) => sum + pick(line), 0);
    const other = total((line) => line.otherOnTopCents ?? 0);
    const split: SaleTaxSplit = { compositionId: `composicao-${this.rows.size + 1}`, compositionHash: composition.compositionHash, mode: composition.mode,
      netCents: total((line) => line.netCents), cbsCents: total((line) => line.cbsCents), ibsCents: total((line) => line.ibsCents),
      payableCents: total((line) => line.payableCents), ...(other > 0 ? { otherOnTopCents: other } : {}), lines };
    this.rows.set(key, split);
    this.recorded += 1;
    return { split, version: 1, replay: false };
  }

  async correct(): Promise<never> { throw new Error('não usado nos testes'); }
  async findForSale(_tx: unknown, _scope: unknown, salesDocumentId: string) { return this.rows.get(`venda:${salesDocumentId.toLowerCase()}`) ?? null; }
  async totalsByPeriod(): Promise<never> { throw new Error('não usado nos testes'); }
  async find(_tx: unknown, _scope: unknown, origin: CompositionOriginRef) { return this.rows.get(`${origin.kind}:${origin.id.toLowerCase()}`) ?? null; }
}
