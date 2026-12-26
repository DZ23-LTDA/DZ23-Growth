import type { PurchaseActorContext, PurchaseReadContext, PurchaseScope } from '../purchases.types.js';

/**
 * F5-C5: tipos da devolução de compra (mercadoria de um recebimento confirmado que volta ao fornecedor).
 *
 * - Quantidade em milésimos inteiros na UNIDADE DO ESTOQUE (a quantidade que entrou pela linha do recebimento,
 *   `stockQtyMilli`); dinheiro em centavos inteiros.
 * - Valor pelo CUSTO DA ENTRADA original: `proportionalValue` (a parte que completa a quantidade leva o resto), limitado ao
 *   valor em estoque (`applyValuedOutflow`, ADR-0007 §2.5 (3)); quem calcula é o razão — o serviço NUNCA manda valor. A
 *   diferença (desejado − efetivo, com sinal) fica na linha e fora do razão.
 * - `previewHash` cobre o recebimento (id e versão), as linhas pedidas, as quantidades e o já devolvido de cada linha (o
 *   que a pessoa decide e o estado em que decidiu); NÃO cobre valor efetivo nem diferença (derivados do custo médio,
 *   R-F5-04: aparecem como estimados e são recalculados na confirmação).
 * - Travas do `confirm` (ADR-0007 §2.9): T1 `purchase_returns` (a inserção é a reivindicação da chave; o recebimento de
 *   origem só é LIDO) → T2–T5 o `post` do razão → T6 a conta do recebimento (parcelas travadas pela F3) → T7 inserções
 *   (linhas, confirmação, trilha).
 */
export const PURCHASE_RETURN_STATUSES = ['registrando', 'confirmada'] as const;
export type PurchaseReturnStatus = (typeof PURCHASE_RETURN_STATUSES)[number];

/**
 * Efeito no título: abatimento da parcela em aberto da conta do recebimento, crédito do fornecedor (título a receber) ou
 * os dois; `sem_valor` = a devolução saiu por 0 (custo desconhecido); `sem_financeiro` = a porta financeira não está ligada.
 */
export const PURCHASE_RETURN_FINANCE_OUTCOMES = ['abatimento', 'credito_fornecedor', 'misto', 'sem_valor', 'sem_financeiro'] as const;
export type PurchaseReturnFinanceOutcome = (typeof PURCHASE_RETURN_FINANCE_OUTCOMES)[number];

/** A NF-e de devolução de compra ainda não existe no emissor (F4 sem a origem `devolucao_compra`). */
export const PURCHASE_RETURN_FISCAL_NOTE_PENDING = 'pendente_fase_futura' as const;
export type PurchaseReturnFiscalNoteStatus = typeof PURCHASE_RETURN_FISCAL_NOTE_PENDING;
export const PURCHASE_RETURN_FISCAL_NOTE_MESSAGE =
  'Emissão da nota de devolução de compra chega em fase futura. A devolução foi registrada com a pendência; emita a nota de devolução com o seu contador por enquanto.';

export interface PurchaseReturnFiscalNote {
  status: PurchaseReturnFiscalNoteStatus;
  available: false;
  message: string;
}

export interface PurchaseReturnLineInput {
  receiptLineId: string;
  /** Na unidade do estoque, em milésimos (> 0). */
  qtyMilli: number;
}

export interface PurchaseReturnPreviewInput {
  receiptId: string;
  lines: PurchaseReturnLineInput[];
}

export interface PurchaseReturnConfirmInput extends PurchaseReturnPreviewInput {
  reason?: string;
  previewHash: string;
  idempotencyKey: string;
}

