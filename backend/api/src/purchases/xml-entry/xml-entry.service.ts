import { randomUUID } from 'node:crypto';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { generatesFinancialEffect } from '../../fiscal/issuance/financial-effects.js';
import { canViewInventoryCost } from '../../inventory/ledger/index.js';
import { computeDivergences, estimateStockEffects } from '../receipts/receipt-math.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { isOpenManualReceiptDbError } from '../payables/open-manual-receipts.js';
import { isConcurrencyFailure } from '../purchases.errors.js';
import { NO_BLIND_SCOPE, purchaseBlindScope } from '../purchase-blind-count.js';
import { DEFAULT_FACTOR4, orderLineFor, suggestMatch } from './item-matching.js';
import { readNfeItems } from './xml-items.js';
import { buildXmlLines, xmlItemCosts, xmlItemCredits, xmlItemReforms, xmlItemWithheldCredits, xmlPreviewHash, xmlReceiptId } from './xml-entry-lines.js';
import { CREDIT_WITHHELD_MESSAGES, NO_ACQUISITION_CREDIT, acquisitionCreditRules } from '../../../../shared/src/acquisition-credits.js';
import { issuedMonthOfAccessKey, reformCostRules } from '../../../../shared/src/acquisition-reform.js';
import { businessDateOf, DEFAULT_BUSINESS_TIME_ZONE } from '../../../../shared/src/business-date.js';
import { noteAmountDue } from '../../fiscal/received/reform-xml.js';
import { buildReformReviews } from './reform-review.js';
import { PurchaseXmlError } from './xml-entry.errors.js';
import { XmlEntryConflict } from './xml-entry.repository.js';
import { reformCharges } from '../../fiscal/tax-rules/index.js';

import type { AcquisitionCreditPolicy, AcquisitionCreditRules, CreditWithheldReason, RecoverableCredits } from '../../../../shared/src/acquisition-credits.js';
import type { NoteAmountDueSource, ReformCostRules } from '../../../../shared/src/acquisition-reform.js';
import type { NfeReformFacts } from '../../fiscal/received/reform-xml.js';
import type { AccessAction } from '../../access-control/access.types.js';
import type { OpenManualReceiptStore } from '../payables/open-manual-receipts.js';
import type { BlindScope } from '../purchase-blind-count.js';
import type { PurchaseOrderRecord } from '../orders/order.types.js';
import type { PurchaseActorContext, PurchaseReadContext, PurchaseScope } from '../purchases.types.js';
import type { PurchaseReceiptService } from '../receipts/receipt.service.js';
import type { ConfirmedMovementView, Divergence, Receipt, ReceiptLine, ReceiptLineReform, ReceiptLot } from '../receipts/receipt.types.js';
import type { MatchReason, MatchSuggestion } from './item-matching.js';
import type { ReceivedDocumentReader, ReceivedDocumentSnapshot, ReceivedXmlStore } from './received-document.reader.js';
import type { XmlEntryLine, XmlLineChoice } from './xml-entry-lines.js';
import type { ReformReview } from './reform-review.js';
import type { XmlEntryRecord, XmlEntryRepository } from './xml-entry.repository.js';
import type { XmlHeader, XmlItem } from './xml-items.js';

/**
 * F5-C3: entrada de compra pelo XML da nota recebida — UMA entrada de estoque por nota (por empresa).
 *
 * Fluxo (padrão da F4 "preparar fora, conferir dentro", ADR-0007 §2.9):
 *   prévia   transação curta de leitura (nota, entrada já feita) → XML do armazenamento FORA da transação (sha256 e teto de
 *            1 MiB conferidos; parser seguro) → transação curta de leitura (pedido, fornecedor, depósito, vínculos salvos,
 *            catálogo, regras de lote, posição do estoque para o custo médio ESTIMADO) → sugestão por item, linhas,
 *            custo rateado do XML, divergências com o pedido e `previewHash` (sem custo médio, R-F5-04).
 *   confirm  refaz a prévia (fora) e confere o `previewHash`; numa transação só: T1 a nota `FOR UPDATE` (portão: a segunda
 *            confirmação da mesma nota espera e já vê a primeira) + reconferência (situação, XML, entrada) → o recebimento da
 *            C2 em MODO XML (nasce na transação; razão T2–T5; pedido T6; trilha e conta T7) → T7 a entrada em
 *            `purchase_xml_entries` (índice único por chave de acesso: a rede de segurança entre a entrada por XML e a
 *            importação F2-I2) e os vínculos salvos (versão nova). A C3 não cria título: reaproveita a conta que a nota já
 *            tem (F4) ou deixa para a porta da C4.
 * Regras: homologação → 409 PURCHASE_XML_HOMOLOGATION (R-F4-18); cancelada, denegada, desconhecida, recusada pelo
 * destinatário ou que não é NF-e → 409 PURCHASE_XML_NOT_ENTERABLE; a mesma nota já entrou (por XML, pela importação F2-I2 ou
 * por vínculo) → 409 PURCHASE_XML_ALREADY_ENTERED (o recebimento só aparece para quem o vê); emitente ≠ fornecedor do pedido →
 * 422 PURCHASE_XML_SUPPLIER_MISMATCH; item sem produto → 422 PURCHASE_XML_ITEM_UNMATCHED. Nota de outra empresa → 404 igual ao
 * inexistente; pedido ou depósito fora do alcance → as respostas da C2 (404 / 422), iguais às do inexistente.
 * Acesso (A1): prévia e confirmação = `purchases.create` ("create … entrada por XML"); aceitar divergência = `approve`;
 * consultar a situação da nota = `view`. Custo só para quem vê custo (R-F5-08).
 * FIX-CUSTO-2027 (R-F6-35): a nota emitida desde o início da cobrança da CBS (data escrita pelo emitente no `dhEmi`; sem ela, a gravada na nota e,
 * por último, o mês da chave de acesso)
 * traz CBS, IBS e Imposto Seletivo por fora: o custo segue o regime (`acquisition-reform.ts`), o crédito fica guardado "a confirmar",
 * a conta a pagar é o `vNFTot` (ou o calculado, avisado) e o que não dá para afirmar vai para a conferência da pessoa
 * (409 PURCHASE_XML_REVIEW_REQUIRED sem `acceptedReviewIds`). A nota de 2026 segue exatamente como antes.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const LOT_CODE = /^[\p{L}\p{N}._/-]{1,60}$/u;
/** FIX-CUSTO-2027: `CÓDIGO` ou `CÓDIGO:nItem`. */
const REVIEW_ID = /^[A-Z0-9_]{1,60}(:\d{1,3})?$/u;
const MAX_FACTOR4 = 9_999_999_999;
const ENTERABLE_MODEL = 'nfe';
const ENTERABLE_STATUS = 'autorizada';

export interface XmlEntryChoiceInput {
  xmlItem: number;
  productId: string;
  /** Ausente: a linha do pedido do mesmo produto, unidade e fator (se houver); null: nenhuma (item não pedido). */
  orderLineId?: string | null;
  conversionFactor4: number;
  /** Grava (versão nova) o vínculo fornecedor × cProd × uCom → produto e fator. Fora do previewHash (não muda estoque). */
  saveLink?: boolean;
  /** Lote do item quando o produto controla lote e o XML não traz `rastro`. */
  newLot?: { code: string; expiresOn?: string; manufacturedOn?: string };
  /** A compra deste item é para uso da empresa, e não para revender ou produzir: nenhum crédito sai do custo. */
  ownUse?: boolean;
}

export interface XmlEntryPreviewInput {
  receivedDocumentId: string;
  locationId: string;
  purchaseOrderId?: string | null;
  /** Sem escolha para um item, vale a sugestão (se houver). */
  choices?: XmlEntryChoiceInput[];
}

