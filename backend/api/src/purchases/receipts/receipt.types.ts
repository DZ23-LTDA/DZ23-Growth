import type { CreditWithheldReason } from '../../../../shared/src/acquisition-credits.js';
import type { NoteAmountDue, NoteAmountDueSource, ReformTreatment } from '../../../../shared/src/acquisition-reform.js';
import type { PurchaseActorContext, PurchaseReadContext, PurchaseScope } from '../purchases.types.js';

/**
 * F5-C2: tipos do recebimento de compra (parcial ou total), da conferência e da entrada no estoque com custo.
 *
 * - Quantidade em milésimos inteiros (`*QtyMilli`, ADR-0007 §2.2) na UNIDADE DE COMPRA; a quantidade de estoque é
 *   `multiplyQty(qtyMilli, conversionFactor4)` ("CX com 12": 2 CX → 24,000 UN). Dinheiro em centavos inteiros.
 * - Custo de aquisição da linha = `allocatePurchaseCosts` (A5) sobre o produto da linha (quantidade × preço, meio-par),
 *   com desconto/IPI/ST da linha e frete/seguro/outras/desconto do CABEÇALHO do recebimento rateados (o cabeçalho só
 *   traz o que não veio por item). É o `valueCents` do movimento `purchase_receipt` (ADR-0007 §2.3: valor sobre o total
 *   da linha, nunca unitário × quantidade).
 * - Estados: rascunho → em_conferencia → confirmado; rascunho/em_conferencia → cancelado. Recebimento confirmado não se
 *   cancela nem se estorna por movimento: corrige-se pela devolução de compra (C5; ADR-0007 §2.5 (5)).
 * - Travas do `confirm` (ADR-0007 §2.9): T1 o recebimento (portão) → T2–T5 o `post` do razão (lote novo por `newLot`) →
 *   T6 o pedido de compra (cabeçalho e depois as linhas, por id) → T7 inserções (evento do pedido, trilha, conta a pagar
 *   pela porta da C4).
 */
export const PURCHASE_RECEIPT_STATUSES = ['rascunho', 'em_conferencia', 'confirmado', 'cancelado'] as const;
export type PurchaseReceiptStatus = (typeof PURCHASE_RECEIPT_STATUSES)[number];

export const PURCHASE_RECEIPT_SOURCES = ['manual', 'xml'] as const;
export type PurchaseReceiptSource = (typeof PURCHASE_RECEIPT_SOURCES)[number];

export const DIVERGENCE_KINDS = ['quantidade_a_mais', 'quantidade_a_menos', 'preco_diferente', 'item_nao_pedido'] as const;
export type DivergenceKind = (typeof DIVERGENCE_KINDS)[number];

/**
 * Divergência da conferência (registrada ao salvar os itens). `blocking`: precisa ser aceita por quem tem
 * `purchases.approve` antes do `confirm`; a quantidade A MENOS é informativa (o saldo do pedido fica em aberto).
 * `expected`/`received`: quantidade em texto decimal de máquina ("10.000") ou centavos em texto ("1200").
 */
export type Divergence = {
  id: string;
  kind: DivergenceKind;
  lineId: string;
  expected: string;
  received: string;
  blocking: boolean;
  acceptedAt: string | null;
  acceptedBy: string | null;
};

export interface ReceiptLot {
  code: string;
  /** AAAA-MM-DD. */
  expiresOn?: string;
  manufacturedOn?: string;
}

export interface ReceiptLineInput {
  orderLineId: string | null;
  productId: string;
  /** Na unidade de compra, em milésimos. */
  qtyMilli: number;
  purchaseUnit: string;
  /** Unidade de compra → estoque (×10⁴; "CX com 12" = 120000). */
  conversionFactor4: number;
  unitPriceCents: number;
  discountCents: number;
  ipiCents: number;
  icmsStCents: number;
  lot?: ReceiptLot;
  /** O imposto do item como está na nota de papel; só com os dados da nota (`ReceiptInvoiceInput`). */
  invoiceTax?: ReceiptInvoiceLineTax;
}

/** O que a pessoa responde de cada item. `ownUse`: a compra é para uso da empresa, e não para revender ou produzir (sem crédito automático). */
export interface ReceiptInvoiceLineTax {
  icmsCents: number;
  pisCofinsTaxed: boolean;
  ownUse: boolean;
}

export type ReceiptInvoiceSupplier = 'normal' | 'simples' | 'mei';

