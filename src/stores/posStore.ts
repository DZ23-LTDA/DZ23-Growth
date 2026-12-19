/**
 * Tipos do PDV antigo (reais), só para LEITURA do que o servidor ainda devolve pelas rotas antigas ("Registros do sistema
 * anterior": vendas, orçamentos, devoluções e a aba Avançado). F5-L1 (ADR-0008 §8): o store zustand que guardava caixa,
 * vendas e movimentos no aparelho (com o interruptor manual de "modo offline") saiu; a venda sem internet é a fila do
 * IndexedDB (`features/pos/offline`) e o caixa novo é a API v2 em centavos.
 */
export type PaymentMethod =
  | "dinheiro"
  | "pix"
  | "debito"
  | "credito"
  | "vale"
  | "voucher"
  | "fiado"
  | "crediario"
  | "link";

export interface SaleItem {
  productId: string;
  name: string;
  unitPrice: number;
  quantity: number;
  discount?: number;
}

export interface SalePayment {
  method: PaymentMethod;
  amount: number;
  installments?: number;
}

export type SaleStatus = "concluida" | "cancelada";

export interface Sale {
  id: string;
  registerId: string;
  clientId?: string;
  vendor?: string;
  observations?: string;
  items: SaleItem[];
  discount: number;
  subtotal: number;
  total: number;
  payments: SalePayment[];
  createdAt: string;
  status: SaleStatus;
  cancelReason?: string;
  canceledAt?: string;
  canceledBy?: string;
  synced: boolean;
}

export type CashMovementType = "sangria" | "suprimento";

export interface CashMovement {
  id: string;
  registerId: string;
  type: CashMovementType;
  amount: number;
  reason?: string;
  operator: string;
  createdAt: string;
}

export type RegisterStatus = "aberto" | "fechado" | "divergente";

export interface CashRegister {
  id: string;
  operator: string;
  openedAt: string;
  closedAt?: string;
  initialAmount: number;
  expectedAmount?: number;
  informedAmount?: number;
  difference?: number;
  notes?: string;
  status: RegisterStatus;
}
