import type { SaleItem, SalePayment } from "@/stores/posStore";

export type AuditAction =
  | "abertura_caixa"
  | "fechamento_caixa"
  | "sangria"
  | "suprimento"
  | "venda_finalizada"
  | "cancelamento"
  | "desconto_manual"
  | "alteracao_preco"
  | "venda_sem_estoque"
  | "reimpressao"
  | "troca"
  | "devolucao"
  | "abertura_gaveta"
  | "fechamento_divergente"
  | "suspender_venda"
  | "retomar_venda"
  | "orcamento_criado"
  | "orcamento_convertido"
  | "comissao_paga";

export interface AuditEntry {
  id: string;
  createdAt: string;
  operator: string;
  action: AuditAction;
  reference?: string;
  amount?: number;
  details?: string;
}

export interface SuspendedSale {
  id: string;
  createdAt: string;
  operator: string;
  clientId?: string;
  vendor?: string;
  items: SaleItem[];
  discount: number;
  observations?: string;
}

export type QuoteStatus = "aberto" | "convertido" | "expirado" | "cancelado";

export interface Quote {
  id: string;
  number: string;
  createdAt: string;
  validUntil: string;
  clientId?: string;
  clientName?: string;
  vendor?: string;
  items: SaleItem[];
  discount: number;
  total: number;
  status: QuoteStatus;
  convertedSaleId?: string;
  notes?: string;
}

export type ReturnReason = "defeito" | "arrependimento" | "troca" | "outro";

export interface ReturnRecord {
  id: string;
  createdAt: string;
  saleId: string;
  operator: string;
  items: SaleItem[];
  refundMethod: SalePayment["method"];
  refundAmount: number;
  reason: ReturnReason;
  notes?: string;
  exchangeSaleId?: string;
}

export interface CommissionRule {
  id: string;
  vendor: string;
  percent: number;
  scope: "geral" | "produto" | "servico";
  productId?: string;
}

export interface CommissionEntry {
  id: string;
  createdAt: string;
  saleId: string;
  vendor: string;
  base: number;
  percent: number;
  amount: number;
  paid: boolean;
  paidAt?: string;
}

export interface PosOperator {
  id: string;
  name: string;
  pin?: string;
  role: "operador" | "supervisor" | "gerente";
}