/** Os dados da nota de papel no recebimento feito à mão: a data decide a regra (PIS e Cofins acabam com a cobrança da CBS) e o tipo, o crédito. */
export interface ReceiptInvoiceInput {
  issuedOn: string;
  supplierRegime: ReceiptInvoiceSupplier;
}

/** O imposto da nota na linha e o crédito que o servidor calculou (já fora do `costCents`). O ICMS é o destacado ou, do Simples, o crédito permitido. */
export interface ReceiptLineInvoiceTax extends ReceiptInvoiceInput, ReceiptInvoiceLineTax {
  credits: { icmsCents: number; pisCents: number; cofinsCents: number };
}

/** Despesas do cabeçalho do recebimento: só o que NÃO veio por item (rateadas pelo líquido de cada linha). */
export interface ReceiptHeaderCosts {
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  discountCents: number;
}

export interface ReceiptLine {
  id: string;
  lineNo: number;
  orderLineId: string | null;
  productId: string;
  qtyMilli: number;
  purchaseUnit: string;
  conversionFactor4: number;
  /** Quantidade que entra no estoque (unidade do estoque), em milésimos. */
  stockQtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
  ipiCents: number;
  icmsStCents: number;
  /** Quantidade × preço unitário, meio-par (NBR 5891). */
  productCents: number;
  /** Custo de aquisição rateado (= valor do movimento de entrada). */
  costCents: number;
  lot: ReceiptLot | null;
  /** Depois do confirm: o movimento `purchase_receipt` do razão (a C5 devolve por ele) e o lote. */
  stockMovementId: string | null;
  lotId: string | null;
  /**
   * F5-C3: nItem da NF-e recebida (recebimento de origem `xml`). Preenchido: `productCents` é o vProd do XML (o total da
   * linha, ADR-0007 §2.3) e `unitPriceCents` é só a referência (vProd ÷ quantidade, meio-par) para a divergência de preço.
   */
  xmlItemNumber?: number | null;
  /** FIX-CUSTO-2027: CBS, IBS e Imposto Seletivo da linha, só na entrada por XML de nota emitida desde o início da cobrança da CBS. */
  reform?: ReceiptLineReform;
  /** Recebimento feito à mão com os dados da nota de papel (`receipt-credits.ts`). */
  invoiceTax?: ReceiptLineInvoiceTax;
}

/**
 * FIX-CUSTO-2027 (R-F6-35): os impostos por fora da linha, gravados à parte em `purchase_receipt_line_reform_taxes` (só inserção).
 * O crédito de CBS e IBS fica SEPARADO do de ICMS, PIS e COFINS e nasce `a_confirmar`: não é saldo disponível (a apropriação é da F8).
 * `payableCents` = a parte da linha no valor cobrado pelo fornecedor (Σ das linhas = valor devido da nota): a devolução abate por ela.
 */
export interface ReceiptLineReform {
  issuedOn: string;
  treatment: ReformTreatment;
  cbsCents: number;
  ibsCents: number;
  monoCbsCents: number;
  monoIbsCents: number;
  selectiveCents: number;
  /** Quanto desses impostos já está dentro do `costCents` da linha. */
  addedToCostCents: number;
  cbsCreditCents: number;
  ibsCreditCents: number;
  creditStatus: 'a_confirmar' | 'sem_credito';
  payableCents: number;
  /**
   * `informado`: a pessoa informou o valor cobrado no recebimento feito à mão, sem a nota (FIX-F6-RISCO b). `digitado`: o valor da compra como
   * digitado, guardado porque o custo do estoque saiu menor (crédito de imposto). Nos dois, só `payableCents` tem valor.
   */
  amountDueSource: Exclude<NoteAmountDueSource, 'vnf'> | 'informado' | 'digitado';
}

/**
 * F5-C3: o recebimento em MODO XML — linhas e custo TRAVADOS vindos da nota recebida (quantidade, fator, produto,
 * desconto, IPI, ST e o custo de aquisição já rateado pelo `allocatePurchaseCosts` com os valores do XML). O serviço do
 * recebimento grava e confirma numa transação de quem chama (a entrada por XML, que já travou a nota): T1 o recebimento
 * (nasce aqui) → T2–T5 o `post` do razão → T6 o pedido → T7 inserções. Ids determinísticos (a prévia da C3 calcula as
 * mesmas divergências que o confirm grava).
 */
