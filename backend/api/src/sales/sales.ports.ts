import type { SalesDocument } from '../../../shared/src/sales.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { SalesScope } from './sales.types.js';

/**
 * F2-C2: portas do domínio de vendas. Vendas não conhece o financeiro, as comissões nem o estoque:
 * fala com eles só por estas interfaces, ligadas em `app.ts` (C4). Desde a F3 o adaptador de recebíveis
 * é o do razão (`LedgerReceivablesAdapter`, F3-C1; o da F2, em JSON, saiu no corte F3-C5) — vendas não
 * mudou; comissões ficam com a C6; estoque com a F5 (até lá, `NoopInventoryPort`).
 *
 * Toda escrita recebe a transação da venda (`tx`): o efeito entra ou sai junto com o documento e a
 * auditoria. Os adaptadores são idempotentes (efeito repetido não cria segundo título/comissão).
 */
export type Scope = SalesScope;

export type ReceivableStatus = 'aberta' | 'paga' | 'cancelada' | 'vencida';

export interface SaleReceivableStatus {
  installment: number;
  receivableId: string;
  status: ReceivableStatus;
  amountCents: number;
  paidCents: number;
  dueDate: string;
}

export interface ReceivablesPort<Tx = DatabaseTransaction> {
  /** Cria uma conta a receber por parcela; `effectKey` torna a chamada idempotente. */
  createForSale(tx: Tx, input: { sale: SalesDocument; party: { id: string; name: string }; effectKey: string }): Promise<{ receivableIds: string[] }>;
  /** Cancela as contas em aberto da venda; as pagas ficam (e são contadas em `paid`). */
  cancelForSale(tx: Tx, input: { saleId: string; reason: string }): Promise<{ cancelled: number; paid: number }>;
  /** Estado das parcelas; com `tx` lê na transação de quem chama (F2-FIX1: o pagamento de comissão). */
  statusForSale(scope: Scope, saleId: string, tx?: Tx): Promise<SaleReceivableStatus[]>;
  /**
   * O mesmo para várias vendas, com o número de consultas de uma só (listas, resumos e relatórios). Venda sem parcela: lista vazia.
   * Opcional só para os dublês de teste: as leituras passam por `statusForSales`.
   */
  statusForSales?(scope: Scope, saleIds: readonly string[], tx?: Tx): Promise<Map<string, SaleReceivableStatus[]>>;
  /**
   * Valor em aberto do cliente (centavos), para o limite de crédito da venda. Com `tx` lê na
   * transação de quem chama (F2-FIX6: a venda confere o limite com a pessoa travada).
   */
  openAmountForParty(scope: Scope, partyId: string, tx?: Tx): Promise<number>;
  /**
   * FIX-O22A (T-O21-03, decisão do coordenador; substitui o `overdueAmountForParty` da FIX-O21A / R-O20-02): "Em aberto" e
   * "Vencido" do cliente (centavos), do razão, numa leitura só (a mesma transação e a mesma soma, com o corte de dia útil no fuso
   * da empresa e as mesmas origens do `openAmountForParty`): `overdueCents` soma as contas a receber vencidas de QUALQUER origem
   * (decisão R-O20-02) e nunca passa de `openCents`. Com `tx`, lê na transação de quem chama e trava a pessoa. O resumo do cliente
   * usa este quando existe; sem ele (só fakes de teste), o aberto vem de `openAmountForParty` e o vencido é aproximado pelas
   * parcelas vencidas das vendas. Opcional para não quebrar os fakes.
   */
  receivableTotalsForParty?(scope: Scope, partyId: string, tx?: Tx): Promise<{ openCents: number; overdueCents: number }>;
  /**
   * F3-H3: o dono da venda confirmada mudou (troca aprovada com `sales.approve`): os títulos EM ABERTO
   * (aberta ou vencida) da venda passam ao novo dono, na transação da venda. Pagos, cancelados e
   * apagados ficam com o dono antigo. `moved` = quantos mudaram (repetir com o mesmo dono → 0).
   */
  transferOwner(tx: Tx, input: { saleId: string; ownerId: string }): Promise<{ moved: number }>;
}

/** Situação das parcelas de cada venda: pela leitura em lote da porta ou, sem ela, uma venda por vez. */
export async function statusForSales<Tx>(port: Pick<ReceivablesPort<Tx>, 'statusForSale' | 'statusForSales'>, scope: Scope, saleIds: readonly string[],
  tx?: Tx): Promise<Map<string, SaleReceivableStatus[]>> {
  const ids = [...new Set(saleIds)];
  if (ids.length === 0) return new Map();
  if (port.statusForSales) return port.statusForSales(scope, ids, tx);
  const found = new Map<string, SaleReceivableStatus[]>();
  for (const id of ids) found.set(id, await port.statusForSale(scope, id, tx));
  return found;
}

export interface CommissionsPort<Tx = DatabaseTransaction> {
  onSaleConfirmed(tx: Tx, sale: SalesDocument): Promise<void>;
  onSaleCancelled(tx: Tx, saleId: string): Promise<void>;
}

export interface InventoryPort<Tx = DatabaseTransaction> {
  onSaleConfirmed(tx: Tx, sale: SalesDocument): Promise<void>;
  onSaleCancelled(tx: Tx, saleId: string): Promise<void>;
}

/**
 * F4-H1: notas fiscais ligadas à venda (direto pela origem `venda` ou pelo vínculo `fiscal_document_origins` do ciclo do
 * contrato e do PDV). Vendas só LÊ: mostra a nota e o estado e trava a venda com nota viva (cancelar ou trocar a
 * natureza de operação exige cancelar a nota antes: 409 SALE_LOCKED_BY_FISCAL_DOCUMENT). Com `tx` lê na transação de
 * quem chama (a venda travada).
 */
export interface SaleFiscalDocumentSummary {
  id: string;
  type: string;
  status: string;
  /** Conta para "uma nota viva por operação" (rascunho, enviando, processando, autorizada, cancelamento pendente, incerta, contingência). */
  live: boolean;
  number: string | null;
  series: string | null;
  attempt: number;
  createdAt: string;
}

export interface SaleFiscalView<Tx = DatabaseTransaction> {
  documentsForSale(scope: Scope, saleId: string, tx?: Tx): Promise<SaleFiscalDocumentSummary[]>;
  /** R-27-37: devolução com nota viva de qualquer nota da venda, inclusive de nota já cancelada. Ausente = não há devoluções. */
  liveReturnForSale?(scope: Scope, saleId: string, tx?: Tx): Promise<SaleFiscalDocumentSummary | null>;
}