export interface XmlEntryConfirmInput extends XmlEntryPreviewInput {
  previewHash: string;
  idempotencyKey: string;
  acceptedDivergenceIds?: string[];
  /** FIX-CUSTO-2027: conferências da nota de 2027 que a pessoa marcou como conferidas (`reform.pendingReviewIds` da prévia). */
  acceptedReviewIds?: string[];
}

/** FIX-CUSTO-2027: a parte da reforma na prévia; ausente na nota de 2026. Valores só para quem vê custo. */
export interface XmlEntryReformPreview {
  treatment: ReformCostRules['treatment'];
  reason: ReformCostRules['reason'];
  message: string;
  issuedOn: string;
  /** O que o fornecedor cobra e a conta a pagar usa; `calculado` = a nota não traz o vNFTot. */
  amountDue?: { cents: number; source: Exclude<NoteAmountDueSource, 'vnf'> };
  totals?: { cbsCents: number; ibsCents: number; monophasicCents: number; selectiveCents: number; addedToCostCents: number; creditToConfirmCents: number };
  reviews: ReformReview[];
  /** As que travam a confirmação até o aceite. */
  pendingReviewIds: string[];
}

export interface XmlEntryPreviewLine {
  xmlItem: number;
  lotIndex: number;
  lineId: string;
  supplierCode: string;
  gtin: string | null;
  name: string;
  commercialUnit: string;
  purchaseUnit: string;
  /** Quantidade da nota (unidade comercial), em milésimos. */
  qtyMilli: number;
  suggestion: MatchSuggestion;
  chosen: { productId: string | null; orderLineId: string | null; conversionFactor4: number };
  qtyStockMilli: number;
  lot: ReceiptLot | null;
  /** Lote obrigatório (produto com lote) e não informado: a confirmação recusa. */
  lotMissing: boolean;
  productCents?: number;
  discountCents?: number;
  freightCents?: number | null;
  insuranceCents?: number | null;
  otherCents?: number | null;
  ipiCents?: number;
  icmsStCents?: number;
  /** Custo de aquisição INFORMADO (do XML, rateado, já sem o crédito recuperável): entra no hash. */
  costCents?: number;
  /**
   * FIX-PEND-78 (CPC 16): crédito recuperável do ITEM da nota abatido do custo pelo regime (`acquisitionCredit`), em centavos do XML;
   * item com lotes repete o valor do item em cada linha (o custo de cada lote já vem repartido). Só para quem vê custo.
   */
  recoverableCredits?: RecoverableCredits;
  /** Por que o item ficou sem um crédito que a compra comum daria, com o que conferir. */
  creditNote?: { reason: CreditWithheldReason; message: string };
  /** FIX-CUSTO-2027: CBS, IBS e Imposto Seletivo da linha (nota de 2027 em diante). Só para quem vê custo. */
  reform?: ReceiptLineReform;
  /**
   * Custo médio da empresa depois da entrada, ESTIMADO na posição de agora (fora do hash, R-F5-04). FIX-O14A (R3-M-02): ausente
   * quando o produto está em contagem cega e quem pede não aprova inventário (`blindCount: true`).
   */
  estimatedAverageCost?: string;
  blindCount?: true;
}

export interface XmlEntryPreview {
  document: { id: string; accessKey: string; emitterCnpj: string; emitterName: string | null; environment: string };
  supplier: { partyId: string; name: string };
  purchaseOrderId: string | null;
  locationId: string;
  receiptId: string;
  lines: XmlEntryPreviewLine[];
  header?: Pick<XmlHeader, 'freightCents' | 'insuranceCents' | 'otherCents' | 'discountCents' | 'totalCents'>;
  /** `recoverableCreditCents` (FIX-PEND-78): Σ dos créditos abatidos dos itens que entram (vNF − Σ custos quando todos entram). */
  totals?: { goodsCents: number; totalCostCents: number; recoverableCreditCents: number };
  /**
   * FIX-PEND-78 (CPC 16): o regime do perfil fiscal do estabelecimento que recebeu a nota e o que ele abate do custo (IPI e ICMS-ST
   * nunca). Sem perfil na data → nada é abatido (`reason: 'sem_perfil_fiscal'`).
   */
  acquisitionCredit: AcquisitionCreditRules;
  reform?: XmlEntryReformPreview;
  /** Itens sem produto (sem vínculo, GTIN nem código): bloqueiam a confirmação. */
  unmatchedItems: number[];
  divergences: Array<Omit<Divergence, 'acceptedAt' | 'acceptedBy'>>;
  pendingDivergenceIds: string[];
  canAcceptDivergences: boolean;
  payable: { existingDocumentId: string | null; willCreate: boolean };
  costVisible: boolean;
  readyToConfirm: boolean;
  previewHash: string;
  /**
   * JUNCAO-O13 (aviso, fora do hash): recebimentos manuais ainda abertos (rascunho ou em conferência, sem nota) do fornecedor
   * desta nota que a pessoa vê. Se a nota entrar agora, o confirm deles recusa (409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED): confira
   * se a mercadoria é a mesma antes de dar entrada. `hiddenManualReceiptsInReview`: quantos existem fora do alcance da pessoa.
   */
  manualReceiptsInReview: Array<{ id: string; status: 'rascunho' | 'em_conferencia'; openedAt: string; purchaseOrderId: string | null }>;
  hiddenManualReceiptsInReview: number;
  /** FIX-O14A (R3-M-02): alguma linha saiu sem o custo médio estimado por contagem cega ativa. */
  blindCountActive?: true;
}

export interface XmlEntryConfirmResult {
  receiptId: string;
  payableDocumentId: string | null;
  replayed: boolean;
  receipt: Receipt;
  orderStatus: string | null;
  movements: ConfirmedMovementView[];
}

export interface XmlEntryStatus {
  receivedDocumentId: string;
  accessKey: string;
  entered: boolean;
  /** Por onde entrou (entrada_xml, importacao_produtos, vinculo_recebimento) ou null. */
  enteredBy: XmlEntryRecord['kind'] | null;
  /** O recebimento ligado, só para quem o vê. */
  receiptId: string | null;
  /** Se ainda pode entrar (e o motivo quando não). */
  enterable: { ok: true } | { ok: false; code: string };
}