export interface XmlReceiptDraft {
  receiptId: string;
  purchaseOrderId: string | null;
  supplierPartyId: string;
  locationId: string;
  receivedFiscalDocumentId: string;
  /** Conta a pagar que a nota já tem (F4): o recebimento só liga; sem ela, a porta da C4 (se ligada) cria. */
  notePayableDocumentId: string | null;
  /** FIX-CUSTO-2027: o valor devido lido do XML nesta entrada (a conta da nota nasce por ele). */
  noteAmountDue?: NoteAmountDue;
  /** Despesas do cabeçalho do XML que não vieram por item (já rateadas nas linhas). */
  header: ReceiptHeaderCosts;
  lines: Array<Omit<ReceiptLine, 'stockMovementId' | 'lotId'> & { xmlItemNumber: number }>;
  acceptedDivergenceIds: string[];
  idempotencyKey: string;
  requestFingerprint: string;
  confirmFingerprint: string;
}

/**
 * FIX-F6-RISCO b (R-F6-46): o valor cobrado do recebimento feito à mão desde o início da cobrança da CBS, em que a CBS e o IBS são cobrados por fora
 * e o custo digitado não os contém. Sem ele, a conta sai pelo custo e fica marcada como "não informado". Ausente = não se aplica.
 */
export type ReceiptChargedAmount = { status: 'nao_informado'; message?: string } | { status: 'informado'; chargedCents?: number };

/** O crédito de imposto do recebimento feito à mão, para quem vê custo. Ausente = o regime não tem crédito. */
export type ReceiptAcquisitionCredit = { status: 'calculado' | 'nao_informado' | 'sem_credito'; message: string;
  /** O regime credita PIS e Cofins: a nota emitida antes deste dia (o fim deles) pede a situação de cada item. Ausente = não perguntar. */
  asksPisCofinsBefore?: string;
  /** Itens que ficaram sem um crédito que a compra comum daria (produto com imposto pago na fábrica, sem NCM, uso da empresa), com o que conferir. */
  items?: Array<{ lineId: string; reason: CreditWithheldReason; message: string }> };

export interface Receipt {
  id: string;
  purchaseOrderId: string | null;
  supplierPartyId: string;
  locationId: string;
  businessUnitId: string | null;
  status: PurchaseReceiptStatus;
  source: PurchaseReceiptSource;
  header: ReceiptHeaderCosts;
  goodsCents: number;
  totalCostCents: number;
  lines: ReceiptLine[];
  divergences: Divergence[];
  /** Reservado para a C3 (nota recebida) e para a C4 (conta a pagar). */
  receivedFiscalDocumentId: string | null;
  payableDocumentId: string | null;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string | null;
  confirmedAt: string | null;
  confirmedBy: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
}

/** Como guardado: o que a API mostra mais as chaves (nunca saem na resposta). */
export type ReceiptRecord = Receipt & {
  idempotencyKey: string;
  requestFingerprint: string;
  confirmIdempotencyKey: string | null;
  confirmFingerprint: string | null;
};

export interface ReceiptStartInput {
  purchaseOrderId: string | null;
  supplierPartyId: string;
  locationId: string;
}

export interface ReceiptStockEffect {
  lineId: string;
  productId: string;
  /** Quantidade de estoque (convertida). */
  qtyMilli: number;
  /** Custo de aquisição INFORMADO (entra no hash). */
  valueCents: number;
  /** Custo médio da empresa depois da entrada, ESTIMADO na posição de agora ("11.0000"); fora do hash (R-F5-04). */
  estimatedAverageCost: string;
}

/**
 * O efeito como a prévia devolve: sem custo para quem não vê custo (R-F5-08) e, FIX-O14A (R3-M-02), sem o custo médio estimado
 * quando o produto está em contagem cega e quem pede não aprova inventário (`blindCount: true`).
 */
export type ReceiptStockEffectView = Pick<ReceiptStockEffect, 'lineId' | 'productId' | 'qtyMilli'> & Partial<Pick<ReceiptStockEffect, 'valueCents' | 'estimatedAverageCost'>>
  & { blindCount?: true };

/** FIX-O14A (R3-B-05, R3-B-01): a nota que entrou por XML como sai na API — recebimento e pedido só para quem os alcança. */
export interface ReceiptEnteredNoteView {
  id: string;
  accessKey: string;
  /** FIX-F6-FINAL: com a hora do estabelecimento da nota (`…T23:30:00.000-05:00`): o dia que a tela mostra é o do texto. */
  issuedAt: string | null;
  enteredBy: 'entrada_xml';
  receiptId?: string | null;
  purchaseOrderId?: string | null;
  totalCents?: number;
}

