import type { FiscalDocumentModel } from "../api";

import type { TransportServiceKind, Vehicle } from "./api";

/**
 * Chaves do React Query do transporte, sempre com a empresa na 2ª posição e sob `["fiscal", empresa]`: o que a área fiscal
 * atualiza depois de emitir, cancelar ou registrar um evento (`useRefreshFiscalViews`) atualiza também estas telas.
 */
export const transportKeys = {
  services: (companyId: string, kind: TransportServiceKind | undefined) => ["fiscal", companyId, "transport", "services", kind ?? "todas"] as const,
  // As prévias ficam FORA de `["fiscal", empresa]`: a emissão que falha ou termina atualiza as listas, mas nunca refaz a prévia que a
  // pessoa está conferindo (o `previewHash` que ela confirma tem de ser o da prévia que ela viu).
  taxPreview: (companyId: string, id: string, nonce: number) => ["fiscal-transport-preview", companyId, "tax", id, nonce] as const,
  manifests: (companyId: string) => ["fiscal", companyId, "transport", "manifests"] as const,
  manifestPreview: (companyId: string, id: string, nonce: number) => ["fiscal-transport-preview", companyId, "manifest", id, nonce] as const,
  openAlerts: (companyId: string) => ["fiscal", companyId, "transport", "open-alerts"] as const,
  mdfeStatus: (companyId: string, documentId: string) => ["fiscal", companyId, "transport", "mdfe-status", documentId] as const,
  documents: (companyId: string, models: readonly FiscalDocumentModel[]) => ["fiscal", companyId, "transport", "documents", models.join(",")] as const,
  authorizedNfe: (companyId: string) => ["fiscal", companyId, "transport", "authorized-nfe"] as const,
  vehicles: (companyId: string, kind: Vehicle["kind"] | undefined, active: boolean | undefined, establishmentId: string | undefined) =>
    ["fiscal", companyId, "transport", "vehicles", kind ?? "todos", active ?? "todos", establishmentId ?? "todos"] as const,
  drivers: (companyId: string) => ["fiscal", companyId, "transport", "drivers"] as const,
  parties: (companyId: string, roles: readonly string[] = []) => ["fiscal", companyId, "transport", "parties", ...roles] as const,
  carrier: (companyId: string, establishmentId: string) => ["fiscal", companyId, "transport", "carrier", establishmentId] as const,
  originDocuments: (companyId: string, kind: string, id: string, type: FiscalDocumentModel | undefined) => ["fiscal", companyId, "transport", "origin-documents", kind, id, type ?? "todos"] as const,
};