/** Tudo o que a entrada por XML usa, numa transação por operação (RLS da empresa). */
export interface XmlEntryBackend<Tx> {
  /** O recebimento da C2 (modo XML) — o backend dele dá compras, pedidos, cadastros, catálogo, razão e a trilha. */
  readonly receipts: PurchaseReceiptService<Tx>;
  readonly documents: ReceivedDocumentReader<Tx>;
  readonly xml: ReceivedXmlStore;
  readonly entries: XmlEntryRepository<Tx>;
  /** FIX-O10B (M-03): recebimento manual em aberto do mesmo fornecedor (a mercadoria já entrou sem nota). */
  readonly openReceipts: OpenManualReceiptStore<Tx>;
  /** O relógio (JUNCAO-O13: o aviso de recebimento manual aberto lê a janela de 90 dias a partir de agora). Ausente: o do sistema. */
  readonly now?: () => Date;
  transaction<T>(scope: PurchaseScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

type Prepared = {
  document: ReceivedDocumentSnapshot;
  xmlSha256: string;
  items: XmlItem[];
  header: XmlHeader;
  supplier: { partyId: string; name: string };
  order: PurchaseOrderRecord | null;
  location: { id: string; businessUnitId: string | null };
  receiptId: string;
  suggestions: Map<number, MatchSuggestion>;
  choices: Map<number, XmlLineChoice & { saveLink: boolean }>;
  lines: XmlEntryLine[];
  unmatched: number[];
  lotMissing: Set<string>;
  divergences: Divergence[];
  positions: Map<string, { qtyMilli: number; valueCents: number }>;
  /** FIX-O14A (R3-M-02): o recorte da contagem cega de quem pede (só na prévia; o confirm não mostra o estimado). */
  blind: BlindScope;
  previewHash: string;
  /** JUNCAO-O13: só na prévia (aviso; vazio na confirmação). */
  inReview: { visible: XmlEntryPreview['manualReceiptsInReview']; hidden: number };
  /** FIX-PEND-78: as regras do regime e o crédito recuperável de cada item (centavos do XML). */
  creditRules: AcquisitionCreditRules;
  credits: Map<number, RecoverableCredits>;
  withheldCredits: Map<number, CreditWithheldReason>;
  /** FIX-CUSTO-2027: null = nota de 2026. */
  reform: PreparedReform | null;
};

type PreparedReform = {
  rules: ReformCostRules;
  issuedOn: string;
  amountDue: { cents: number; source: Exclude<NoteAmountDueSource, 'vnf'> };
  items: Map<number, ReceiptLineReform>;
  reviews: ReformReview[];
};

/** FIX-CUSTO-2027: a nota de 2027 em diante, com o que cada imposto por fora virou. Null = nota de 2026 (nada muda). */
function prepareReform(document: ReceivedDocumentSnapshot, items: readonly XmlItem[], header: XmlHeader, facts: NfeReformFacts, now: Date): PreparedReform | null {
  const issuedOn = facts.issuedOn ?? document.issuedOn ?? (document.issuedAt ? businessDateOf(new Date(document.issuedAt), DEFAULT_BUSINESS_TIME_ZONE) : null)
    ?? issuedMonthOfAccessKey(document.accessKey) ?? businessDateOf(now, DEFAULT_BUSINESS_TIME_ZONE);
  if (!reformCharges(issuedOn)) return null;
  if (facts.invalidField !== null) throw new PurchaseXmlError('PURCHASE_XML_INVALID', undefined, { reason: `${facts.invalidField}_fora_do_formato` });
  const due = noteAmountDue(facts, issuedOn);
  if (due === null || due.source === 'vnf') throw new PurchaseXmlError('PURCHASE_XML_INVALID', undefined, { reason: 'vNF_ausente' });
  const amountDue = { cents: due.cents, source: due.source };
  const rules = reformCostRules(document.acquisitionCredit ?? NO_ACQUISITION_CREDIT);
  const { reforms, grossCents } = xmlItemReforms(items, header, { rules, issuedOn, amountDue, taxes: new Map(facts.items.map((item) => [item.itemNumber, item.taxes])) });
  return {
    rules, issuedOn, amountDue,
    items: new Map([...reforms].map(([itemNumber, value]) => [itemNumber, { issuedOn, treatment: rules.treatment, ...value, amountDueSource: amountDue.source }])),
    reviews: buildReformReviews({ facts, items, rules, amountDueCents: amountDue.cents, amountDueSource: amountDue.source, grossCents }),
  };
}

const pendingReviews = (reform: PreparedReform): ReformReview[] => reform.reviews.filter((item) => item.blocking);

/** Σ da nota inteira, dos itens (a mesma conta das linhas). */
function reformTotals(reform: PreparedReform): NonNullable<XmlEntryReformPreview['totals']> {
  const sum = (pick: (item: ReceiptLineReform) => number) => [...reform.items.values()].reduce((total, item) => total + pick(item), 0);
  return {
    cbsCents: sum((item) => item.cbsCents), ibsCents: sum((item) => item.ibsCents), monophasicCents: sum((item) => item.monoCbsCents + item.monoIbsCents),
    selectiveCents: sum((item) => item.selectiveCents), addedToCostCents: sum((item) => item.addedToCostCents), creditToConfirmCents: sum((item) => item.cbsCreditCents + item.ibsCreditCents),
  };
}

/** FIX-PEND-78: Σ dos créditos abatidos dos itens que viram linha (item sem produto não entra nem abate). */
function enteringCreditCents(prepared: Pick<Prepared, 'lines' | 'credits'>): number {
  const entering = new Set(prepared.lines.map((line) => line.xmlItemNumber));
  return [...entering].reduce((sum, itemNumber) => sum + (prepared.credits.get(itemNumber)?.totalCents ?? 0), 0);
}

const invalid = (message: string, details?: Record<string, unknown>) => new PurchaseXmlError('PURCHASE_XML_REQUEST_INVALID', message, details);

function uuidOf(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw invalid(`${field}: identificador inválido.`);
  return value.toLowerCase();
}

function isValidDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

type NormalizedChoice = { xmlItem: number; productId: string; orderLineId: string | null | undefined; conversionFactor4: number; saveLink: boolean; newLot: ReceiptLot | null; ownUse?: true };

function normalizeChoices(choices: XmlEntryChoiceInput[] | undefined): NormalizedChoice[] {
  if (choices === undefined) return [];
  if (!Array.isArray(choices) || choices.length > 990) throw invalid('Escolhas: lista de até 990 itens.');
  const seen = new Set<number>();
  return choices.map((choice) => {
    if (!choice || typeof choice !== 'object' || !Number.isInteger(choice.xmlItem) || choice.xmlItem < 1 || choice.xmlItem > 990) throw invalid('Escolha: item da nota (nItem) de 1 a 990.');
    if (seen.has(choice.xmlItem)) throw invalid(`O item ${choice.xmlItem} aparece duas vezes nas escolhas.`);
    seen.add(choice.xmlItem);
    if (!Number.isSafeInteger(choice.conversionFactor4) || choice.conversionFactor4 <= 0 || choice.conversionFactor4 > MAX_FACTOR4) {
      throw invalid(`Item ${choice.xmlItem}: o fator de conversão precisa ser maior que zero (×10⁴: "CX com 12" = 120000; 1 para 1 = 10000).`);
    }
    let newLot: ReceiptLot | null = null;
    if (choice.newLot !== undefined && choice.newLot !== null) {
      const code = typeof choice.newLot.code === 'string' ? choice.newLot.code.trim() : '';
      if (!LOT_CODE.test(code)) throw invalid(`Item ${choice.xmlItem}: código do lote com 1 a 60 letras, números, ponto, traço ou barra.`);
      for (const [label, value] of [['validade', choice.newLot.expiresOn], ['fabricação', choice.newLot.manufacturedOn]] as const) {
        if (value !== undefined && (typeof value !== 'string' || !isValidDate(value))) throw invalid(`Item ${choice.xmlItem}: data de ${label} do lote no formato AAAA-MM-DD.`);
      }
      newLot = { code, ...(choice.newLot.expiresOn ? { expiresOn: choice.newLot.expiresOn } : {}), ...(choice.newLot.manufacturedOn ? { manufacturedOn: choice.newLot.manufacturedOn } : {}) };
    }
    return {
      xmlItem: choice.xmlItem,
      productId: uuidOf(choice.productId, `Item ${choice.xmlItem}: produto`),
      orderLineId: choice.orderLineId === undefined ? undefined : choice.orderLineId === null ? null : uuidOf(choice.orderLineId, `Item ${choice.xmlItem}: linha do pedido`),
      conversionFactor4: choice.conversionFactor4,
      saveLink: choice.saveLink === true,
      newLot,
      // Só aparece quando marcado: o pedido sem uso próprio tem o mesmo código de repetição de antes.
      ...(choice.ownUse === true ? { ownUse: true as const } : {}),
    };
  }).sort((left, right) => left.xmlItem - right.xmlItem);
}

function requireKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key.length < 16 || key.length > 128) throw invalid('Chave de envio (idempotencyKey): de 16 a 128 caracteres.');
  return key;
}

/** Nota que pode dar entrada: NF-e autorizada, não recusada pelo destinatário, fora de homologação. */
function enterability(document: ReceivedDocumentSnapshot): { ok: true } | { ok: false; code: 'PURCHASE_XML_HOMOLOGATION' | 'PURCHASE_XML_NOT_ENTERABLE' } {
  if (document.model !== ENTERABLE_MODEL || document.status !== ENTERABLE_STATUS || document.recipientRefused) return { ok: false, code: 'PURCHASE_XML_NOT_ENTERABLE' };
  if (!generatesFinancialEffect(document.environment)) return { ok: false, code: 'PURCHASE_XML_HOMOLOGATION' };
  return { ok: true };
}