export interface ReceiptPreview {
  receipt: Receipt;
  stockEffects: ReceiptStockEffectView[];
  previewHash: string;
  /** R-F5-08: false → `valueCents`, `estimatedAverageCost` e os valores do recebimento são omitidos. */
  costVisible: boolean;
  /** FIX-F6-RISCO b: só no recebimento feito à mão, sem nota, de 2027 em diante: falta informar o valor cobrado. Fora do hash. */
  chargedAmount?: ReceiptChargedAmount;
  /** Recebimento feito à mão em aberto: o que aconteceu com o crédito de imposto. Fora do hash. */
  acquisitionCredit?: ReceiptAcquisitionCredit;
  /** Divergências que precisam de aceite (purchases.approve) antes do confirm. */
  pendingDivergenceIds: string[];
  canAcceptDivergences: boolean;
  /** FIX-O14A (R3-M-02): alguma linha saiu sem o custo médio estimado por contagem cega ativa. */
  blindCountActive?: true;
  /**
   * FIX-O14A (R3-B-01, só aviso, fora do hash): notas do mesmo fornecedor que JÁ entraram por XML antes da abertura deste
   * recebimento manual (rascunho/em conferência) — confirmar pode dar a mesma mercadoria e a mesma conta duas vezes. O confirm não
   * recusa (decisão da FIX-O13A); a pessoa confere, cancela ou segue. Só as referências que alcança; `hiddenEnteredNotesBefore`
   * conta as notas com recebimento/pedido fora do alcance. Ausente: não se aplica (outra origem/situação ou sem a porta).
   */
  enteredNotesBefore?: ReceiptEnteredNoteView[];
  hiddenEnteredNotesBefore?: number;
}

export interface ReceiptConfirmInput {
  previewHash: string;
  idempotencyKey: string;
  acceptedDivergenceIds: string[];
  /** FIX-F6-RISCO b: quanto o fornecedor cobrou, com CBS e IBS (só no recebimento feito à mão, sem nota, de 2027 em diante). */
  chargedCents?: number;
}

export interface ConfirmedMovement {
  lineId: string;
  movementId: string;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  valueCents: number;
  /**
   * Posição real da empresa depois da entrada (o valor real que substitui o estimado da prévia). Na repetição (`replayed`)
   * vem `null`: o valor real foi devolvido na primeira confirmação e está no razão (movimento `movementId`).
   */
  companyQtyMilli: number | null;
  companyValueCents: number | null;
  averageUnitCost: string | null;
}

/** FIX-F5-O3 (B1, R-F5-08): o movimento como sai para quem não pode ver custo (sem valor do movimento, valor e custo médio da empresa). */
export type ConfirmedMovementView = Omit<ConfirmedMovement, 'valueCents' | 'companyQtyMilli' | 'companyValueCents' | 'averageUnitCost'>
  & Partial<Pick<ConfirmedMovement, 'valueCents' | 'companyQtyMilli' | 'companyValueCents' | 'averageUnitCost'>>
  /** FIX-O14A: sem a posição da empresa (quantidade, valor, custo médio) por contagem cega ativa do produto. */
  & { blindCount?: true };

export interface ReceiptConfirmResult {
  receipt: Receipt;
  movements: ConfirmedMovementView[];
  orderStatus: string | null;
  replayed: boolean;
  chargedAmount?: ReceiptChargedAmount;
}

/** O recebimento como a porta de conta a pagar (C4) recebe, na transação do confirm. */
export type ConfirmedReceipt = Receipt & { purchaseOrderNumber: string | null; paymentTerms: Array<{ days: number; percentPpm: number }> | null;
  /** FIX-CUSTO-2027: valor devido lido do XML na própria entrada; ausente = o gravado na captura da nota. */
  noteAmountDue?: NoteAmountDue;
  /** FIX-F6-RISCO b: a conta sai pelo valor cobrado; `fromNote` = lido da nota a que o recebimento está sendo ligado agora. */
  charged?: { cents: number; fromNote: boolean } | 'nao_informado' };

