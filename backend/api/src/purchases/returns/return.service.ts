import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { applyValuedOutflow, proportionalValue } from '../../../../shared/src/inventory-math.js';
import { formatBRL } from '../../../../shared/src/money.js';
import { MAX_QTY_MILLI } from '../../../../shared/src/quantity.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { availabilityKey, canViewInventoryCost, withoutCostFields } from '../../inventory/ledger/index.js';
import { InventoryCountInProgressError, NO_BLIND_SCOPE, refuseDuringBlindCount, withBlindShortage } from '../../plugins/inventory-blind-count.js';
import { hideBlindFields, purchaseBlindScope } from '../purchase-blind-count.js';
import { purchaseViewIsOwnOnly } from '../purchase-access.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { isConcurrencyFailure } from '../purchases.errors.js';
import { PurchaseRepositoryConflict } from '../orders/order.types.js';
import { PurchaseReturnError } from './return.errors.js';
import { PURCHASE_RETURN_FISCAL_NOTE_MESSAGE, PURCHASE_RETURN_FISCAL_NOTE_PENDING } from './return.types.js';

import type { AccessAction } from '../../access-control/access.types.js';
import type { BlindScope } from '../../plugins/inventory-blind-count.js';
import type { StockMovementRequest } from '../../inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseReadContext, PurchaseScope } from '../purchases.types.js';
import type { ReceiptLine, ReceiptRecord } from '../receipts/receipt.types.js';
import type { PurchaseReturnBackend } from './return.backend.js';
import type { ReturnedLineTotals } from './return.repository.js';
import type {
  PurchaseReturn, PurchaseReturnAccountFacts, PurchaseReturnConfirmInput, PurchaseReturnConfirmResult, PurchaseReturnFinanceNotice, PurchaseReturnFinanceOutcome, PurchaseReturnFinancePort, PurchaseReturnFiscalNote,
  PurchaseReturnLine, PurchaseReturnLineInput, PurchaseReturnPreview, PurchaseReturnPreviewInput, PurchaseReturnPreviewLine, PurchaseReturnRecord,
} from './return.types.js';

/**
 * F5-C5: serviço da devolução de compra (mercadoria de um recebimento confirmado que volta ao fornecedor).
 *
 * Ações (significado da A1 em `purchases`): ver e prévia = `view`; confirmar = `approve` (confirmação vinculada, regra 6:
 * permissão, prévia e `previewHash`). O alcance é o do recebimento de origem: recebimento de outra empresa, de unidade fora
 * do alcance ou de outro dono com "só os seus" → 404 igual ao inexistente, ANTES de qualquer erro de estado.
 *
 * Valor: o razão calcula (ADR-0007 §2.5 (3)) — `proportionalValue` sobre o custo da entrada original (a parte que completa a
 * quantidade leva o resto), limitado ao valor em estoque (`applyValuedOutflow`; a devolução que zera a posição leva o valor
 * inteiro). O serviço NUNCA manda valor; grava o efetivo e a diferença (`costDifferenceCents`, com sinal) que o razão
 * devolve. A prévia mostra os dois como ESTIMADOS (fora do hash, R-F5-04).
 *
 * Conta do fornecedor (FIX-CUSTO-2027, R-F6-35): na nota de 2027 em diante o custo e o valor cobrado são diferentes (CBS e IBS vão por
 * fora e o ICMS recuperado sai do custo). A conta volta pela parte do que o fornecedor COBROU por aquela linha (`payableValueCents`), não
 * pelo valor que sai do estoque. Nota de 2026 e recebimento manual: a conta volta pelo valor do estoque, como sempre.
 *
 * `confirm` — uma transação, travas na ordem T1–T7 da ADR-0007 §2.9:
 *   T1 `purchase_returns`: a inserção do cabeçalho 'registrando' reivindica a chave (uma segunda confirmação com a mesma
 *      chave espera no índice único e repete o resultado); o recebimento de origem só é LIDO (confirmado não muda);
 *   T2–T5 UMA chamada a `StockLedgerPort.post` com um `purchase_return` por linha (`returnsMovementId` = o
 *      `purchase_receipt` da linha, o mesmo depósito e o mesmo lote; `effectKey = purchase-return:<devolução>:<linha>`);
 *      mercadoria que já saiu → 409 INVENTORY_INSUFFICIENT_STOCK;
 *   T6 a conta do recebimento (a porta financeira trava as parcelas): abatimento pelo valor EFETIVO e/ou crédito do fornecedor;
 *   T7 inserções: linhas (o banco confere o movimento de cada uma), confirmação com os totais e a trilha.
 * "Preparar fora": recebimento, linhas, já devolvido e hash são lidos antes das escritas; nenhuma segunda conexão.
 */
export const PURCHASE_RETURN_ID_INFO = 'dz23:f5:purchase-return:v1';
export const PURCHASE_RETURN_LINE_ID_INFO = 'dz23:f5:purchase-return-line:v1';

const MAX_LINES = 500;
const DEFAULT_LIMIT = 50;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH_PATTERN = /^[0-9a-f]{64}$/u;

