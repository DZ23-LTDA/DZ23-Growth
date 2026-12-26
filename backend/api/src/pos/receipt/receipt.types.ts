import type { EffectiveAccess } from '../../../../shared/src/access-control.js';
import type { PosSaleV2Payment, PosSaleV2Status } from '../sales-v2/index.js';

export const RECEIPT_PAPERS = ['80mm', '58mm', 'a4'] as const;
export type ReceiptPaper = (typeof RECEIPT_PAPERS)[number];

/** Quem está pedindo: decide se o nome do cliente aparece. */
export type ReceiptViewer = { access: EffectiveAccess };

/** O que vai no comprovante. Sem custo, margem, divergência de preço, dado de cartão nem CPF completo. */
export interface PosReceipt {
  saleId: string;
  status: PosSaleV2Status;
  /** Quando a venda foi feita (a da fila sem internet: a hora do caixa, não a do envio). */
  soldAt: string;
  offline: boolean;
  /** Fuso da EMPRESA: a hora do comprovante é a dela. */
  timeZone: string;
  company: {
    name: string;
    legalName: string | null;
    /** Nome do estabelecimento, quando o terminal é de um. O documento e o endereço passam a ser os dele. */
    unit: string | null;
    document: string | null;
    address: string | null;
    phone: string | null;
  };
  terminal: string | null;
  operator: string | null;
  vendor: string | null;
  client: { name: string; document: string | null } | null;
  /** A venda tem cliente, mas quem pediu não pode ver clientes. */
  clientHidden: boolean;
  items: Array<{ name: string; qtyMilli: number; unitPriceCents: number; discountCents: number; totalCents: number }>;
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  payments: PosSaleV2Payment[];
  changeCents: number;
  observations: string | null;
  canceled: { at: string | null; reason: string | null } | null;
  /** Impressões já registradas na trilha. Zero: a próxima é a primeira via. */
  prints: number;
}

/** O que o aparelho guarda enquanto há internet, para imprimir a venda feita sem ela. */
export type ReceiptHeader = Pick<PosReceipt, 'timeZone' | 'terminal' | 'company'>;

export interface ReceiptPrintInput {
  /** Id desta impressão, criado pela tela: repetir o pedido não conta outra via. */
  printId: string;
  paper: ReceiptPaper;
  /** Só quando a via saiu no aparelho sem internet e o registro chega depois. */
  printedAt?: string | undefined;
}

export interface ReceiptPrintResult { copy: number; replayed: boolean; receipt: PosReceipt }