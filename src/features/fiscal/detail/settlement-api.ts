/**
 * F4-I4 (F4-H4) — cliente do vínculo da nota emitida com a liquidação no financeiro
 * (`GET /api/fiscal/v2/documents/:id/settlement-links`). Só leitura: bruto, retido por tributo, líquido esperado, recebido, desconto
 * e diferença vêm prontos do servidor (a diferença é a dele, nunca recalculada aqui). Dinheiro em centavos inteiros.
 */
import { api } from "@/lib/api";

import { unwrap } from "../api";
import { detailErrorInfo } from "./api";

export const WITHHOLDING_KINDS = ["iss", "irrf", "pis_retido", "cofins_retido", "csll", "inss"] as const;
export type WithholdingKind = (typeof WITHHOLDING_KINDS)[number];

export type SettlementState = "pendente" | "conferido" | "divergente";
export type SettlementReason = "desconto_concedido" | "pago_a_mais" | "nota_cancelada" | "retencao_pendente" | "titulo_renegociado" | "titulo_cancelado" | "nota_devolvida";

export interface SettlementLinkView {
  /** Título do financeiro; `null` = a nota ainda não tem título (retenção pendente de conferência). */
  financeDocumentId: string | null;
  grossCents: number;
  withheld: Partial<Record<WithholdingKind, number>>;
  expectedNetCents: number;
  settledCents: number;
  discountCents: number;
  /** Líquido esperado menos o recebido, como o servidor calculou (a tela não recalcula). */
  differenceCents: number;
  state: SettlementState;
  reason: SettlementReason | null;
  withholdingPending: boolean;
  lastSettlementId: string | null;
  settledOn: string | null;
  splitStatus: "pendente_norma" | "nao_aplicavel";
  contractVersion: string;
}

export async function listSettlementLinks(documentId: string): Promise<SettlementLinkView[]> {
  const data = unwrap<{ links?: SettlementLinkView[] }>(
    await api.get(`/api/fiscal/v2/documents/${encodeURIComponent(documentId)}/settlement-links`, { skipGlobalErrorHandler: true }),
  );
  return Array.isArray(data?.links) ? data.links : [];
}

export const CONTRACT_VERSION_ERROR = "FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED";

export interface SettlementErrorInfo {
  message: string;
  /** "Só os seus" (403): o bloco não aparece, sem erro. */
  hidden: boolean;
  /** O vínculo veio numa versão do contrato que esta tela não conhece. */
  unsupportedVersion: boolean;
}

export function settlementErrorInfo(error: unknown): SettlementErrorInfo {
  const info = detailErrorInfo(error, "Não foi possível ler o recebimento desta nota. Tente de novo.");
  return { message: info.message, hidden: info.forbidden, unsupportedVersion: info.serverCode === CONTRACT_VERSION_ERROR };
}