const invalid = (message: string, details?: Record<string, unknown>) => new PurchaseReturnError('PURCHASE_RETURN_INVALID', message, details);
const scopeOf = (scope: PurchaseScope): PurchaseScope => ({ tenantId: scope.tenantId, companyId: scope.companyId });
const fiscalNote = (): PurchaseReturnFiscalNote => ({ status: PURCHASE_RETURN_FISCAL_NOTE_PENDING, available: false, message: PURCHASE_RETURN_FISCAL_NOTE_MESSAGE });

function uuidOf(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw invalid(`${field}: identificador inválido.`);
  return value.toLowerCase();
}

function requireKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key.length < 16 || key.length > 128) throw invalid('Chave de envio (idempotencyKey): de 16 a 128 caracteres.');
  return key;
}

/** Linhas pedidas: 1 a 500, cada linha do recebimento uma vez, quantidade em milésimos inteiros > 0. */
function shapeLines(lines: unknown): PurchaseReturnLineInput[] {
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_LINES) throw invalid(`Informe de 1 a ${MAX_LINES} linhas do recebimento a devolver.`);
  const seen = new Set<string>();
  return lines.map((line: unknown, index) => {
    const label = `Linha ${index + 1}`;
    if (!line || typeof line !== 'object') throw invalid(`${label}: linha inválida.`);
    const { receiptLineId, qtyMilli } = line as Partial<PurchaseReturnLineInput>;
    const id = uuidOf(receiptLineId, `${label}: linha do recebimento`);
    if (typeof qtyMilli !== 'number' || !Number.isSafeInteger(qtyMilli) || qtyMilli <= 0 || qtyMilli > MAX_QTY_MILLI) {
      throw invalid(`${label}: a quantidade precisa ser maior que zero (em milésimos: 1,5 = 1500).`);
    }
    if (seen.has(id)) throw invalid(`${label}: a mesma linha do recebimento aparece mais de uma vez; some as quantidades numa linha só.`);
    seen.add(id);
    return { receiptLineId: id, qtyMilli };
  });
}

/** Valores do efeito no título: somados dão o valor da devolução, então saem junto com ele (a prévia também os omite). */
const FINANCE_COST_FIELDS = ['abatedCents', 'supplierCreditCents', 'payableValueCents'] as const;

/**
 * O que a API mostra (sem a chave). Quem não vê custo (R-F5-08, `canViewInventoryCost`) não recebe valor, diferença de custo
 * nem abatimento/crédito — no cabeçalho e em cada linha —, a mesma regra da prévia: o SERVIDOR omite (FIX-O6 C-01).
 */
function toView(record: PurchaseReturnRecord, costVisible: boolean): PurchaseReturn {
  const { idempotencyKey: _key, requestFingerprint: _fingerprint, ...view } = record;
  if (costVisible) return view;
  const header: Record<string, unknown> = withoutCostFields({ ...view, lines: view.lines.map(({ payableValueCents: _payable, ...line }) => withoutCostFields({ ...line }, false)) }, false);
  for (const field of FINANCE_COST_FIELDS) delete header[field];
  // Os campos de custo saem do objeto (o tipo os declara; para quem não vê custo eles simplesmente não vêm no JSON).
  return header as unknown as PurchaseReturn;
}

/**
 * FIX-O15B (R4-B-02, Ruling R-O15B-01): a devolução de compra é ESCRITA MANUAL de estoque (saída do depósito do recebimento) e
 * entra na regra do R-O14B-01. Durante a contagem cega ativa de um produto da devolução no depósito do recebimento, quem não
 * aprova inventário recebe o 409 INVENTORY_COUNT_IN_PROGRESS (mesmo código e detalhes `{ locationId, productIds, blindCount }`,
 * sem número), com a mensagem própria da devolução.
 */
export const PURCHASE_RETURN_COUNT_IN_PROGRESS_MESSAGE = 'Este produto está em contagem cega no depósito do recebimento. A devolução dele ao fornecedor '
  + 'fica parada até a contagem terminar. Espere o fim da contagem ou peça a quem aprova o inventário.';

export class PurchaseReturnCountInProgressError extends InventoryCountInProgressError {
  constructor(details: InventoryCountInProgressError['details']) {
    super(details);
    this.message = PURCHASE_RETURN_COUNT_IN_PROGRESS_MESSAGE;
  }
}

/** A recusa do R-O15B-01 (o filtro é o `refuseDuringBlindCount` do estoque), com a mensagem da devolução. */
function refuseReturnDuringBlindCount(blind: BlindScope, locationId: string, productIds: readonly string[]): void {
  try {
    refuseDuringBlindCount(blind, locationId, productIds);
  } catch (error) {
    if (error instanceof InventoryCountInProgressError) throw new PurchaseReturnCountInProgressError(error.details);
    throw error;
  }
}

/** Valores da devolução que saem com a quantidade da empresa em contagem cega (o efeito no título soma o valor). */
const BLIND_HEADER_FIELDS = ['valueCents', 'costDifferenceCents', 'abatedCents', 'supplierCreditCents'] as const;
const BLIND_LINE_FIELDS = ['valueCents', 'costDifferenceCents'] as const;

