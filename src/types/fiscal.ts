export type FiscalDocType = "nfce" | "nfe" | "nfse" | "cte" | "mdfe";

export interface FiscalReadiness {
  ready: boolean;
  provider: "focus_nfe";
  environment?: "production" | "homologation";
}

export interface FiscalDocument {
  id: string;
  providerId: "focus_nfe";
  type: FiscalDocType;
  reference: string;
  status: string;
  providerHttpStatus: number;
  providerResponse: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  cancelledAt?: string;
}

export interface IssueFiscalDocumentInput {
  type: FiscalDocType;
  reference: string;
  payload: Record<string, unknown>;
}

export interface CancelFiscalDocumentInput {
  justification: string;
}

export interface FiscalDocumentPresentation {
  number?: string;
  series?: string;
  accessKey?: string;
  protocol?: string;
  customer?: string;
  total?: number;
  xmlUrl?: string;
  danfeUrl?: string;
}