export interface PurchaseReturnPreviewLine {
  receiptLineId: string;
  productId: string;
  lotId: string | null;
  /** Quantidade que entrou pela linha do recebimento (unidade do estoque). */
  receivedQtyMilli: number;
  alreadyReturnedQtyMilli: number;
  qtyMilli: number;
  /**
   * Disponível no depósito × lote da entrada agora (em mãos − reservado − bloqueado). FIX-O14A (R3-M-01): ausente quando o produto
   * está em contagem cega no depósito e quem pede não aprova inventário (`blindCount: true`).
   */
  availableQtyMilli?: number;
  /** A confirmação vai recusar (409 INVENTORY_INSUFFICIENT_STOCK) se nada mudar. Ausente junto com `availableQtyMilli`. */
  insufficientStock?: boolean;
  /** FIX-O14A: a linha perdeu campos pela contagem cega (disponível e/ou estimados). */
  blindCount?: true;
  /** Custo (só para quem vê custo, R-F5-08), ESTIMADO na posição de agora; fora do hash. */
  entryValueCents?: number;
  desiredValueCents?: number;
  estimatedValueCents?: number;
  estimatedCostDifferenceCents?: number;
  /** FIX-CUSTO-2027: a parte da conta do fornecedor que volta (nota de 2027 em diante); ausente = o valor que sai do estoque. */
  payableValueCents?: number;
}

/**
 * FIX-REV-B M2 (R-F6-46): o que a devolução não consegue acertar sozinha na conta do fornecedor, com o valor e o que fazer.
 * `sobra_em_aberto`: devolvendo tudo, a conta ainda fica com `cents` em aberto; `credito_menor`: a parte já paga volta `cents` a menos;
 * `conta_renegociada`: a conta foi trocada por outra no Financeiro, que segue com `cents` em aberto; `nota_cobra_mais`: a nota ligada cobra
 * `cents` a mais do que a conta. Produto em contagem cega para quem não aprova inventário: sem `cents`, com mensagem sem número.
 */
export interface PurchaseReturnFinanceNotice {
  kind: 'sobra_em_aberto' | 'credito_menor' | 'conta_renegociada' | 'nota_cobra_mais';
  cents?: number;
  message: string;
}

export interface PurchaseReturnPreview {
  receiptId: string;
  supplierPartyId: string;
  locationId: string;
  businessUnitId: string | null;
  lines: PurchaseReturnPreviewLine[];
  previewHash: string;
  costVisible: boolean;
  estimatedValueCents?: number;
  estimatedCostDifferenceCents?: number;
  finance: {
    payableDocumentId: string | null;
    /** A porta financeira está ligada (sem ela, nada é lançado no título). */
    financeWired: boolean;
    estimatedAbatementCents?: number;
    estimatedSupplierCreditCents?: number;
    /** FIX-REV-B M2: a conta não fecha com a devolução (nada é baixado por chute). Fora do hash; ausente = nada a avisar. */
    notices?: PurchaseReturnFinanceNotice[];
  };
  fiscalNote: PurchaseReturnFiscalNote;
  /** FIX-O14A (R3-M-01): alguma linha saiu sem número por contagem cega ativa (os totais estimados saem junto quando é na empresa). */
  blindCountActive?: true;
}

export interface PurchaseReturnLine {
  id: string;
  lineNo: number;
  receiptLineId: string;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  stockMovementId: string;
  /** Valor efetivo que saiu do estoque. */
  valueCents: number;
  /** Desejado (custo da entrada) − efetivo, com sinal. */
  costDifferenceCents: number;
  /**
   * FIX-CUSTO-2027: quanto a linha volta na conta do fornecedor, proporcional ao que ele cobrou pela linha na entrada (`reform.payableCents`,
   * com CBS e IBS; a última devolução leva o resto). null/ausente = nota de 2026 ou recebimento manual: a conta volta pelo `valueCents`.
   */
  payableValueCents?: number | null;
}