/**
 * FIX-O15B (R4-B-02, hipótese (c) CONFIRMADA): o valor da devolução vem do razão limitado ao valor em estoque da EMPRESA
 * (`applyValuedOutflow`): com diferença de custo > 0 o valor É o valor em estoque do produto, e a devolução que zera a posição
 * leva o valor inteiro (e revela que a quantidade da empresa era a devolvida). Por isso, para quem não aprova inventário, a
 * linha de produto em contagem cega em QUALQUER depósito da empresa sai sem valor e diferença (`blindCount: true`) e o
 * cabeçalho sem valor, diferença, abatimento e crédito — o mesmo corte do extrato (`blindMovement` tira o valor do movimento).
 * Quem não vê custo já não recebe esses campos; quem aprova (`NO_BLIND_SCOPE`) recebe tudo.
 */
function blindReturnView(view: PurchaseReturn, blind: BlindScope, costVisible: boolean): PurchaseReturn {
  if (!costVisible || !blind.active) return view;
  let hidden = false;
  const lines = view.lines.map((line) => {
    if (!blind.hidesCompany(line.productId)) return line;
    hidden = true;
    const shown: Record<string, unknown> = { ...line, blindCount: true };
    for (const field of BLIND_LINE_FIELDS) delete shown[field];
    return shown;
  });
  if (!hidden) return view;
  const header: Record<string, unknown> = { ...view, lines, blindCount: true };
  for (const field of BLIND_HEADER_FIELDS) delete header[field];
  // Os campos saem do objeto (o tipo os declara; para quem conta eles simplesmente não vêm no JSON), como em `toView`.
  return header as unknown as PurchaseReturn;
}

type PreparedItem = { input: PurchaseReturnLineInput; receiptLine: ReceiptLine; returned: ReturnedLineTotals };

/** FIX-CUSTO-2027: quanto a linha volta na conta do fornecedor (a parte que completa a quantidade leva o resto); null = nota de 2026 ou manual. */
function payableValueOf(item: PreparedItem): number | null {
  const { reform, stockQtyMilli } = item.receiptLine;
  return reform ? proportionalValue(reform.payableCents, stockQtyMilli, item.input.qtyMilli, item.returned.qtyMilli, item.returned.payableCents) : null;
}

