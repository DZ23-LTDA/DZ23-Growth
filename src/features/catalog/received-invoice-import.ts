/**
 * F2-I2 — importação dos produtos de uma NF-e recebida pela chave de acesso, no Catálogo. O servidor consulta a nota e
 * grava os itens no catálogo novo (NCM, unidade e custo da nota); a mesma nota não entra duas vezes.
 * F4-L1: saiu do serviço fiscal antigo (`services/fiscal.service.ts`, apagado com o payload cru montado no navegador).
 */
import { api } from "@/lib/api";

export interface ReceivedInvoiceImportResult {
  accessKey: string;
  created: number;
  updated: number;
  products: Array<{ id: string; sku: string; name: string }>;
  replayed: boolean;
}

function unwrap<T>(payload: T | { data?: T }): T {
  if (payload && typeof payload === "object" && "data" in payload) return (payload as { data: T }).data;
  return payload as T;
}

export async function importReceivedInvoice(accessKey: string): Promise<ReceivedInvoiceImportResult> {
  return unwrap<ReceivedInvoiceImportResult>(
    await api.post("/api/fiscal/imports/received-nfe", { accessKey }, { retry: false, skipGlobalErrorHandler: true }),
  );
}

/** Chave de 44 números do texto puro ou da URL do QR da SEFAZ; fora disso, nada. */
export function extractNfeAccessKey(value: string): string | undefined {
  const direct = value.replace(/\D/gu, "");
  if (direct.length === 44) return direct;
  return value.match(/(?:^|\D)(\d{44})(?:\D|$)/u)?.[1];
}
