/**
 * Junção (adendo DEC-69, criada pela F4-H1): enriquecedores do ciclo de contrato. Cada modelo que precisa de dados próprios
 * no ciclo (M5: NFCom — assinante, plano e período; M6: NFGas — leituras do medidor) entrega UMA linha nesta lista, numa
 * pasta própria (`fiscal/telecom/*`, `fiscal/gas/*`). O leitor de origem `contrato_ciclo` chama cada um e guarda o que
 * devolver em `payload.enrichments[<nome>]`; `null` = nada a acrescentar neste ciclo.
 *
 * Regras: o enriquecedor só LÊ (na transação da emissão) e não decide imposto nem estado; nunca lê nada do navegador.
 */

import { nfgasOriginEnricher } from '../../gas/nfgas-origin.enricher.js';
import { nfcomOriginEnricher } from '../../telecom/nfcom-origin.enricher.js';

import type { ContractBilling, RecurringContract } from '../../../recurring-contracts/contracts.types.js';
import type { FiscalOriginSnapshot, FiscalScope } from '../../issuance/fiscal-document.types.js';

export interface FiscalOriginEnricher {
  /** Nome estável (chave em `payload.enrichments`). */
  readonly name: string;
  enrich(tx: unknown, scope: FiscalScope, input: {
    snapshot: FiscalOriginSnapshot; contract: RecurringContract; billing: ContractBilling; actorId: string;
  }): Promise<Record<string, unknown> | null>;
}

/** M5 e M6 acrescentam aqui (uma linha cada). */
export const FISCAL_ORIGIN_ENRICHERS: readonly FiscalOriginEnricher[] = Object.freeze([
  nfcomOriginEnricher, // F4-M5: assinante, perfis dos serviços e cobrança da competência (`payload.enrichments.nfcom`).
  nfgasOriginEnricher, // F4-M6: unidade consumidora, leitura da competência e cobrança (`payload.enrichments.nfgas`).
]);