function assertEnterable(document: ReceivedDocumentSnapshot): void {
  const check = enterability(document);
  if (!check.ok) {
    throw new PurchaseXmlError(check.code, undefined, { model: document.model, status: document.status, manifestationStatus: document.manifestationStatus, environment: document.environment });
  }
}

const scopeOf = (scope: PurchaseScope): PurchaseScope => ({ tenantId: scope.tenantId, companyId: scope.companyId });
const COST_FIELDS = ['productCents', 'discountCents', 'freightCents', 'insuranceCents', 'otherCents', 'ipiCents', 'icmsStCents', 'costCents', 'estimatedAverageCost',
  'recoverableCredits', 'creditNote', 'reform'] as const;

export class PurchaseXmlEntryService<Tx = unknown> {
  private readonly newId: () => string;

  constructor(private readonly deps: { backend: XmlEntryBackend<Tx>; newId?: () => string }) {
    this.newId = deps.newId ?? (() => randomUUID());
  }

  private get backend(): XmlEntryBackend<Tx> {
    return this.deps.backend;
  }

  private assertAction(ctx: PurchaseReadContext, action: AccessAction): void {
    const decision = decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'purchases', action }));
  }

  private canAccept(ctx: PurchaseReadContext): boolean {
    return decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'approve' }).allowed;
  }

  private async run<T>(scope: PurchaseScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scopeOf(scope), work);
    } catch (error) {
      if (isConcurrencyFailure(error)) throw new PurchaseXmlError('PURCHASE_XML_CONCURRENT_UPDATE');
      if (isOpenManualReceiptDbError(error)) throw new PurchaseXmlError('PURCHASE_XML_OPEN_MANUAL_RECEIPT');
      throw error;
    }
  }

  /**
   * FIX-O10B (M-03): a nota cujo fornecedor tem recebimento manual em aberto não entra (409). A lista só traz os recebimentos que a
   * pessoa vê (empresa, unidade, "só os seus"); valores só para quem vê custo. O caminho: ligar a nota ao recebimento.
   */
  private async assertNoOpenManualReceipt(tx: Tx, ctx: PurchaseReadContext, noteId: string, amountDueCents: number | null): Promise<void> {
    const open = await this.backend.openReceipts.openFor(tx, scopeOf(ctx.scope), noteId);
    if (open.length === 0) return;
    const costVisible = canViewInventoryCost(ctx.access);
    const visible: Array<{ id: string; confirmedAt: string; purchaseOrderId: string | null; totalCostCents?: number }> = [];
    // JUNCAO-O11 (triagem O10, T5): pela porta pública do serviço de recebimentos, numa leitura só.
    const reachable = await this.backend.receipts.visibleByIds(tx, ctx, open.map((item) => item.id));
    for (const item of open) {
      if (reachable.has(item.id)) {
        visible.push({ id: item.id, confirmedAt: item.confirmedAt, purchaseOrderId: item.purchaseOrderId, ...(costVisible ? { totalCostCents: item.totalCostCents } : {}) });
      }
    }
    throw new PurchaseXmlError('PURCHASE_XML_OPEN_MANUAL_RECEIPT', undefined, { receivedDocumentId: noteId, openReceipts: visible, hiddenCount: open.length - visible.length,
      // FIX-F6-W6: ligar não muda a conta que o recebimento já tem, e o recebimento manual não tem campo de CBS e IBS. A pessoa precisa
      // ver, antes de ligar, quanto o fornecedor cobra nesta nota.
      ...(costVisible && amountDueCents !== null ? { noteAmountDueCents: amountDueCents } : {}),
      linkPath: '/api/purchases/receipt-note-links', dismissPath: '/api/purchases/receipt-note-dismissals' });
  }

  /**
   * JUNCAO-O13 (sugestão (b) da R2-M-01): aviso da prévia — os recebimentos manuais ainda abertos do fornecedor da nota que o confirm
   * deles passaria a recusar se a nota entrar agora. Só os que a pessoa vê (mesma regra de alcance do recebimento); os demais só
   * contam. Não recusa nada (a recusa é a do confirm do recebimento) e não entra no hash.
   */
  private async manualReceiptsInReview(tx: Tx, ctx: PurchaseReadContext, noteId: string, purchaseOrderId: string | null): Promise<Prepared['inReview']> {
    const store = this.backend.openReceipts;
    if (!store.inReviewFor) return { visible: [], hidden: 0 };
    const all = await store.inReviewFor(tx, scopeOf(ctx.scope), { noteId, purchaseOrderId, at: (this.backend.now?.() ?? new Date()).toISOString() });
    if (all.length === 0) return { visible: [], hidden: 0 };
    const reachable = await this.backend.receipts.visibleByIds(tx, ctx, all.map((item) => item.id));
    const visible = all.filter((item) => reachable.has(item.id));
    return { visible, hidden: all.length - visible.length };
  }

  private async readDocument(tx: Tx, scope: PurchaseScope, id: string, lock = false): Promise<ReceivedDocumentSnapshot> {
    // FIX-F6-W3: "hoje" da vigência do perfil fiscal (nota sem emissão) é o do relógio injetado, não o do banco.
    const document = await this.backend.documents.read(tx, scope, id, { lock, at: (this.backend.now?.() ?? new Date()).toISOString() });
    if (!document) throw new PurchaseXmlError('PURCHASE_XML_DOCUMENT_NOT_FOUND');
    return document;
  }

  /* ------------------------------------------- consulta ---------------------------------------- */

  async status(ctx: PurchaseReadContext, receivedDocumentId: string): Promise<XmlEntryStatus> {
    this.assertAction(ctx, 'view');
    const id = uuidOf(receivedDocumentId, 'Nota recebida');
    return this.run(ctx.scope, async (tx) => {
      const document = await this.readDocument(tx, ctx.scope, id);
      const entry = await this.backend.entries.findByAccessKey(tx, ctx.scope, document.accessKey);
      return {
        receivedDocumentId: document.id, accessKey: document.accessKey, entered: entry !== null, enteredBy: entry?.kind ?? null,
        receiptId: entry ? await this.visibleReceiptId(tx, ctx, entry) : null,
        enterable: entry ? { ok: false, code: 'PURCHASE_XML_ALREADY_ENTERED' } : enterability(document),
      };
    });
  }

  private async visibleReceiptId(tx: Tx, ctx: PurchaseReadContext, entry: XmlEntryRecord): Promise<string | null> {
    if (!entry.receiptId) return null;
    const receipt = await this.backend.receipts.backend.receipts.find(tx, ctx.scope, entry.receiptId);
    return receipt && this.backend.receipts.isVisible(ctx, receipt) ? receipt.id : null;
  }

  /* ------------------------------------------- prévia ------------------------------------------ */

  async preview(ctx: PurchaseReadContext, input: XmlEntryPreviewInput): Promise<XmlEntryPreview> {
    this.assertAction(ctx, 'create');
    const prepared = await this.prepare(ctx, input, 'preview');
    return this.shapePreview(ctx, prepared);
  }

  private shapePreview(ctx: PurchaseReadContext, prepared: Prepared): XmlEntryPreview {
    const costVisible = canViewInventoryCost(ctx.access);
    const lineById = new Map(prepared.lines.map((line) => [`${line.xmlItemNumber}|${line.lotIndex}`, line]));
    const estimates = new Map(estimateStockEffects(prepared.lines.map((line) => asReceiptLine(line)), prepared.positions).map((effect) => [effect.lineId, effect.estimatedAverageCost]));
    const lines: XmlEntryPreviewLine[] = [];
    for (const item of prepared.items) {
      const suggestion = prepared.suggestions.get(item.itemNumber)!;
      const choice = prepared.choices.get(item.itemNumber);
      const itemLines = prepared.lines.filter((line) => line.xmlItemNumber === item.itemNumber);
      const shown = itemLines.length > 0 ? itemLines : [null];
      const withheld = prepared.withheldCredits.get(item.itemNumber);
      for (const line of shown) {
        const key = line ? `${line.xmlItemNumber}|${line.lotIndex}` : `${item.itemNumber}|0`;
        const row: XmlEntryPreviewLine = {
          xmlItem: item.itemNumber, lotIndex: line?.lotIndex ?? 0, lineId: line?.id ?? '', supplierCode: item.supplierCode, gtin: item.gtin, name: item.name,
          commercialUnit: item.commercialUnit, purchaseUnit: item.purchaseUnit, qtyMilli: line?.qtyMilli ?? item.qtyMilli, suggestion,
          chosen: { productId: choice?.productId ?? null, orderLineId: choice?.orderLineId ?? null, conversionFactor4: choice?.conversionFactor4 ?? suggestion.conversionFactor4 },
          qtyStockMilli: lineById.get(key)?.stockQtyMilli ?? 0, lot: line?.lot ?? null, lotMissing: line ? prepared.lotMissing.has(line.id) : false,
          productCents: line?.productCents ?? item.productCents, discountCents: line?.discountCents ?? item.discountCents,
          freightCents: item.freightCents, insuranceCents: item.insuranceCents, otherCents: item.otherCents,
          ipiCents: line?.ipiCents ?? item.ipiCents, icmsStCents: line?.icmsStCents ?? item.icmsStCents,
          ...(line ? { costCents: line.costCents, estimatedAverageCost: estimates.get(line.id) ?? '0.0000' } : {}),
          recoverableCredits: { ...prepared.credits.get(item.itemNumber)! },
          ...(withheld ? { creditNote: { reason: withheld, message: CREDIT_WITHHELD_MESSAGES[withheld] } } : {}),
          ...(prepared.reform ? { reform: { ...(line?.reform ?? prepared.reform.items.get(item.itemNumber)!) } } : {}),
        };
        if (!costVisible) for (const field of COST_FIELDS) delete row[field];
        // FIX-O14A (R3-M-02): (V + c) / (Q + q) com o custo médio atual deixaria achar Q — o produto em contagem cega sai sem o estimado.
        if (line && prepared.blind.hidesCompany(line.productId)) {
          delete row.estimatedAverageCost;
          row.blindCount = true;
        }
        lines.push(row);
      }
    }
    const pendingDivergenceIds = prepared.divergences.filter((item) => item.blocking).map((item) => item.id);
    return {
      document: { id: prepared.document.id, accessKey: prepared.document.accessKey, emitterCnpj: prepared.document.emitterCnpj, emitterName: prepared.document.emitterName,
        environment: prepared.document.environment },
      supplier: prepared.supplier,
      purchaseOrderId: prepared.order?.id ?? null,
      locationId: prepared.location.id,
      receiptId: prepared.receiptId,
      lines,
      ...(costVisible ? {
        header: { freightCents: prepared.header.freightCents, insuranceCents: prepared.header.insuranceCents, otherCents: prepared.header.otherCents,
          discountCents: prepared.header.discountCents, totalCents: prepared.header.totalCents },
        totals: { goodsCents: prepared.lines.reduce((sum, line) => sum + line.productCents, 0), totalCostCents: prepared.lines.reduce((sum, line) => sum + line.costCents, 0),
          recoverableCreditCents: enteringCreditCents(prepared) },
      } : {}),
      acquisitionCredit: { ...prepared.creditRules, abates: { ...prepared.creditRules.abates } },
      ...(prepared.reform ? { reform: this.shapeReform(prepared.reform, costVisible) } : {}),
      unmatchedItems: prepared.unmatched,
      divergences: prepared.divergences.map(({ acceptedAt: _at, acceptedBy: _by, ...rest }) => rest),
      pendingDivergenceIds,
      canAcceptDivergences: this.canAccept(ctx),
      payable: { existingDocumentId: prepared.document.payableDocumentId, willCreate: prepared.document.payableDocumentId === null },
      costVisible,
      readyToConfirm: prepared.unmatched.length === 0 && prepared.lotMissing.size === 0,
      previewHash: prepared.previewHash,
      manualReceiptsInReview: prepared.inReview.visible,
      hiddenManualReceiptsInReview: prepared.inReview.hidden,
      ...(prepared.lines.some((line) => prepared.blind.hidesCompany(line.productId)) ? { blindCountActive: true as const } : {}),
    };
  }

  /** FIX-CUSTO-2027: a mensagem e as conferências para todos; os valores só para quem vê custo (R-F5-08). */
  private shapeReform(reform: PreparedReform, costVisible: boolean): XmlEntryReformPreview {
    return {
      treatment: reform.rules.treatment, reason: reform.rules.reason, message: reform.rules.message, issuedOn: reform.issuedOn,
      ...(costVisible ? { amountDue: { ...reform.amountDue }, totals: reformTotals(reform) } : {}),
      reviews: reform.reviews.map(({ expectedCents, foundCents, ...rest }) => ({ ...rest, ...(costVisible && expectedCents !== undefined && foundCents !== undefined ? { expectedCents, foundCents } : {}) })),
      pendingReviewIds: pendingReviews(reform).map((item) => item.id),
    };
  }

  /**
   * Prepara FORA da transação de escrita: duas transações curtas de leitura e a leitura do XML entre elas (sem transação
   * aberta). `mode = 'confirm'` não recusa a nota já entrada (a confirmação decide replay × 409 antes).
   */
  private async prepare(ctx: PurchaseReadContext, input: XmlEntryPreviewInput, mode: 'preview' | 'confirm'): Promise<Prepared> {
    if (!input || typeof input !== 'object') throw invalid('Corpo da entrada por XML inválido.');
    const receivedDocumentId = uuidOf(input.receivedDocumentId, 'Nota recebida');
    const locationId = uuidOf(input.locationId, 'Depósito');
    const purchaseOrderId = input.purchaseOrderId === undefined || input.purchaseOrderId === null ? null : uuidOf(input.purchaseOrderId, 'Pedido de compra');
    const choicesIn = normalizeChoices(input.choices);

    /* leitura 1: a nota e a entrada já feita */
    const first = await this.run(ctx.scope, async (tx) => {
      const document = await this.readDocument(tx, ctx.scope, receivedDocumentId);
      const entry = await this.backend.entries.findByAccessKey(tx, ctx.scope, document.accessKey);
      return { document, entry, receiptId: entry ? await this.visibleReceiptId(tx, ctx, entry) : null };
    });
    const document = first.document;
    if (mode === 'preview' && first.entry) throw alreadyEntered(first.entry, first.receiptId);
    assertEnterable(document);
    if (!document.xmlFile) throw new PurchaseXmlError('PURCHASE_XML_UNAVAILABLE');

    /* o XML, fora de qualquer transação */
    const bytes = await this.backend.xml.fetch(document.xmlFile);
    const parsed = readNfeItems(bytes);
    if (!parsed.valid) throw new PurchaseXmlError('PURCHASE_XML_INVALID', undefined, { reason: parsed.reason });
    if (parsed.facts.environment === '2') throw new PurchaseXmlError('PURCHASE_XML_HOMOLOGATION', undefined, { environment: 'homologacao' });
    if (parsed.facts.accessKey !== document.accessKey) throw new PurchaseXmlError('PURCHASE_XML_INVALID', undefined, { reason: 'chave_diverge_da_nota' });
    if (parsed.facts.emitterCnpj !== document.emitterCnpj.toUpperCase()) throw new PurchaseXmlError('PURCHASE_XML_INVALID', undefined, { reason: 'emitente_diverge_da_nota' });
    const known = new Set(parsed.items.map((item) => item.itemNumber));
    const strange = choicesIn.find((choice) => !known.has(choice.xmlItem));
    if (strange) throw new PurchaseXmlError('PURCHASE_XML_CHOICE_INVALID', `O item ${strange.xmlItem} não existe nesta nota.`, { xmlItem: strange.xmlItem });
    // FIX-PEND-78 (CPC 16): o crédito recuperável pelo regime do estabelecimento que recebeu a nota (lido na leitura 1).
    // FIX-CUSTO-2027: na nota de 2027 em diante, CBS, IBS e Imposto Seletivo por fora (null = nota de 2026).
    const reform = prepareReform(document, parsed.items, parsed.header, parsed.reform, this.backend.now?.() ?? new Date());
    const creditRules = acquisitionCreditRules(document.acquisitionCredit ?? NO_ACQUISITION_CREDIT, { reform2027: reform !== null });
    const costHeader = { ...parsed.header, emitterCrt: parsed.reform.emitterCrt };
    const ownUseItems = choicesIn.filter((choice) => choice.ownUse).map((choice) => choice.xmlItem);
    const costItems = parsed.items.map((item) => ({ ...item, ownUse: ownUseItems.includes(item.itemNumber) }));
    const credits = xmlItemCredits(costItems, creditRules, costHeader);
    const withheldCredits = xmlItemWithheldCredits(costItems, creditRules, costHeader);
    const costs = xmlItemCosts(costItems, costHeader, creditRules, reform ? new Map([...reform.items].map(([itemNumber, item]) => [itemNumber, item.addedToCostCents])) : undefined);

    /* leitura 2: pedido, fornecedor, depósito, vínculos, catálogo, regras de lote e posição do estoque */
    const receipts = this.backend.receipts;
    return this.run(ctx.scope, async (tx) => {
      if (mode === 'preview') await this.assertNoOpenManualReceipt(tx, ctx, document.id, reform?.amountDue.cents ?? null);
      const location = await receipts.usableLocation(tx, ctx, locationId);
      const order = purchaseOrderId ? await receipts.visibleOrder(tx, ctx, purchaseOrderId) : null;
      const emitter = document.emitterCnpj.toUpperCase();
      let supplier: { partyId: string; name: string };
      if (order) {
        const orderDocument = await this.backend.entries.partyDocument(tx, ctx.scope, order.supplierPartyId);
        if ((orderDocument ?? '').toUpperCase() !== emitter) throw new PurchaseXmlError('PURCHASE_XML_SUPPLIER_MISMATCH', undefined, { emitterCnpj: emitter });
        const party = (await receipts.backend.purchases.references.suppliers(tx, ctx.scope, [order.supplierPartyId])).get(order.supplierPartyId);
        supplier = { partyId: order.supplierPartyId, name: party?.name ?? '' };
      } else {
        const party = await this.backend.entries.supplierByDocument(tx, ctx.scope, emitter);
        if (!party || !party.isSupplier || !party.active) throw new PurchaseXmlError('PURCHASE_XML_SUPPLIER_NOT_FOUND', undefined, { emitterCnpj: emitter });
        supplier = { partyId: party.id, name: party.name };
      }
      const links = await this.backend.entries.links(tx, ctx.scope, supplier.partyId, parsed.items.map((item) => ({ supplierCode: item.supplierCode, purchaseUnit: item.purchaseUnit })));
      const catalog = await this.backend.entries.catalogMatches(tx, ctx.scope, [...new Set(parsed.items.flatMap((item) => (item.gtin ? [item.gtin] : [])))],
        [...new Set(parsed.items.map((item) => item.supplierCode))]);
      const orderLines = order ? order.lines.map((line) => ({ id: line.id, productId: line.productId, purchaseUnit: line.purchaseUnit, conversionFactor4: line.conversionFactor4 })) : [];
      const candidates = { links, byGtin: catalog.byGtin, bySku: catalog.bySku, orderLines };
      const suggestions = new Map(parsed.items.map((item) => [item.itemNumber, suggestMatch(item, candidates, { singleItem: parsed.items.length === 1 })]));

      // Escolha efetiva por item: a da pessoa; sem ela, a sugestão (com produto).
      const chosenById = new Map(choicesIn.map((choice) => [choice.xmlItem, choice]));
      const productIds = [...new Set([...choicesIn.map((choice) => choice.productId),
        ...[...suggestions.values()].flatMap((suggestion) => (suggestion.productId ? [suggestion.productId] : []))])].sort();
      const products = await receipts.backend.purchases.references.products(tx, ctx.scope, productIds);
      const rules = await receipts.backend.catalog.lotRules(tx, ctx.scope, productIds);
      const choices = new Map<number, XmlLineChoice & { saveLink: boolean }>();
      for (const item of parsed.items) {
        const explicit = chosenById.get(item.itemNumber);
        const suggestion = suggestions.get(item.itemNumber)!;
        if (!explicit && !suggestion.productId) continue;
        const productId = explicit?.productId ?? suggestion.productId!;
        const product = products.get(productId);
        if (!product || product.type !== 'produto' || !product.active) {
          if (!explicit) continue; // sugestão que não serve mais (produto inativo) → o item fica sem vínculo
          throw new PurchaseXmlError('PURCHASE_XML_CHOICE_INVALID', `Item ${item.itemNumber}: o produto escolhido não é um produto ativo do catálogo desta empresa.`,
            { xmlItem: item.itemNumber, productId });
        }
        const factor = explicit?.conversionFactor4 ?? suggestion.conversionFactor4 ?? DEFAULT_FACTOR4;
        let orderLineId: string | null;
        if (explicit && explicit.orderLineId !== undefined) {
          orderLineId = explicit.orderLineId;
          if (orderLineId !== null) {
            const line = order?.lines.find((candidate) => candidate.id === orderLineId);
            if (!line || line.productId !== productId || line.purchaseUnit !== item.purchaseUnit || line.conversionFactor4 !== factor) {
              throw new PurchaseXmlError('PURCHASE_XML_CHOICE_INVALID',
                `Item ${item.itemNumber}: a linha do pedido escolhida não confere (outro produto, outra unidade de compra ou outro fator de conversão).`, { xmlItem: item.itemNumber });
            }
          }
        } else {
          orderLineId = orderLineFor(orderLines, productId, item.purchaseUnit, factor)?.id ?? null;
        }
        choices.set(item.itemNumber, { productId, orderLineId, conversionFactor4: factor, newLot: explicit?.newLot ?? null, saveLink: explicit?.saveLink === true });
      }
      const unmatched = parsed.items.filter((item) => !choices.has(item.itemNumber)).map((item) => item.itemNumber);
      const receiptId = xmlReceiptId(ctx.scope, document.id);
      const tracksLots = (productId: string) => rules.get(productId)?.tracksLots === true;
      const lines = buildXmlLines(receiptId, parsed.items, costs, choices, tracksLots, reform?.items);
      const lotMissing = new Set(lines.filter((line) => {
        const rule = rules.get(line.productId);
        return rule?.tracksLots === true && (!line.lot || (rule.tracksExpiry && !line.lot.expiresOn));
      }).map((line) => line.id));
      // Divergência só com o pedido vinculado (o mesmo cálculo que o recebimento grava na confirmação).
      const divergences = order ? computeDivergences(receiptId, lines.map((line) => ({ id: line.id, orderLineId: line.orderLineId, productId: line.productId,
        qtyMilli: line.qtyMilli, unitPriceCents: line.unitPriceCents })), order.lines.map((line) => ({
        id: line.id, productId: line.productId, qtyMilli: line.qtyMilli, receivedQtyMilli: line.receivedQtyMilli, unitPriceCents: line.unitPriceCents,
      }))) : [];
      const positions = new Map<string, { qtyMilli: number; valueCents: number }>();
      for (const productId of [...new Set(lines.map((line) => line.productId))].sort()) {
        const position = await receipts.backend.ledger.position(tx, scopeOf(ctx.scope), productId);
        positions.set(productId, { qtyMilli: position.qtyMilli, valueCents: position.valueCents });
      }
      const previewHash = xmlPreviewHash({
        receivedDocumentId: document.id, accessKey: document.accessKey, xmlSha256: document.xmlFile!.sha256, purchaseOrderId: order?.id ?? null,
        supplierPartyId: supplier.partyId, locationId: location.id, header: parsed.header, lines, unmatchedItems: unmatched, divergences, ownUseItems,
        ...(reform ? { reform: { treatment: reform.rules.treatment, amountDueCents: reform.amountDue.cents, amountDueSource: reform.amountDue.source, reviews: reform.reviews } } : {}),
      });
      const inReview = mode === 'preview' ? await this.manualReceiptsInReview(tx, ctx, document.id, order?.id ?? null) : { visible: [], hidden: 0 };
      // FIX-O14A (R3-M-02): lido na mesma transação da posição (falha fechada sem a porta: tudo oculto para quem não aprova).
      const blind = mode === 'preview' ? await purchaseBlindScope(tx, ctx, receipts.backend.blindCounts) : NO_BLIND_SCOPE;
      return {
        document, xmlSha256: document.xmlFile!.sha256, items: parsed.items, header: parsed.header, supplier, order, location, receiptId, suggestions, choices, lines,
        unmatched, lotMissing, divergences, positions, previewHash, inReview, blind, creditRules, credits, withheldCredits, reform,
      };
    });
  }

  /* ------------------------------------------- confirmação ------------------------------------- */

  async confirm(ctx: PurchaseActorContext, input: XmlEntryConfirmInput): Promise<XmlEntryConfirmResult> {
    this.assertAction(ctx, 'create');
    if (!input || typeof input !== 'object') throw invalid('Corpo da entrada por XML inválido.');
    const key = requireKey(input.idempotencyKey);
    if (typeof input.previewHash !== 'string' || !HASH.test(input.previewHash)) throw invalid('previewHash: use o valor de 64 caracteres da prévia.');
    if (input.acceptedDivergenceIds !== undefined && (!Array.isArray(input.acceptedDivergenceIds) || input.acceptedDivergenceIds.length > 4000)) {
      throw invalid('acceptedDivergenceIds: lista de ids das divergências aceitas.');
    }
    const accepted = [...new Set((input.acceptedDivergenceIds ?? []).map((value) => uuidOf(value, 'Divergência aceita')))].sort();
    if (accepted.length > 0) this.assertAction(ctx, 'approve');
    if (input.acceptedReviewIds !== undefined && (!Array.isArray(input.acceptedReviewIds) || input.acceptedReviewIds.length > 4000 || input.acceptedReviewIds.some((id) => typeof id !== 'string' || !REVIEW_ID.test(id)))) {
      throw invalid('acceptedReviewIds: lista das conferências da nota marcadas na prévia.');
    }
    const acceptedReviews = [...new Set(input.acceptedReviewIds ?? [])].sort();
    const receivedDocumentId = uuidOf(input.receivedDocumentId, 'Nota recebida');
    const fingerprint = purchaseFingerprint({
      kind: 'purchase-xml-entry-confirm:v1', receivedDocumentId, locationId: uuidOf(input.locationId, 'Depósito'),
      purchaseOrderId: input.purchaseOrderId === undefined || input.purchaseOrderId === null ? null : uuidOf(input.purchaseOrderId, 'Pedido de compra'),
      choices: normalizeChoices(input.choices).map((choice) => ({ ...choice, orderLineId: choice.orderLineId === undefined ? '(sugestao)' : choice.orderLineId })),
      previewHash: input.previewHash, accepted, ...(acceptedReviews.length > 0 ? { acceptedReviews } : {}),
    });

    // Repetição (mesma chave e mesmo corpo) ou nota já entrada: decidido ANTES de preparar (nada é relido do armazenamento).
    const existing = await this.run(ctx.scope, async (tx) => {
      const document = await this.readDocument(tx, ctx.scope, receivedDocumentId);
      const entry = await this.backend.entries.findByAccessKey(tx, ctx.scope, document.accessKey);
      return entry ? this.resolveExisting(tx, ctx, entry, key, fingerprint) : null;
    });
    if (existing) return existing;

    const prepared = await this.prepare(ctx, input, 'confirm');
    if (prepared.previewHash !== input.previewHash) throw new PurchaseXmlError('PURCHASE_XML_PREVIEW_STALE');
    if (prepared.unmatched.length > 0) throw new PurchaseXmlError('PURCHASE_XML_ITEM_UNMATCHED', undefined, { items: prepared.unmatched });
    // FIX-CUSTO-2027: cada ponto de conferência da nota precisa do aceite explícito (nada é estimado nem ajustado sem a pessoa ver).
    const pending = prepared.reform ? pendingReviews(prepared.reform) : [];
    const strangeReview = acceptedReviews.find((id) => !pending.some((item) => item.id === id));
    if (strangeReview) throw invalid('Uma das conferências marcadas não existe nesta nota. Abra a prévia de novo.', { reviewId: strangeReview });
    const missing = pending.filter((item) => !acceptedReviews.includes(item.id));
    if (missing.length > 0) {
      throw new PurchaseXmlError('PURCHASE_XML_REVIEW_REQUIRED', undefined, { reviews: missing.map(({ id, code, xmlItem, message }) => ({ id, code, xmlItem, message })) });
    }

    try {
      return await this.run(ctx.scope, async (tx) => {
        /* T1 — a nota (portão) e a reconferência do que foi preparado */
        const document = await this.readDocument(tx, ctx.scope, receivedDocumentId, true);
        assertEnterable(document);
        if (document.xmlFile?.sha256 !== prepared.xmlSha256 || document.accessKey !== prepared.document.accessKey) throw new PurchaseXmlError('PURCHASE_XML_CONCURRENT_UPDATE');
        // FIX-F6-W6: o custo e o crédito saíram do perfil fiscal lido antes; se ele mudou enquanto o XML era lido, a prévia já não vale.
        if (!sameTaxProfile(document.acquisitionCredit, prepared.document.acquisitionCredit)) throw new PurchaseXmlError('PURCHASE_XML_PREVIEW_STALE');
        const entry = await this.backend.entries.findByAccessKey(tx, ctx.scope, document.accessKey);
        if (entry) return this.resolveExisting(tx, ctx, entry, key, fingerprint);
        // FIX-O10B (M-03): conferido de novo com a nota travada (o banco recusa também, gatilho da 20261213001500).
        await this.assertNoOpenManualReceipt(tx, ctx, document.id, prepared.reform?.amountDue.cents ?? null);

        /* T1 (o recebimento nasce aqui) → T2–T5 razão → T6 pedido → T7: pelo serviço do recebimento, em modo XML */
        const confirmed = await this.backend.receipts.enterFromXml(tx, ctx, {
          receiptId: prepared.receiptId, purchaseOrderId: prepared.order?.id ?? null, supplierPartyId: prepared.supplier.partyId, locationId: prepared.location.id,
          receivedFiscalDocumentId: document.id, notePayableDocumentId: document.payableDocumentId,
          noteAmountDue: prepared.reform ? { ...prepared.reform.amountDue } : { source: 'vnf', cents: null },
          header: { freightCents: prepared.header.freightCents, insuranceCents: prepared.header.insuranceCents, otherCents: prepared.header.otherCents,
            discountCents: prepared.header.discountCents },
          lines: prepared.lines.map((line, index) => ({ ...asReceiptLine(line), lineNo: index + 1 })),
          acceptedDivergenceIds: accepted, idempotencyKey: key, requestFingerprint: fingerprint, confirmFingerprint: fingerprint,
        });

        /* T7 — a entrada da nota (índice único por chave: rede de segurança entre os dois caminhos) e os vínculos salvos */
        const entryId = this.newId();
        await this.backend.entries.insert(tx, ctx.scope, {
          id: entryId, kind: 'entrada_xml', accessKey: document.accessKey, receivedFiscalDocumentId: document.id, receiptId: confirmed.receipt.id, fiscalProductImportId: null,
          supplierPartyId: prepared.supplier.partyId, purchaseOrderId: prepared.order?.id ?? null, idempotencyKey: key, requestFingerprint: fingerprint,
          previewHash: prepared.previewHash, createdBy: ctx.actorId,
        });
        const savedLinks: Array<{ xmlItem: number; version: number }> = [];
        for (const item of prepared.items) {
          const choice = prepared.choices.get(item.itemNumber);
          if (!choice?.saveLink) continue;
          const saved = await this.backend.entries.saveLink(tx, ctx.scope, {
            supplierPartyId: prepared.supplier.partyId, supplierCode: item.supplierCode, purchaseUnit: item.purchaseUnit, productId: choice.productId,
            conversionFactor4: choice.conversionFactor4, createdBy: ctx.actorId,
          });
          if (saved.saved) savedLinks.push({ xmlItem: item.itemNumber, version: saved.version });
        }
        const auditTx = this.backend.receipts.backend.purchases.auditTransaction(tx);
        await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.xml_entry.confirm', resource: 'purchase_xml_entries', recordId: entryId,
          summary: `Entrada por XML da nota recebida ${document.accessKey}: ${prepared.lines.length} item(ns) no estoque pelo recebimento ${confirmed.receipt.id}`,
          after: { receivedFiscalDocumentId: document.id, accessKey: document.accessKey, receiptId: confirmed.receipt.id, purchaseOrderId: prepared.order?.id ?? null,
            supplierPartyId: prepared.supplier.partyId, lines: prepared.lines.length, payableDocumentId: confirmed.receipt.payableDocumentId, savedLinks,
            // FIX-PEND-78 (CPC 16): o regime usado e o crédito abatido do custo ficam na trilha (o custo gravado já vem líquido).
            acquisitionCredit: { regime: prepared.creditRules.regime, reason: prepared.creditRules.reason, abates: { ...prepared.creditRules.abates },
              recoverableCreditCents: enteringCreditCents(prepared),
              ...(prepared.withheldCredits.size > 0 ? { withheld: [...prepared.withheldCredits].map(([xmlItem, reason]) => ({ xmlItem, reason })) } : {}) },
            // FIX-CUSTO-2027: o que a nota de 2027 cobrou, o que entrou no custo, o crédito a confirmar e o que a pessoa conferiu.
            ...(prepared.reform ? { reform: { treatment: prepared.reform.rules.treatment, reason: prepared.reform.rules.reason, issuedOn: prepared.reform.issuedOn,
              amountDueCents: prepared.reform.amountDue.cents, amountDueSource: prepared.reform.amountDue.source, ...reformTotals(prepared.reform), acceptedReviews } } : {}) } }, auditTx);
        for (const link of savedLinks) {
          await ctx.audit({ scope: scopeOf(ctx.scope), action: 'purchases.supplier_link.save', resource: 'purchase_supplier_product_links', recordId: prepared.supplier.partyId,
            summary: `Vínculo do item ${link.xmlItem} da nota salvo (versão ${link.version})`, after: { xmlItem: link.xmlItem, version: link.version } }, auditTx);
        }
        return { receiptId: confirmed.receipt.id, payableDocumentId: confirmed.receipt.payableDocumentId, replayed: false, receipt: confirmed.receipt,
          orderStatus: confirmed.orderStatus, movements: confirmed.movements };
      });
    } catch (error) {
      if (!(error instanceof XmlEntryConflict) || error.constraint === 'link_version') {
        if (error instanceof XmlEntryConflict) throw new PurchaseXmlError('PURCHASE_XML_CONCURRENT_UPDATE');
        throw error;
      }
      // A corrida que escapou da trava da nota (a mesma chave entrou pelo outro caminho ao mesmo tempo): a transação voltou;
      // relê e responde como a nota já entrada (ou repete, se a vencedora foi esta mesma chave).
      const winner = await this.run(ctx.scope, async (tx) => {
        const document = await this.readDocument(tx, ctx.scope, receivedDocumentId);
        const entry = await this.backend.entries.findByAccessKey(tx, ctx.scope, document.accessKey);
        return entry ? this.resolveExisting(tx, ctx, entry, key, fingerprint) : null;
      });
      if (winner) return winner;
      throw new PurchaseXmlError('PURCHASE_XML_CONCURRENT_UPDATE');
    }
  }

  /** Nota já com entrada: a mesma chave e o mesmo corpo de quem enviou → repete; outro corpo → 409; senão → já entrou. */
  private async resolveExisting(tx: Tx, ctx: PurchaseReadContext, entry: XmlEntryRecord, key: string, fingerprint: string): Promise<XmlEntryConfirmResult> {
    if (entry.kind === 'entrada_xml' && entry.idempotencyKey === key && entry.createdBy === ctx.actorId) {
      if (entry.requestFingerprint !== fingerprint) throw new PurchaseXmlError('PURCHASE_XML_IDEMPOTENCY_CONFLICT');
      const result = await this.backend.receipts.confirmedResult(tx, ctx, entry.receiptId!);
      return { receiptId: result.receipt.id, payableDocumentId: result.receipt.payableDocumentId, replayed: true, receipt: result.receipt, orderStatus: result.orderStatus,
        movements: result.movements };
    }
    throw alreadyEntered(entry, await this.visibleReceiptId(tx, ctx, entry));
  }
}

