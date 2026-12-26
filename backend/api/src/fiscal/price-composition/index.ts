/**
 * R27: composição de preço, o único lugar que separa o valor da empresa dos tributos cobrados por fora (plano, seção 4.1).
 * Quem calcula o imposto é o motor (`tax-engine`). Os outros módulos leem o resultado; nenhum refaz esta conta.
 */
export * from './composition.types.js';
export { composePrice, compositionEffect, observeRules, residueFor, solveInclusive, solveLines, solveOnTop } from './solve-inclusive.js';
export type { ComposePriceOptions } from './solve-inclusive.js';
export { splitNet } from './split-components.js';
export type { SplitNetInput } from './split-components.js';
export { assertSameAsRecorded, collectedTaxesOf, composedUnitPrice, payableOf, withComposedPrice } from './composition-input.js';
export { PriceCompositionService } from './composition.service.js';
export type { CompositionDocument, CompositionRequest, PreparedComposition, PreparedPrice } from './composition.service.js';
export { returnedShare } from './proportional-return.js';
export type { ReturnComponents } from './proportional-return.js';
export { CompositionRecordError, PostgresPriceCompositionRepository } from './composition.repository.js';
export type { CompositionOrigin, CompositionOriginRef, CompositionRecord, CompositionTotals, PriceCompositionRepository, RecordedComposition, RecordedLine } from './composition.repository.js';
