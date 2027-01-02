import type { FiscalListParams } from "./api";
import type { BuyersParams } from "./buyers/api";
import type { AutoIssuePendingsQuery } from "./settings/api";
import type { YearEndParams } from "./year-end/api";

/**
 * Chaves do React Query da área fiscal, sempre com a empresa na 2ª posição (trocar de empresa nunca mostra o cache da
 * anterior). Fora de `src/services/queryKeys.ts` por regra da F2/F3.
 */
export const fiscalKeys = {
  all: (companyId: string) => ["fiscal", companyId] as const,
  documents: (companyId: string) => ["fiscal", companyId, "documents"] as const,
  documentsList: (companyId: string, params: FiscalListParams) => ["fiscal", companyId, "documents", params] as const,
  models: (companyId: string) => ["fiscal", companyId, "models"] as const,
  // F4-I7: só os contadores das notas recebidas (a manifestar e a vencer), para o Início e o sino.
  receivedCounters: (companyId: string) => ["fiscal", companyId, "received-counters"] as const,
  // F4-PEND-SRV: vendas confirmadas sem nota (aviso do sino).
  salesWithoutDocument: (companyId: string, from: string | null) => ["fiscal", companyId, "sales-without-document", from] as const,
  // R27-AVISO: vendas de antes da virada ainda sem nota (sino, faixa e lista).
  yearEndPending: (companyId: string, params: YearEndParams) => ["fiscal", companyId, "year-end-pending", params] as const,
  // PEND-226: as marcações "sem nota por aqui" de uma venda.
  saleNoteMarks: (companyId: string, saleId: string) => ["fiscal", companyId, "sale-note-marks", saleId] as const,
  // R27: clientes sem tipo de comprador (sino, faixa e lista).
  buyersToIdentifyAll: (companyId: string) => ["fiscal", companyId, "buyers-to-identify"] as const,
  buyersToIdentify: (companyId: string, params: BuyersParams) => ["fiscal", companyId, "buyers-to-identify", params] as const,
  authorityDivergences: (companyId: string) => ["fiscal", companyId, "authority-divergences"] as const,
  establishments: (companyId: string) => ["fiscal", companyId, "establishments"] as const,
  certificate: (companyId: string, establishmentId: string) => ["fiscal", companyId, "certificate", establishmentId] as const,
  regime: (companyId: string, establishmentId: string) => ["fiscal", companyId, "regime", establishmentId] as const,
  // F4-I5: Configurações fiscais (leituras completas; as de cima só contam o que falta).
  settingsEstablishments: (companyId: string) => ["fiscal", companyId, "settings", "establishments"] as const,
  certificateView: (companyId: string, establishmentId: string) => ["fiscal", companyId, "settings", "certificate", establishmentId] as const,
  profile: (companyId: string, establishmentId: string, on: string) => ["fiscal", companyId, "settings", "profile", establishmentId, on] as const,
  releaseStatus: (companyId: string, establishmentId: string, on: string, option: string | null) => ["fiscal", companyId, "settings", "release", establishmentId, on, option] as const,
  operationRules: (companyId: string, on: string) => ["fiscal", companyId, "settings", "operation-rules", on] as const,
  deliverySettings: (companyId: string, establishmentId: string) => ["fiscal", companyId, "settings", "delivery", establishmentId] as const,
  // F4-H2: emissão automática, as pendências dela (também o aviso do sino) e as regras tributárias da empresa.
  autoIssue: (companyId: string, establishmentId: string) => ["fiscal", companyId, "settings", "auto-issue", establishmentId] as const,
  autoIssuePendings: (companyId: string, query: AutoIssuePendingsQuery) => ["fiscal", companyId, "settings", "auto-issue-pendings", query] as const,
  // Pessoas da empresa (nome de quem ligou, confirmou ou validou); a lista só vale para quem tem acesso a ela.
  members: (companyId: string) => ["fiscal", companyId, "settings", "members"] as const,
  icmsBase: (companyId: string) => ["fiscal", companyId, "settings", "icms-base"] as const,
  companyTaxRules: (companyId: string) => ["fiscal", companyId, "settings", "tax-rules"] as const,
};
