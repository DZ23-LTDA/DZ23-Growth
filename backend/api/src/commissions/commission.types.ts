import type { CommissionTaxBase, SaleTaxSplit } from '../../../shared/src/price-tax.js';
import type { CommissionBase } from '../pricing/index.js';

/**
 * F2-C6: comissão automática da venda (domínio `commissions`).
 *
 * Dinheiro em centavos inteiros (`Cents`), percentual em pontos-base (`Bp`), datas `AAAA-MM-DD`.
 * No banco (migração 20261202001200_f2_comissoes.sql): `numeric(14,2)` e `date`.
 *
 * Uma entrada por linha da venda (`comissao`, valor ≥ 0) e, se a venda for cancelada depois de a
 * comissão ser paga (no todo ou em parte), um `estorno` negativo do que foi pago, que abate no
 * próximo pagamento. `paidCents` é o quanto da entrada já entrou em pagamentos não cancelados.
 * O liberado não é gravado: sai da leitura (`releasedCents`), pela base da regra (faturamento:
 * tudo na confirmação; recebimento: proporcional ao recebido).
 */
export const COMMISSION_ENTRY_KINDS = ['comissao', 'estorno'] as const;
export type CommissionEntryKind = (typeof COMMISSION_ENTRY_KINDS)[number];

export const COMMISSION_ENTRY_STATUSES = ['prevista', 'paga', 'estornada'] as const;
export type CommissionEntryStatus = (typeof COMMISSION_ENTRY_STATUSES)[number];

export const COMMISSION_PAYOUT_STATUSES = ['aberto', 'pago', 'cancelado'] as const;
export type CommissionPayoutStatus = (typeof COMMISSION_PAYOUT_STATUSES)[number];

export const COMMISSION_PAGE_SIZE_MAX = 200;

export type CommissionScope = { tenantId: string; companyId: string };

/** R27 (D3): a base que a empresa escolheu e a separação gravada do preço da venda (`null`: venda sem ela). */
export type CommissionSaleTaxes = { base: CommissionTaxBase; split: SaleTaxSplit | null };

/** Entrada a gravar (o motor calcula; o banco dá id e datas). */
export interface CommissionEntryDraft {
  saleId: string;
  saleNumber: number;
  saleIssueDate: string;
  saleItemId: string;
  itemId: string;
  salespersonId: string;
  ruleId: string | null;
  kind: CommissionEntryKind;
  baseMode: CommissionBase;
  baseCents: number;
  percentBp: number;
  amountCents: number;
  ownerId: string;
  /** Só no estorno: a comissão estornada. */
  reversedEntryId: string | null;
  /** R27 (D3): dito só quando a base saiu do valor sem CBS e IBS; ausente = o preço combinado. */
  taxBase?: Exclude<CommissionTaxBase, 'combinado'>;
}

export interface CommissionEntry extends CommissionEntryDraft {
  id: string;
  paidCents: number;
  status: CommissionEntryStatus;
  createdAt: string;
  updatedAt: string;
}

/** Entrada como sai na API: com o liberado e o que falta pagar calculados na leitura. */
export interface CommissionEntryView extends CommissionEntry {
  releasedCents: number;
  payableCents: number;
}

export interface CommissionPayout {
  id: string;
  salespersonId: string;
  periodFrom: string;
  periodTo: string;
  dueDate: string;
  totalCents: number;
  /** Título a pagar no recurso `finance` (workspace_records). */
  payableRecordId: string;
  status: CommissionPayoutStatus;
  idempotencyKey: string;
  ownerId: string;
  entryCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CommissionPayoutLine { entryId: string; amountCents: number }

export interface CommissionSummaryRow {
  salespersonId: string;
  salespersonName: string;
  entryCount: number;
  /** Comissões não estornadas (o que se espera pagar). */
  expectedCents: number;
  /** Liberado (estornos entram negativos). */
  releasedCents: number;
  paidCents: number;
  /** Liberado − pago. */
  payableCents: number;
}

export type CommissionErrorCode =
  | 'COMMISSION_INVALID'
  | 'COMMISSION_PERIOD_INVALID'
  | 'COMMISSION_SALESPERSON_NOT_FOUND'
  | 'COMMISSION_SALESPERSON_MISMATCH'
  | 'COMMISSION_NOTHING_TO_PAY'
  | 'COMMISSION_IDEMPOTENCY_KEY_REUSED'
  | 'COMMISSION_PAYOUT_NOT_FOUND'
  | 'COMMISSION_PAYOUT_NOT_OPEN'
  | 'COMMISSION_PAYOUT_ALREADY_PAID'
  | 'COMMISSION_PAYOUT_HAS_REVERSED_SALE'
  | 'COMMISSION_PAYOUT_PAYABLE_MISSING'
  | 'COMMISSION_PAYOUT_PARTIALLY_PAID';

const errors: Record<CommissionErrorCode, { status: number; message: string }> = {
  COMMISSION_INVALID: { status: 422, message: 'Comissão inválida: confira valores, percentual (0 a 100 %) e datas.' },
  COMMISSION_PERIOD_INVALID: { status: 422, message: 'O fim do período vem antes do início. Corrija as datas.' },
  COMMISSION_SALESPERSON_NOT_FOUND: { status: 422, message: 'Vendedor não encontrado nesta empresa. Escolha um vendedor da lista.' },
  COMMISSION_SALESPERSON_MISMATCH: { status: 422, message: 'O vendedor informado não é o da venda. Recarregue a venda e tente de novo.' },
  COMMISSION_NOTHING_TO_PAY: { status: 422, message: 'Não há comissão liberada a pagar neste período. Confira o período ou espere o recebimento das vendas.' },
  COMMISSION_IDEMPOTENCY_KEY_REUSED: { status: 409, message: 'Esta chave já foi usada em outro pagamento (vendedor, período ou vencimento diferentes). Gere outra chave.' },
  COMMISSION_PAYOUT_NOT_FOUND: { status: 404, message: 'Pagamento de comissão não encontrado. Atualize a lista e tente de novo.' },
  COMMISSION_PAYOUT_NOT_OPEN: { status: 409, message: 'Este pagamento não está em aberto. Atualize a lista.' },
  COMMISSION_PAYOUT_ALREADY_PAID: { status: 409, message: 'O título deste pagamento já foi pago no Financeiro. Estorne o pagamento lá primeiro.' },
  COMMISSION_PAYOUT_HAS_REVERSED_SALE: { status: 409, message: 'Este pagamento inclui comissão de venda cancelada, já compensada por estorno. Não dá para cancelar; ajuste no próximo pagamento.' },
  COMMISSION_PAYOUT_PARTIALLY_PAID: { status: 409, message: 'O título deste pagamento já tem valor pago no Financeiro. Estorne a baixa lá primeiro e depois cancele o pagamento.' },
  COMMISSION_PAYOUT_PAYABLE_MISSING: { status: 409, message: 'O título deste pagamento não está mais no Financeiro, então não dá para saber se a comissão foi paga. Nada foi desfeito; peça ao suporte do DZ23 para conferir.' },
};

/** Erro de domínio: `{ code, message }` com próxima ação; o tratador de erros usa `statusCode`. */
export class CommissionError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: CommissionErrorCode, readonly details: Record<string, unknown> = {}) {
    super(errors[code].message);
    this.name = 'CommissionError';
    this.statusCode = errors[code].status;
  }
}
