/**
 * F4-L1 (telas) — apoio dos testes das notas do sistema anterior: registros SINTETICOS no formato da API antiga de leitura
 * (`GET /api/fiscal/documents`: id, provedor, tipo, referência, situação crua do emissor antigo, resposta crua do provedor).
 */
import type { LegacyDocument } from "./api";

let sequence = 0;

export function makeLegacyDocument(overrides: Partial<LegacyDocument> = {}): LegacyDocument {
  sequence += 1;
  return {
    id: `cccccccc-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    providerId: "focus_nfe",
    type: "nfe",
    reference: `venda-${sequence}`,
    status: "autorizado",
    providerHttpStatus: 200,
    providerResponse: {
      status: "autorizado",
      numero: String(1000 + sequence),
      serie: "1",
      chave_nfe: `3526121122233300018155001000001${String(sequence).padStart(3, "0")}1000000001`.slice(0, 44),
      valor_total: 1250.5,
    },
    createdAt: "2026-06-12T15:30:00.000Z",
    updatedAt: "2026-06-12T15:31:00.000Z",
    ...overrides,
  };
}