/** Σ das linhas; null quando nenhuma linha é de nota de 2027 em diante (um recebimento é de uma nota só). */
function payableTotalOf(values: readonly (number | null)[]): number | null {
  return values.every((value) => value === null) ? null : values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

type Prepared = { receipt: ReceiptRecord; items: PreparedItem[]; returned: ReadonlyMap<string, ReturnedLineTotals>; previewHash: string };

/**
 * FIX-REV-B M2 (R-F6-46): compara a conta com o que a devolução de TUDO devolve nela (a parte cobrada de cada linha ou, sem ela, o custo).
 * Só avisa: nada é baixado por chute. A conta não depende da posição do estoque; em contagem cega o aviso sai sem número.
 */
function accountNotices(facts: PurchaseReturnAccountFacts, receipt: ReceiptRecord, returned: ReadonlyMap<string, ReturnedLineTotals>, withValues: boolean): PurchaseReturnFinanceNotice[] {
  const charged = receipt.lines.some((line) => line.reform);
  const full = receipt.lines.reduce((sum, line) => sum + (line.reform ? line.reform.payableCents : line.costCents), 0);
  const already = receipt.lines.reduce((sum, line) => sum + ((line.reform ? returned.get(line.id)?.payableCents : returned.get(line.id)?.valueCents) ?? 0), 0);
  const leftover = Math.max(0, facts.openCents - (full - already));
  const short = Math.max(0, facts.totalCents - full - leftover);
  const notices: PurchaseReturnFinanceNotice[] = [];
  const add = (kind: PurchaseReturnFinanceNotice['kind'], cents: number, message: string) => {
    if (cents > 0) notices.push(withValues ? { kind, cents, message } : { kind, message: 'A conta a pagar desta compra não fecha com a devolução. Peça a quem cuida do Financeiro para conferir antes de confirmar.' });
  };
  const gap = `A conta desta compra é de ${formatBRL(facts.totalCents)} e a devolução de tudo volta ${formatBRL(full)} nela. A diferença pode ser CBS e IBS cobrados por fora, frete ou um acerto feito no Financeiro.`;
  add('conta_renegociada', facts.renegotiatedOpenCents, `A conta desta compra foi renegociada no Financeiro, e a conta nova tem ${formatBRL(facts.renegotiatedOpenCents)} em aberto. A devolução não baixa a conta nova: `
    + 'o valor vira crédito com o fornecedor. Depois de confirmar, acerte a conta nova no Financeiro descontando o que o fornecedor não vai mais cobrar.');
  add('sobra_em_aberto', leftover, `${gap} Quando tudo for devolvido, ${formatBRL(leftover)} continuam em aberto. Confirme com o fornecedor; se ele não for cobrar esse valor, `
    + 'abra a conta no Financeiro, use "Marcar como pago" e informe o mesmo valor em "Desconto".');
  add('credito_menor', short, `${gap} Como parte da conta já foi paga, o crédito com o fornecedor sai ${formatBRL(short)} menor do que o valor cobrado. Confirme com o fornecedor; se ele for devolver `
    + 'também essa parte, lance a diferença a receber no Financeiro.');
  if (notices.length === 0 && !charged && facts.noteDueCents !== null && facts.totalCents > 0) {
    add('nota_cobra_mais', facts.noteDueCents - facts.totalCents, `A nota ligada cobra ${formatBRL(facts.noteDueCents)}, e a conta desta compra é de ${formatBRL(facts.totalCents)}. `
      + `A devolução mexe só nesta conta. Se os ${formatBRL(facts.noteDueCents - facts.totalCents)} de diferença foram lançados à parte no Financeiro, cancele esse lançamento quando devolver a mercadoria.`);
  }
  return notices;
}

/** Hash da prévia: recebimento (id e versão), linhas pedidas, quantidades e o já devolvido de cada linha (nada de valor derivado). */
export function purchaseReturnPreviewHash(receipt: Pick<ReceiptRecord, 'id' | 'version'>, items: ReadonlyArray<Pick<PreparedItem, 'input' | 'returned'>>): string {
  const lines = items.map((item) => ({ receiptLineId: item.input.receiptLineId, qtyMilli: item.input.qtyMilli, alreadyReturnedQtyMilli: item.returned.qtyMilli }))
    .sort((left, right) => (left.receiptLineId < right.receiptLineId ? -1 : left.receiptLineId > right.receiptLineId ? 1 : 0));
  return purchaseFingerprint({ kind: 'purchase-return-preview:v1', receiptId: receipt.id, receiptVersion: receipt.version, lines });
}

export type PurchaseReturnListQueryInput = { receiptId?: string; limit?: number; offset?: number };

export class PurchaseReturnService<Tx = unknown> {
  private readonly now: () => Date;
  private readonly finance: PurchaseReturnFinancePort<Tx> | undefined;

  constructor(private readonly deps: { backend: PurchaseReturnBackend<Tx>; finance?: PurchaseReturnFinancePort<Tx>; now?: () => Date }) {
    this.now = deps.now ?? (() => new Date());
    this.finance = deps.finance;
  }

  get backend(): PurchaseReturnBackend<Tx> {
    return this.deps.backend;
  }

  /* ------------------------------------------- acesso ----------------------------------------- */

  private unitAllowed(ctx: PurchaseReadContext, unitId: string | null): boolean {
    return unitId === null || ctx.access.isOwner === true || ctx.businessUnitIds.includes(unitId);
  }

  /** Recebimento ou devolução visível: unidade ao alcance e "só os seus" pelo criador do registro. */
  private visible(ctx: PurchaseReadContext, record: { businessUnitId: string | null; createdBy: string }): boolean {
    if (!this.unitAllowed(ctx, record.businessUnitId)) return false;
    return decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'view', record: { ownerId: record.createdBy } }).allowed;
  }

  private assertAction(ctx: PurchaseReadContext, action: AccessAction, record?: { createdBy: string }): void {
    const decision = decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action, ...(record ? { record: { ownerId: record.createdBy } } : {}) });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'purchases', action }));
  }

  private async run<T>(scope: PurchaseScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      if (isConcurrencyFailure(error)) throw new PurchaseReturnError('PURCHASE_RETURN_CONCURRENT_UPDATE');
      throw error;
    }
  }

  /**
   * Lê o recebimento (sem trava: confirmado não muda) com a regra de alcance, confere a situação e as linhas pedidas, soma o
   * já devolvido de cada linha e calcula o hash. 404 (fora do alcance) vem antes de qualquer erro de estado.
   */
  private async prepare(tx: Tx, ctx: PurchaseReadContext, receiptId: string, lines: PurchaseReturnLineInput[]): Promise<Prepared> {
    const receipt = await this.backend.receipts.receipts.find(tx, ctx.scope, receiptId);
    if (!receipt || !this.visible(ctx, receipt)) throw new PurchaseReturnError('PURCHASE_RETURN_RECEIPT_NOT_FOUND');
    if (receipt.status !== 'confirmado') throw new PurchaseReturnError('PURCHASE_RETURN_RECEIPT_NOT_CONFIRMED', undefined, { status: receipt.status });
    const returned = await this.backend.returns.returnedByReceipt(tx, ctx.scope, receipt.id);
    const items = lines.map((input): PreparedItem => {
      const receiptLine = receipt.lines.find((line) => line.id === input.receiptLineId);
      if (!receiptLine || receiptLine.stockMovementId === null) throw new PurchaseReturnError('PURCHASE_RETURN_LINE_INVALID', undefined, { receiptLineId: input.receiptLineId });
      const already = returned.get(receiptLine.id) ?? { qtyMilli: 0, valueCents: 0, payableCents: 0 };
      if (already.qtyMilli + input.qtyMilli > receiptLine.stockQtyMilli) {
        throw new PurchaseReturnError('PURCHASE_RETURN_EXCEEDS_RECEIVED', undefined, {
          receiptLineId: receiptLine.id, receivedQtyMilli: receiptLine.stockQtyMilli, alreadyReturnedQtyMilli: already.qtyMilli, requestedQtyMilli: input.qtyMilli,
        });
      }
      return { input, receiptLine, returned: already };
    });
    return { receipt, items, returned, previewHash: purchaseReturnPreviewHash(receipt, items) };
  }

  /* ------------------------------------------- prévia ----------------------------------------- */

  async preview(ctx: PurchaseReadContext, input: PurchaseReturnPreviewInput): Promise<PurchaseReturnPreview> {
    this.assertAction(ctx, 'view');
    if (!input || typeof input !== 'object') throw invalid('Corpo da devolução inválido.');
    const receiptId = uuidOf(input.receiptId, 'Recebimento');
    const lines = shapeLines(input.lines);
    return this.run(ctx.scope, async (tx) => {
      const { receipt, items, returned, previewHash } = await this.prepare(tx, ctx, receiptId, lines);
      const scope = scopeOf(ctx.scope);
      const available = await this.backend.receipts.ledger.available(tx, scope,
        items.map((item) => ({ productId: item.receiptLine.productId, locationId: receipt.locationId, lotId: item.receiptLine.lotId })));
      const positions = new Map<string, { qtyMilli: number; valueCents: number }>();
      for (const productId of [...new Set(items.map((item) => item.receiptLine.productId))].sort()) {
        const position = await this.backend.receipts.ledger.position(tx, scope, productId);
        positions.set(productId, { qtyMilli: position.qtyMilli, valueCents: position.valueCents });
      }
      const costVisible = canViewInventoryCost(ctx.access);
      // FIX-O14A (R3-M-01): lido DEPOIS do 404 (prepare) — recebimento fora do alcance nunca revela nada da contagem.
      const blind = await purchaseBlindScope(tx, ctx, this.backend.receipts.blindCounts);
      let estimatedValue = 0;
      let estimatedDifference = 0;
      let companyHidden = false;
      let locationHidden = false;
      const previewLines = items.map((item): PurchaseReturnPreviewLine => {
        const line = item.receiptLine;
        const availableQtyMilli = Math.max(0, available.get(availabilityKey(line.productId, receipt.locationId, line.lotId)) ?? 0);
        // O que o razão fará na confirmação, na posição de AGORA (estimado: vendas no meio mudam o valor, não o hash).
        const desired = proportionalValue(line.costCents, line.stockQtyMilli, item.input.qtyMilli, item.returned.qtyMilli, item.returned.valueCents);
        const position = positions.get(line.productId)!;
        let value: number;
        if (position.qtyMilli >= item.input.qtyMilli) {
          const outcome = applyValuedOutflow(position, item.input.qtyMilli, desired);
          value = outcome.valueCents;
          positions.set(line.productId, outcome.pos);
        } else {
          value = Math.min(desired, position.valueCents);
        }
        estimatedValue += value;
        estimatedDifference += desired - value;
        const payable = payableValueOf(item);
        const shown: PurchaseReturnPreviewLine = {
          receiptLineId: line.id, productId: line.productId, lotId: line.lotId, receivedQtyMilli: line.stockQtyMilli, alreadyReturnedQtyMilli: item.returned.qtyMilli,
          qtyMilli: item.input.qtyMilli, availableQtyMilli, insufficientStock: availableQtyMilli < item.input.qtyMilli,
          ...(costVisible ? { entryValueCents: line.costCents, desiredValueCents: desired, estimatedValueCents: value, estimatedCostDifferenceCents: desired - value,
            ...(payable === null ? {} : { payableValueCents: payable }) } : {}),
        };
        // FIX-O14A (R3-M-01): em contagem cega NO DEPÓSITO do recebimento → sem disponível e sem "insuficiente" (repetir a prévia
        // mudando a quantidade acharia o número); em contagem na EMPRESA → sem os estimados, que vêm da posição (mesma regra de
        // `blindPreviewLine` do estoque). O previewHash não muda: nenhum destes campos entra nele.
        const atLocation = blind.hides(receipt.locationId, line.productId);
        const atCompany = blind.hidesCompany(line.productId);
        locationHidden ||= atLocation;
        companyHidden ||= atCompany;
        return hideBlindFields(shown, atLocation || atCompany, [...(atLocation ? ['availableQtyMilli', 'insufficientStock'] as const : []),
          ...(atCompany ? ['estimatedValueCents', 'estimatedCostDifferenceCents'] as const : [])]);
      });
      const finance: PurchaseReturnPreview['finance'] = { payableDocumentId: receipt.payableDocumentId, financeWired: this.finance !== undefined };
      // FIX-O14A: os totais estimados (valor, diferença, abatimento e crédito) somam os estimados das linhas — saem junto.
      if (this.finance && costVisible && !companyHidden) {
        const open = receipt.payableDocumentId ? await this.finance.openCents(tx, scope, receipt.payableDocumentId) : 0;
        const returning = payableTotalOf(items.map(payableValueOf)) ?? estimatedValue;
        const abatement = Math.min(returning, open);
        finance.estimatedAbatementCents = abatement;
        finance.estimatedSupplierCreditCents = returning - abatement;
      }
      if (this.finance?.accountFacts && receipt.payableDocumentId) {
        const facts = await this.finance.accountFacts(tx, scope, { payableDocumentId: receipt.payableDocumentId, receivedFiscalDocumentId: receipt.receivedFiscalDocumentId });
        const notices = accountNotices(facts, receipt, returned, costVisible && !companyHidden);
        if (notices.length > 0) finance.notices = notices;
      }
      return {
        receiptId: receipt.id, supplierPartyId: receipt.supplierPartyId, locationId: receipt.locationId, businessUnitId: receipt.businessUnitId, lines: previewLines, previewHash,
        costVisible, ...(costVisible && !companyHidden ? { estimatedValueCents: estimatedValue, estimatedCostDifferenceCents: estimatedDifference } : {}), finance, fiscalNote: fiscalNote(),
        ...(locationHidden || companyHidden ? { blindCountActive: true as const } : {}),
      };
    });
  }

  /* ------------------------------------------- confirmação ------------------------------------ */

  async confirm(ctx: PurchaseActorContext, input: PurchaseReturnConfirmInput): Promise<PurchaseReturnConfirmResult> {
    // 403 antes de qualquer leitura (nunca revela existência para quem não pode devolver).
    this.assertAction(ctx, 'approve');
    if (!input || typeof input !== 'object') throw invalid('Corpo da devolução inválido.');
    const receiptId = uuidOf(input.receiptId, 'Recebimento');
    const lines = shapeLines(input.lines);
    const key = requireKey(input.idempotencyKey);
    if (typeof input.previewHash !== 'string' || !HASH_PATTERN.test(input.previewHash)) throw invalid('previewHash: use o valor de 64 caracteres da prévia.');
    let reason: string | null = null;
    if (input.reason !== undefined && input.reason !== null) {
      reason = typeof input.reason === 'string' ? input.reason.trim() : '';
      if (reason === '' || reason.length > 500) throw invalid('Motivo: informe um texto de 1 a 500 caracteres (ou deixe sem motivo).');
    }
    const fingerprint = purchaseFingerprint({ kind: 'purchase-return-confirm:v1', receiptId, lines, reason, previewHash: input.previewHash });
    const scope = scopeOf(ctx.scope);
    // FIX-O14A (R3-M-01, por coerência com o estoque): o 409 INVENTORY_INSUFFICIENT_STOCK do razão leva o disponível; para quem não
    // aprova inventário, com o produto em contagem cega, sai o mesmo código sem o número (o recorte é lido numa transação nova:
    // a da escrita já desfez tudo).
    return withBlindShortage(() => this.confirmWork(ctx, { receiptId, lines, key, reason, fingerprint, previewHash: input.previewHash, scope }),
      () => this.run(ctx.scope, (tx) => purchaseBlindScope(tx, ctx, this.backend.receipts.blindCounts)));
  }

  private confirmWork(ctx: PurchaseActorContext, input: { receiptId: string; lines: PurchaseReturnLineInput[]; key: string; reason: string | null; fingerprint: string;
    previewHash: string; scope: PurchaseScope }): Promise<PurchaseReturnConfirmResult> {
    const { receiptId, lines, key, reason, fingerprint, scope } = input;
    return this.run(ctx.scope, async (tx) => {
      // A repetição (mesma chave) vem antes da recusa da contagem (como no estoque, FIX-O15B R4-B-01): devolução feita antes da
      // contagem e repetida durante ela devolve a gravada, com o corte de valor de `blindReturnView`.
      const existing = await this.backend.returns.findByIdempotencyKey(tx, ctx.scope, key, ctx.actorId);
      if (existing) return this.replay(tx, ctx, existing, fingerprint);
      const { receipt, items, previewHash } = await this.prepare(tx, ctx, receiptId, lines);
      this.assertAction(ctx, 'approve', receipt);
      // FIX-O15B (R4-B-02, Ruling R-O15B-01): depois do 404 (prepare) e do 403 (approve no recebimento), antes de tentar —
      // produto em contagem cega no depósito do recebimento → quem não aprova inventário não devolve (nada no razão nem no título).
      refuseReturnDuringBlindCount(await this.blindOf(tx, ctx), receipt.locationId, items.map((item) => item.receiptLine.productId));
      if (previewHash !== input.previewHash) throw new PurchaseReturnError('PURCHASE_RETURN_PREVIEW_STALE');

      /* T1 — a devolução nasce 'registrando' (reivindica a chave) */
      const id = deterministicUuid(PURCHASE_RETURN_ID_INFO, [scope.tenantId, scope.companyId, ctx.actorId, key]);
      const at = this.now().toISOString();
      const record: PurchaseReturnRecord = {
        id, receiptId: receipt.id, supplierPartyId: receipt.supplierPartyId, locationId: receipt.locationId, businessUnitId: receipt.businessUnitId, status: 'registrando',
        reason, valueCents: 0, costDifferenceCents: 0, payableDocumentId: receipt.payableDocumentId, financeOutcome: null, abatedCents: 0, supplierCreditCents: 0,
        creditDocumentId: null, fiscalNoteStatus: PURCHASE_RETURN_FISCAL_NOTE_PENDING, lines: [], createdBy: ctx.actorId, createdAt: at, confirmedAt: null,
        idempotencyKey: key, requestFingerprint: fingerprint,
      };
      try {
        await this.backend.receipts.purchases.savepoint(tx, (inner) => this.backend.returns.insertHeader(inner, ctx.scope, record));
      } catch (error) {
        if (!(error instanceof PurchaseRepositoryConflict)) throw error;
        const winner = await this.backend.returns.findByIdempotencyKey(tx, ctx.scope, key, ctx.actorId);
        if (!winner) throw new PurchaseReturnError('PURCHASE_RETURN_CONCURRENT_UPDATE');
        return this.replay(tx, ctx, winner, fingerprint);
      }

      /* T2–T5 — o razão (uma chamada; o valor é dele) */
      const lineIds = items.map((item) => deterministicUuid(PURCHASE_RETURN_LINE_ID_INFO, [id, item.receiptLine.id]));
      const requests: StockMovementRequest[] = items.map((item, index) => ({
        kind: 'purchase_return', productId: item.receiptLine.productId, locationId: receipt.locationId, lotId: item.receiptLine.lotId, qtyMilli: item.input.qtyMilli,
        returnsMovementId: item.receiptLine.stockMovementId!, origin: { kind: 'purchase_return', id, lineId: lineIds[index]! },
        effectKey: `purchase-return:${id}:${lineIds[index]!}`, reason: 'Devolução de compra',
      }));
      const posted = await this.backend.receipts.ledger.post(tx, scope, ctx.actorId, requests);
      if (posted.length !== items.length || posted.some((movement) => movement.replayed)) throw new PurchaseReturnError('PURCHASE_RETURN_CONCURRENT_UPDATE');
      // FIX-F6-W6: a parte da conta (nota de 2027) sai do "já devolvido" lido ANTES da trava do razão. Outra devolução da mesma linha
      // confirmada nesse meio-tempo faria as partes não somarem o cobrado: relê com o produto já travado e pede a prévia de novo.
      if (items.some((item) => item.receiptLine.reform)) {
        const now = await this.backend.returns.returnedByReceipt(tx, ctx.scope, receipt.id);
        if (items.some((item) => (now.get(item.receiptLine.id)?.qtyMilli ?? 0) !== item.returned.qtyMilli)) throw new PurchaseReturnError('PURCHASE_RETURN_PREVIEW_STALE');
      }
      // FIX-O15B: contagem aberta no meio deste pedido (depois da conferência acima) → recusa e desfaz tudo; o mesmo recorte,
      // lido DEPOIS de gravar, corta o valor da resposta.
      const blind = await this.blindOf(tx, ctx);
      refuseReturnDuringBlindCount(blind, receipt.locationId, items.map((item) => item.receiptLine.productId));
      const returnLines: PurchaseReturnLine[] = items.map((item, index) => ({
        id: lineIds[index]!, lineNo: index + 1, receiptLineId: item.receiptLine.id, productId: item.receiptLine.productId, lotId: posted[index]!.lotId,
        qtyMilli: item.input.qtyMilli, stockMovementId: posted[index]!.id, valueCents: posted[index]!.valueCents, costDifferenceCents: posted[index]!.costDifferenceCents,
        payableValueCents: payableValueOf(item),
      }));
      const valueCents = returnLines.reduce((sum, line) => sum + line.valueCents, 0);
      const costDifferenceCents = returnLines.reduce((sum, line) => sum + line.costDifferenceCents, 0);
      const payableValueCents = payableTotalOf(returnLines.map((line) => line.payableValueCents ?? null));

      /* T6 — a conta do recebimento (abatimento pelo valor EFETIVO ou, na nota de 2027 em diante, pelo cobrado; o resto vira crédito do fornecedor) */
      let financeOutcome: PurchaseReturnFinanceOutcome = 'sem_financeiro';
      let finance = { abatedCents: 0, supplierCreditCents: 0, creditDocumentId: null as string | null };
      if (this.finance) {
        const result = await this.finance.record(tx, ctx, { returnId: id, receiptId: receipt.id, payableDocumentId: receipt.payableDocumentId,
          supplierPartyId: receipt.supplierPartyId, amountCents: payableValueCents ?? valueCents });
        financeOutcome = result.outcome;
        finance = { abatedCents: result.abatedCents, supplierCreditCents: result.supplierCreditCents, creditDocumentId: result.creditDocumentId };
      }

      /* T7 — linhas, confirmação e trilha */
      await this.backend.returns.insertLines(tx, ctx.scope, id, returnLines, ctx.actorId);
      const confirmedAt = this.now().toISOString();
      if (!await this.backend.returns.confirm(tx, ctx.scope, id, { valueCents, costDifferenceCents, payableValueCents, financeOutcome, ...finance, confirmedAt })) {
        throw new PurchaseReturnError('PURCHASE_RETURN_CONCURRENT_UPDATE');
      }
      const confirmed: PurchaseReturnRecord = { ...record, status: 'confirmada', valueCents, costDifferenceCents, payableValueCents, financeOutcome, ...finance, lines: returnLines, confirmedAt };
      await ctx.audit({ scope, action: 'purchases.return.confirm', resource: 'purchase_returns', recordId: id,
        summary: `Devolução de compra confirmada: ${returnLines.length} item(ns) saíram do estoque por ${valueCents} centavos (diferença de custo ${costDifferenceCents}); título: ${financeOutcome}; nota fiscal de devolução pendente (fase futura)`.slice(0, 500),
        after: { receiptId: receipt.id, valueCents, costDifferenceCents, ...(payableValueCents === null ? {} : { payableValueCents }), financeOutcome, ...finance, payableDocumentId: receipt.payableDocumentId,
          movements: posted.map((movement) => movement.id), fiscalNoteStatus: PURCHASE_RETURN_FISCAL_NOTE_PENDING, reason } },
      this.backend.receipts.purchases.auditTransaction(tx));
      const costVisible = canViewInventoryCost(ctx.access);
      return { purchaseReturn: blindReturnView(toView(confirmed, costVisible), blind, costVisible), replayed: false, fiscalNote: fiscalNote() };
    });
  }

  /** Repetição (mesma chave): o mesmo corpo devolve o gravado, sem tocar estoque nem título; outro corpo → 409. */
  private async replay(tx: Tx, ctx: PurchaseReadContext, existing: PurchaseReturnRecord, fingerprint: string): Promise<PurchaseReturnConfirmResult> {
    if (!this.visible(ctx, existing)) throw new PurchaseReturnError('PURCHASE_RETURN_NOT_FOUND');
    if (existing.requestFingerprint !== fingerprint) throw new PurchaseReturnError('PURCHASE_RETURN_IDEMPOTENCY_CONFLICT');
    if (existing.status !== 'confirmada') throw new PurchaseReturnError('PURCHASE_RETURN_CONCURRENT_UPDATE');
    return { purchaseReturn: await this.shown(tx, ctx, existing), replayed: true, fiscalNote: fiscalNote() };
  }

  /** O recorte da contagem cega de quem pede (todos os depósitos da empresa; quem aprova e o dono: nada some). */
  private blindOf(tx: Tx, ctx: PurchaseReadContext): Promise<BlindScope> {
    return purchaseBlindScope(tx, ctx, this.backend.receipts.blindCounts);
  }

  /** A devolução como quem pede pode ver: sem custo (R-F5-08) e, em contagem cega, sem o valor (FIX-O15B). */
  private async shown(tx: Tx, ctx: PurchaseReadContext, record: PurchaseReturnRecord): Promise<PurchaseReturn> {
    const costVisible = canViewInventoryCost(ctx.access);
    return blindReturnView(toView(record, costVisible), costVisible ? await this.blindOf(tx, ctx) : NO_BLIND_SCOPE, costVisible);
  }

  /* ------------------------------------------- leitura ---------------------------------------- */

  async get(ctx: PurchaseReadContext, id: string): Promise<PurchaseReturn> {
    this.assertAction(ctx, 'view');
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) throw new PurchaseReturnError('PURCHASE_RETURN_NOT_FOUND');
    return this.run(ctx.scope, async (tx) => {
      const record = await this.backend.returns.find(tx, ctx.scope, id.toLowerCase());
      if (!record || record.status !== 'confirmada' || !this.visible(ctx, record)) throw new PurchaseReturnError('PURCHASE_RETURN_NOT_FOUND');
      return this.shown(tx, ctx, record);
    });
  }

  async list(ctx: PurchaseReadContext, query: PurchaseReturnListQueryInput = {}): Promise<{ items: PurchaseReturn[]; total: number; partial: boolean }> {
    this.assertAction(ctx, 'view');
    const ownOnly = purchaseViewIsOwnOnly(ctx);
    const limit = Number.isSafeInteger(query.limit) ? Math.min(Math.max(query.limit!, 1), 100) : DEFAULT_LIMIT;
    const offset = Number.isSafeInteger(query.offset) ? Math.max(query.offset!, 0) : 0;
    const costVisible = canViewInventoryCost(ctx.access);
    const result = await this.run(ctx.scope, async (tx) => {
      const page = await this.backend.returns.list(tx, ctx.scope, {
        ...(query.receiptId !== undefined ? { receiptId: uuidOf(query.receiptId, 'Recebimento') } : {}),
        ...(ownOnly ? { createdBy: ctx.actorId } : {}),
        // Só o dono vê todas as unidades; para os outros, a lista vai SEMPRE (vazia = só registros sem unidade).
        visibleBusinessUnitIds: ctx.access.isOwner === true ? 'all' : [...ctx.businessUnitIds],
        limit,
        offset,
      });
      // FIX-O15B: o recorte da contagem cega na mesma transação (só para quem vê custo: para os outros não há valor a cortar).
      return { ...page, blind: costVisible ? await this.blindOf(tx, ctx) : NO_BLIND_SCOPE };
    });
    return { items: result.items.map((record) => blindReturnView(toView(record, costVisible), result.blind, costVisible)), total: result.total, partial: ownOnly };
  }
}
