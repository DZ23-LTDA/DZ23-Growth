import type { PaymentTerms, ServiceOrderListParams } from "./api";

/**
 * F5-E5 — chaves do React Query das ordens de serviço. A empresa fica na 2ª posição: trocar de empresa nunca mostra o cache da
 * anterior. As prévias (aceite e faturamento) ficam FORA do prefixo `service-orders`: gravar a OS invalida o prefixo, e uma prévia
 * que se refizesse sozinha mudaria por baixo do que a pessoa está confirmando; `nonce` muda a cada "ver de novo".
 */
export const serviceOrderKeys = {
  all: (companyId: string) => ["service-orders", companyId] as const,
  list: (companyId: string, params: ServiceOrderListParams) => ["service-orders", companyId, "list", params] as const,
  detail: (companyId: string, id: string) => ["service-orders", companyId, "detail", id] as const,
  events: (companyId: string, id: string) => ["service-orders", companyId, "events", id] as const,
  labor: (companyId: string, id: string) => ["service-orders", companyId, "labor", id] as const,
  templates: (companyId: string) => ["service-orders", companyId, "templates"] as const,
  billedSale: (companyId: string, id: string) => ["service-orders", companyId, "billed-sale", id] as const,
  acceptancePreview: (companyId: string, id: string, nonce: number) => ["service-orders-dialog", companyId, id, "acceptance", nonce] as const,
  billingPreview: (companyId: string, id: string, terms: PaymentTerms, nonce: number, fiscalOperationRuleId = "") =>
    ["service-orders-dialog", companyId, id, "billing", terms, fiscalOperationRuleId, nonce] as const,
  catalog: (companyId: string, kind: string, term: string) => ["service-orders", companyId, "catalog", kind, term] as const,
  technicians: (companyId: string) => ["service-orders", companyId, "technicians"] as const,
  parts: (companyId: string, id: string) => ["service-orders", companyId, "parts", id] as const,
  /** Unidade do produto no catálogo: fora do prefixo (gravar a OS não muda a unidade do produto). */
  productUnit: (companyId: string, productId: string) => ["service-orders-unit", companyId, productId] as const,
};