function sameTaxProfile(left: AcquisitionCreditPolicy = NO_ACQUISITION_CREDIT, right: AcquisitionCreditPolicy = NO_ACQUISITION_CREDIT): boolean {
  return left.regime === right.regime && left.pisCofinsRegime === right.pisCofinsRegime && (left.ibsCbsRegime ?? null) === (right.ibsCbsRegime ?? null);
}

function alreadyEntered(entry: XmlEntryRecord, visibleReceiptId: string | null): PurchaseXmlError {
  const viaImport = entry.kind === 'importacao_produtos';
  return new PurchaseXmlError('PURCHASE_XML_ALREADY_ENTERED',
    viaImport
      ? 'Esta nota já deu entrada no estoque pela importação de produtos da nota (chave de acesso). Uma entrada por nota: para corrigir, faça um ajuste de estoque.'
      : undefined,
    { enteredBy: entry.kind, reason: viaImport ? 'entrou pela importação de produtos' : entry.kind === 'vinculo_recebimento' ? 'ligada a um recebimento manual' : 'entrou por XML',
      ...(visibleReceiptId ? { receiptId: visibleReceiptId } : {}) });
}

/** A linha do XML no formato da linha do recebimento da C2 (para as contas de divergência e de custo médio estimado). */
function asReceiptLine(line: XmlEntryLine): Omit<ReceiptLine, 'stockMovementId' | 'lotId'> & { xmlItemNumber: number; stockMovementId: null; lotId: null } {
  return {
    id: line.id, lineNo: 0, orderLineId: line.orderLineId, productId: line.productId, qtyMilli: line.qtyMilli, purchaseUnit: line.purchaseUnit,
    conversionFactor4: line.conversionFactor4, stockQtyMilli: line.stockQtyMilli, unitPriceCents: line.unitPriceCents, discountCents: line.discountCents,
    ipiCents: line.ipiCents, icmsStCents: line.icmsStCents, productCents: line.productCents, costCents: line.costCents, lot: line.lot, xmlItemNumber: line.xmlItemNumber,
    ...(line.reform ? { reform: line.reform } : {}),
    stockMovementId: null, lotId: null,
  };
}

export type { MatchReason };
