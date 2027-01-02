export type PosPaymentMethod =
  | 'dinheiro'
  | 'pix'
  | 'debito'
  | 'credito'
  | 'vale'
  | 'voucher'
  | 'fiado'
  | 'crediario'
  | 'link';

export type PosSaleStatus = 'concluida' | 'cancelada';
/** F5-D2: 'fechando' = fechamento iniciado (ADR-0008 §2.2); o caminho antigo só o mostra. */
export type PosRegisterStatus = 'aberto' | 'fechando' | 'fechado' | 'divergente';
export type PosCashMovementType = 'sangria' | 'suprimento';
export type PosInternalCashMovementType = PosCashMovementType | 'venda' | 'cancelamento';

export type PosScope = {
  tenantId: string;
  companyId: string;
  businessUnitId?: string;
  businessUnitIds?: string[];
};

export type PosSaleItem = {
  productId: string;
  name: string;
  unitPrice: number;
  quantity: number;
  discount?: number | undefined;
};

export type PosSalePayment = {
  method: PosPaymentMethod;
  amount: number;
  installments?: number | undefined;
};

export type PosSale = {
  id: string;
  registerId: string;
  businessUnitId?: string;
  clientId?: string | undefined;
  vendor?: string | undefined;
  observations?: string | undefined;
  items: PosSaleItem[];
  discount: number;
  subtotal: number;
  total: number;
  payments: PosSalePayment[];
  createdAt: string;
  /** Hora do aparelho, só na venda sem internet que ainda vai ser gravada; na gravada, ela está em `pos_sales.sold_at`. */
  soldOfflineAt?: string;
  /** Dia da venda gravado no banco (AAAA-MM-DD, no fuso que a empresa tinha). Ausente só em memória. */
  businessDate?: string;
  status: PosSaleStatus;
  cancelReason?: string;
  canceledAt?: string;
  canceledBy?: string;
  synced: boolean;
};

export type PosCashRegister = {
  id: string;
  businessUnitId?: string;
  operator: string;
  openedAt: string;
  closedAt?: string;
  initialAmount: number;
  expectedAmount?: number;
  informedAmount?: number;
  difference?: number;
  notes?: string;
  status: PosRegisterStatus;
};

export type PosCashMovement = {
  id: string;
  registerId: string;
  businessUnitId?: string;
  type: PosCashMovementType;
  amount: number;
  reason?: string | undefined;
  operator: string;
  createdAt: string;
};

export type PosFinalizeSaleInput = {
  idempotencyKey: string;
  actorId: string;
  /** F5-D2: "só os seus" — a venda só entra no turno aberto pela própria pessoa (conferido sob a trava do turno). */
  ownerOnly?: boolean;
  businessUnitId?: string;
  items: PosSaleItem[];
  payments: PosSalePayment[];
  discount: number;
  subtotal: number;
  total: number;
  clientId?: string | undefined;
  vendor?: string | undefined;
  observations?: string | undefined;
};

export type PosCancelSaleInput = {
  id: string;
  reason: string;
  operator: string;
  actorId: string;
};
