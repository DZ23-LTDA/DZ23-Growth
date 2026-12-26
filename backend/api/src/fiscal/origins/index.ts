/**
 * F4-H1: emitir nota a partir da venda, do ciclo do contrato e da venda do PDV (leitores de origem da D4, compositor do
 * rascunho por modelo, prévia + emissão + vínculo nota ↔ origem ↔ parcelas). Rotas em `plugins/sales-fiscal.ts`.
 */
export * from './origin.types.js';
export * from './origin-mapping.js';
export * from './origin-sources.js';
export * from './sale-origin.reader.js';
export * from './sale-price.js';
export * from './sale-emitter.js';
export * from './contract-origin.reader.js';
export * from './pos-origin.reader.js';
export * from './origin-composer.js';
export * from './origin-links.repository.js';
export * from './origin-fiscal.service.js';
export * from './origin-drafts.js';
export * from './enrichers/index.js';
export * from './manual-identification.js';

import { createContractOriginReader } from './contract-origin.reader.js';
import { createPosOriginReader } from './pos-origin.reader.js';
import { createSaleOriginReader } from './sale-origin.reader.js';

import type { FiscalOriginReader } from '../issuance/fiscal-document.types.js';
import type { FiscalOriginSources } from './origin-sources.js';

/** Os três leitores da H1, no formato de `fiscalIssuanceRouting({ origins })` (junção O4). */
export function salesFiscalOriginReaders<Tx>(sources: FiscalOriginSources<Tx>): { venda: FiscalOriginReader; contrato_ciclo: FiscalOriginReader; pdv: FiscalOriginReader } {
  return { venda: createSaleOriginReader(sources), contrato_ciclo: createContractOriginReader(sources), pdv: createPosOriginReader(sources) };
}