export interface PurchaseReturn {
  id: string;
  receiptId: string;
  supplierPartyId: string;
  locationId: string;
  businessUnitId: string | null;
  status: PurchaseReturnStatus;
  reason: string | null;
  valueCents: number;
  costDifferenceCents: number;
  /** FIX-CUSTO-2027: Σ das linhas (nota de 2027 em diante): o valor do abatimento e do crédito do fornecedor. null/ausente = `valueCents`. */
  payableValueCents?: number | null;
  payableDocumentId: string | null;
  financeOutcome: PurchaseReturnFinanceOutcome | null;
  abatedCents: number;
  supplierCreditCents: number;
  creditDocumentId: string | null;
  fiscalNoteStatus: PurchaseReturnFiscalNoteStatus;
  lines: PurchaseReturnLine[];
  createdBy: string;
  createdAt: string;
  confirmedAt: string | null;
}

/** Como guardado: o que a API mostra mais a chave (nunca sai na resposta). */
export type PurchaseReturnRecord = PurchaseReturn & { idempotencyKey: string; requestFingerprint: string };

export interface PurchaseReturnConfirmResult {
  purchaseReturn: PurchaseReturn;
  replayed: boolean;
  fiscalNote: PurchaseReturnFiscalNote;
}

export type PurchaseReturnListQuery = {
  receiptId?: string;
  createdBy?: string;
  visibleBusinessUnitIds: readonly string[] | 'all';
  limit: number;
  offset: number;
};

/* ------------------------------------------------------------------------------------------------
 * Porta financeira (efeito no título)
 * ---------------------------------------------------------------------------------------------- */

export interface PurchaseReturnFinanceInput {
  returnId: string;
  receiptId: string;
  /** Conta a pagar do recebimento (C4); null = o recebimento não tem conta (tudo vira crédito do fornecedor). */
  payableDocumentId: string | null;
  supplierPartyId: string;
  /** Valor EFETIVO da devolução (o que saiu do estoque); na nota de 2027 em diante, a parte do que o fornecedor cobrou (FIX-CUSTO-2027). */
  amountCents: number;
}

export interface PurchaseReturnFinanceResult {
  outcome: Exclude<PurchaseReturnFinanceOutcome, 'sem_financeiro'>;
  abatedCents: number;
  supplierCreditCents: number;
  creditDocumentId: string | null;
}

/**
 * Efeito da devolução no título (ADR-0006, mesmo mecanismo da devolução da F3, papel "crédito do fornecedor"): abatimento
 * nas parcelas em aberto da conta do recebimento (baixa SEM caixa, fonte `devolucao`) até o aberto; o que passar vira
 * crédito do fornecedor (título a receber). Chamada na MESMA transação do confirm, depois do estoque (T6: trava as parcelas).
 */
export interface PurchaseReturnFinancePort<Tx> {
  /** Estimativa da prévia, sem trava: o aberto da conta (0 se paga, cancelada ou inexistente). */
  openCents(tx: Tx, scope: PurchaseScope, payableDocumentId: string): Promise<number>;
  /** FIX-REV-B M2: os fatos da conta para os avisos da prévia, sem trava. Ausente: sem aviso. */
  accountFacts?(tx: Tx, scope: PurchaseScope, input: { payableDocumentId: string; receivedFiscalDocumentId: string | null }): Promise<PurchaseReturnAccountFacts>;
  record(tx: Tx, ctx: PurchaseActorContext, input: PurchaseReturnFinanceInput): Promise<PurchaseReturnFinanceResult>;
}

export interface PurchaseReturnAccountFacts {
  openCents: number;
  /** Parcelas que valem (sem as canceladas e renegociadas), menos os descontos já dados na baixa. */
  totalCents: number;
  /** Em aberto nas contas que nasceram da renegociação desta (0 = não foi renegociada, ou a nova já foi paga). */
  renegotiatedOpenCents: number;
  /** Quanto a nota ligada cobra, com CBS e IBS (nota de 2027 em diante já lida); null = não se sabe ou não se aplica. */
  noteDueCents: number | null;
}

export type { PurchaseActorContext, PurchaseReadContext, PurchaseScope };