/**
 * Porta da conta a pagar do recebimento (a C4 liga). Chamada na MESMA transação do confirm, depois do estoque e do
 * pedido (T7). Sem porta, nada acontece (nenhum título). Devolve a conta criada ou ligada.
 * F5-C4: `payableDocumentId: null` = nenhuma conta (recebimento de total zero, bonificação). `afterConfirm` (opcional) roda
 * em TODO confirm, depois da conta — também quando a nota já tinha conta e `ensurePayable` não foi chamada —: o último custo
 * de compra e o alerta de alta.
 */
export interface ReceiptPayablePort<Tx> {
  ensurePayable(tx: Tx, ctx: PurchaseActorContext, receipt: ConfirmedReceipt): Promise<{ payableDocumentId: string | null; created: boolean }>;
  afterConfirm?(tx: Tx, ctx: PurchaseActorContext, receipt: ConfirmedReceipt): Promise<unknown>;
  /**
   * FIX-O11A (REQ-F5-011, caminho inverso): as notas recebidas do fornecedor que JÁ viraram conta pela tela da F4 e ainda não
   * têm recebimento ligado (mesma janela de 90 dias). Chamada no confirm do recebimento MANUAL antes do estoque: havendo alguma,
   * a confirmação recusa (409 PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE) — a conta `compra` seria a segunda da mesma compra. Trava as
   * notas candidatas (a conta da F4 em corrida espera). Ausente: nenhuma conferência.
   */
  openNotePayables?(tx: Tx, scope: PurchaseScope, input: { receiptId: string; supplierPartyId: string; at: string }): Promise<ReceiptOpenNotePayable[]>;
  /**
   * FIX-O13A (R2-M-01, o caminho que sobrou do M-03): as notas recebidas do fornecedor que JÁ entraram no estoque pela entrada
   * por XML (com a conta da nota) DEPOIS de o recebimento manual ser aberto (`openedAt`) e que ninguém marcou como "outra
   * compra" para ESTE recebimento (mesma janela de 90 dias; com pedido no recebimento E na entrada, a conferência do pedido decide e a nota não aparece). Chamada no confirm do recebimento
   * MANUAL em conferência antes do estoque: havendo alguma, a confirmação recusa (409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED) —
   * seriam duas entradas e duas contas da mesma compra. Trava TODAS as notas do fornecedor na janela (ordem de id) ANTES das
   * outras travas do confirm. Ausente: nenhuma conferência.
   */
  enteredNotes?(tx: Tx, scope: PurchaseScope, input: { receiptId: string; supplierPartyId: string; purchaseOrderId: string | null; openedAt: string; at: string }):
    Promise<ReceiptEnteredNote[]>;
  /**
   * FIX-O14A (R3-B-01, só aviso): o complemento de `enteredNotes` — as notas do fornecedor que entraram por XML ANTES (ou junto)
   * da abertura do recebimento manual (`openedAt`), mesma janela e mesmas exclusões. Leitura SEM trava (prévia). Ausente: sem aviso.
   */
  enteredNotesBefore?(tx: Tx, scope: PurchaseScope, input: { receiptId: string; supplierPartyId: string; purchaseOrderId: string | null; openedAt: string; at: string }):
    Promise<ReceiptEnteredNote[]>;
}

/** FIX-O13A: nota recebida do fornecedor que já entrou no estoque pela entrada por XML (o recebimento de origem `xml` dela). */
export interface ReceiptEnteredNote {
  id: string;
  accessKey: string;
  issuedAt: string | null;
  /** FIX-F6-FINAL: fuso do estabelecimento da nota (só para escrever a hora; não sai na API). */
  timeZone?: string | null;
  totalCents: number | null;
  /** O recebimento de origem `xml` que a entrada por XML criou para a nota. */
  receiptId: string | null;
  purchaseOrderId: string | null;
}

/** FIX-O11A: nota recebida com conta da F4 em aberto para o recebimento manual. */
export interface ReceiptOpenNotePayable {
  id: string;
  accessKey: string;
  issuedAt: string | null;
  /** FIX-F6-FINAL: fuso do estabelecimento da nota (só para escrever a hora; não sai na API). */
  timeZone?: string | null;
  totalCents: number | null;
  payableDocumentId: string;
}

export type ReceiptListQuery = {
  /** FIX-F6-RISCO b: só os feitos à mão, confirmados, que nunca receberam a nota. */
  withoutNote?: boolean;
  status?: PurchaseReceiptStatus;
  purchaseOrderId?: string;
  createdBy?: string;
  visibleBusinessUnitIds: readonly string[] | 'all';
  limit: number;
  offset: number;
};

export type { PurchaseActorContext, PurchaseReadContext, PurchaseScope };
