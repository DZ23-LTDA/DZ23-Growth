/**
 * F4-E4 (REQ-F4-009, REQ-F4-010, REQ-F4-050): devolução e nota complementar — tipos, portas e erros.
 *
 * - A devolução e a complementar são NOTAS NOVAS (NF-e, finalidade 4 e 2) que referenciam a chave da original e saem pelo
 *   MESMO serviço de emissão da D4 (prévia, `previewHash`, chave de idempotência, máquina de estados, trilha, "só os seus").
 * - A operação de origem é o PEDIDO (`fiscal_return_requests`, só-inserção): a origem `devolucao`/`complementar` da D4
 *   aponta para ele (`origin.id` = id do pedido). O pedido congela os itens da nota original como foram faturados e as
 *   linhas pedidas; cada pedido é uma origem própria, então várias devoluções parciais da mesma nota convivem sem violar
 *   "uma nota viva por origem" (índices das migrações 000550 e 001250).
 * - Soma das devoluções ≤ faturado, por item: conferida na transação da EMISSÃO (com trava por nota original), contando só
 *   as devoluções com nota viva (rejeitada, denegada, erro de envio e cancelada devolvem o saldo).
 * - Quantidade em texto decimal de até 4 casas; dinheiro em centavos inteiros.
 */

import type { CollectedTaxes, PriceTaxMode } from '../../../../../shared/src/price-tax.js';
import type { OriginalTaxes, OriginalTaxLine } from '../../tax-engine/calculation.types.js';
import type { OtherOnTopTax } from '../../price-composition/composition.types.js';
import type { FiscalCalculationDraft } from '../../tax-engine/preview.service.js';
import type { FiscalDocumentV2, FiscalScope } from '../../issuance/fiscal-document.types.js';
import type { FiscalEnvironment } from '../../providers/fiscal-provider.port.js';
import type { Dz23Identification } from '../../providers/translation/dz23-document.js';

export const RETURN_REQUEST_KINDS = ['devolucao', 'complementar'] as const;
export type ReturnRequestKind = (typeof RETURN_REQUEST_KINDS)[number];

/** De onde vem a nota original: emitida pelo DZ23 ou recebida (F1) com chave. */
export const RETURN_SOURCES = ['emitida', 'recebida'] as const;
export type ReturnSource = (typeof RETURN_SOURCES)[number];

/** O que a complementar completa (plano E4: valor, imposto ou frete faltante). */
export const COMPLEMENTARY_KINDS = ['valor', 'imposto', 'frete'] as const;
export type ComplementaryKind = (typeof COMPLEMENTARY_KINDS)[number];

/** Modelos que podem ser devolvidos (a devolução de NFC-e sai em NF-e referenciando a chave 65). */
export const RETURNABLE_MODELS = ['nfe', 'nfce'] as const;
export type ReturnableModel = (typeof RETURNABLE_MODELS)[number];

/** IPI e ICMS-ST de uma linha, em centavos. */
export type OnTopAmounts = Partial<Record<OtherOnTopTax, number>>;

/** Item da nota original como foi faturado (congelado no pedido). */
export interface ReturnOriginalItem {
  itemId: string;
  description: string;
  ncm: string | null;
  cest: string | null;
  origin: number | null;
  nbs: string | null;
  lc116: string | null;
  cclasstrib: string | null;
  indOp: string | null;
  /** Quantidade faturada (texto decimal, até 4 casas). */
  quantity: string;
  unitCents: number;
  discountCents: number;
  /** Valor bruto faturado (preço × quantidade, NBR 5891). */
  grossCents: number;
  /** R27-B6: a nota original saiu com o preço composto; são as partes da linha como foram nela. O cabeçalho da original fica zerado. */
  composed?: { productCents: number; discountCents: number; freightCents: number; insuranceCents: number; otherCents: number };
  /**
   * R27-JAN: CBS e IBS do item na original. `null` = a original não traz base e alíquota que se possa copiar; ausente = pedido gravado
   * antes desta versão (tratado como `null`).
   */
  ibsCbs?: OriginalReform | null;
  /** FIX-R27-JAN: ICMS (e, na nota emitida, PIS e COFINS) do item na original. `null` = não dá para copiar; ausente = pedido de antes desta versão. */
  taxes?: Omit<OriginalTaxes, 'accessKey'> | null;
  /** R-R27-B6-05: IPI e ICMS-ST cobrados na linha da nota original. Ausente: sem os dois, nota recebida ou pedido de antes desta versão. */
  onTop?: OnTopAmounts;
}

/** CBS e IBS de um item da original. `lines` vazia = a original legitimamente não tem (fornecedor do Simples ou MEI). */
export interface OriginalReform {
  cclasstrib: string | null;
  baseCents: number;
  /** Valor da operação do item (com descontos, frete, seguro e outras): a proporção da complementar. `null` na nota recebida. */
  valueCents: number | null;
  lines: Array<{
    taxKind: 'cbs' | 'ibs_uf' | 'ibs_mun';
    /** Alíquota efetiva. */
    ratePpm: number;
    nominalRatePpm?: number;
    rateReductionPpm?: number;
    amountCents: number;
    /** Ausente na nota recebida: o XML não diz (decidido pela data da original). */
    informative?: boolean;
  }>;
}

/** O que uma devolução viva já levou da original, lido do cálculo gravado dela. */
export interface MirroredPart {
  baseCents: number;
  amounts: Record<'cbs' | 'ibs_uf' | 'ibs_mun', number>;
}

/** Base de ICMS, PIS e COFINS que uma devolução viva já levou da original, por imposto. */
export type MirroredTaxes = Array<Pick<OriginalTaxLine, 'taxKind' | 'baseCents'>>;

export interface ReturnOriginal {
  /** R27-B6: como o preço da venda foi combinado (a trava de 2027 é por modo). Ausente: venda sem composição. */
  priceMode?: PriceTaxMode;
  source: ReturnSource;
  /** Nota emitida pelo DZ23 (`fiscal_documents.id`); null na recebida. */
  documentId: string | null;
  /** Nota recebida (`fiscal_received_documents.id`); null na emitida. */
  receivedId: string | null;
  model: ReturnableModel;
  accessKey: string;
  establishmentId: string;
  /** Data do fato gerador da original (IBS/CBS da devolução seguem as regras dela). */
  factDate: string;
  /** Dono da operação de origem da original ("só os seus"); na recebida, quem pediu a devolução. */
  ownerUserId: string;
  recipientPartyId: string | null;
  /** Destinatário da devolução para o cálculo (na emitida, o cliente; na recebida, o fornecedor). */
  recipient: FiscalCalculationDraft['recipient'];
  /** Fornecedor da recebida (CNPJ/CPF e nome do XML); null na emitida (o cliente é a pessoa `recipientPartyId`). */
  counterpart: { document: string; name: string | null } | null;
  header: { freightCents: number; insuranceCents: number; otherCents: number; discountCents: number };
  items: ReturnOriginalItem[];
  /**
   * ONB-T18: identificação da operação original congelada no pedido (destinatário, código/unidade/GTIN de cada item e formas
   * de pagamento), para o documento do emissor. Emitida: o cliente, o catálogo e as parcelas da venda; recebida: o fornecedor e
   * os itens do XML. Ausente (pedido anterior a esta versão): a tradução recusa com o motivo.
   */
  identity?: ReturnIdentity;
}

/** Partes da identificação (`Dz23Identification`) que vêm da nota original. */
export type ReturnIdentity = Pick<Dz23Identification, 'destinatario' | 'itens' | 'pagamentos'>;

/** Linha pedida na devolução. */
export interface ReturnLine {
  itemId: string;
  quantity: string;
}

/** Os valores que uma devolução viva levou de uma linha, como o cálculo dela gravou. */
export interface TakenAmounts {
  grossCents: number;
  /** Ausente: devolução de antes desta versão, que não gravava o desconto por item. */
  discountCents?: number;
  /** Parte da linha no frete, no seguro, nas outras despesas e no desconto do cabeçalho. */
  header: ReturnOriginal['header'];
  onTop: OnTopAmounts;
}

/**
 * Linha de devolução já emitida; `mirrored` e `mirroredTaxes` só quando ela copiou CBS e IBS ou os demais da original; `taken` só com o
 * cálculo dela à mão. Nunca vão para o pedido.
 */
export interface ReturnedLine extends ReturnLine {
  taken?: TakenAmounts;
  mirrored?: MirroredPart;
  mirroredTaxes?: MirroredTaxes;
}

/** Complemento pedido (só aumenta: `amountCents > 0`). */
export interface ComplementaryInput {
  kind: ComplementaryKind;
  itemId: string;
  amountCents: number;
  reason: string;
}

export interface ReturnRequestRow {
  id: string;
  tenantId: string;
  companyId: string;
  kind: ReturnRequestKind;
  source: ReturnSource;
  originalDocumentId: string | null;
  originalReceivedId: string | null;
  originalAccessKey: string;
  establishmentId: string;
  factDate: string;
  operationRuleId: string;
  ownerUserId: string;
  original: ReturnOriginal;
  lines: ReturnLine[];
  complement: ComplementaryInput | null;
  /** Quanto do valor da devolução a pessoa já tinha descontado ou devolvido por fora: o financeiro lança só o resto. */
  settledByHandCents: number;
  keyHash: string;
  requestHash: string;
  createdBy: string;
  createdAt: string;
}

/** Devolução guardada: o dinheiro já entrou e a nota ainda não pode sair (`fiscal_return_holds`). */
export interface ReturnHold {
  requestId: string;
  /** Nota original, itens e quantidades: o mesmo pedido não fica guardado duas vezes. */
  sameKey: string;
  sequence: number;
  amountCents: number;
  environment: FiscalEnvironment;
  taskId: string;
  createdBy: string;
  createdAt: string;
}

export interface ReturnHoldState extends ReturnHold {
  undone: { reason: string; by: string; at: string } | null;
  /** Falta a nota: não foi desfeita e nenhuma nota dela está em andamento, autorizada ou cancelada. */
  waiting: boolean;
}

/** Referência à original pedida na rota. */
export type ReturnOriginalRef = { source: 'emitida'; documentId: string } | { source: 'recebida'; receivedId: string };

/* ------------------------------------------------------------------------------------------------
 * Portas
 * ---------------------------------------------------------------------------------------------- */

interface ReturnTaskData { title: string; description: string; status: 'open' | 'done'; priority: 'alta'; source: 'fiscal'; ownerId: string; dueDate?: string }

/** Tarefa do pedido que a trava recusou: o que devolver ou complementar, para não se perder até a nota poder sair. */
export interface HeldReturnTask {
  id: string;
  data: ReturnTaskData & {
    type: 'devolucao_aguarda_liberacao'; kind: ReturnRequestKind; documentId: string | null; receivedId: string | null; accessKey: string;
    lines: ReturnLine[]; complement: ComplementaryInput | null; amountCents: number; requestId?: string;
  };
}

/** Tarefa da nota que saiu com valor diferente do que tinha entrado no financeiro quando a devolução foi guardada. */
export interface ReturnDifferenceTask {
  id: string;
  data: ReturnTaskData & { type: 'devolucao_valor_diferente'; documentId: string; requestId: string; heldCents: number; noteCents: number };
}

export type ListedReturnRequest = ReturnRequestRow & { latestDocumentId: string | null; hold: ReturnHoldState | null };

export interface ReturnRequestRepository<Tx = unknown> {
  /** Situação da original AGORA, presa até o fim da transação: ela não é cancelada enquanto a nota nova é reservada. `null` = não achada. */
  originalStatus(tx: Tx, scope: FiscalScope, original: { documentId: string | null; receivedId: string | null }): Promise<string | null>;
  findById(tx: Tx, scope: FiscalScope, id: string): Promise<ReturnRequestRow | null>;
  findByKey(tx: Tx, scope: FiscalScope, keyHash: string): Promise<ReturnRequestRow | null>;
  /** `false` = a chave já existe (quem chama relê). */
  insert(tx: Tx, row: ReturnRequestRow): Promise<boolean>;
  /** Trava a nota original até o fim da transação (devoluções concorrentes da mesma nota esperam). */
  lockOriginal(tx: Tx, scope: FiscalScope, original: { documentId: string | null; receivedId: string | null }): Promise<void>;
  /**
   * Linhas das DEVOLUÇÕES da mesma original que têm nota viva ou estão guardadas esperando a nota (o que já consome o saldo), menos o
   * pedido `exceptRequestId`.
   */
  liveReturnedLines(tx: Tx, scope: FiscalScope, original: { documentId: string | null; receivedId: string | null }, exceptRequestId: string | null): Promise<ReturnedLine[]>;
  /** Abre a tarefa; `false` = a mesma tarefa já existe. */
  openTask(tx: Tx, scope: FiscalScope, actorId: string, task: HeldReturnTask | ReturnDifferenceTask): Promise<boolean>;
  /** Conclui a tarefa, se ainda estiver aberta. */
  closeTask(tx: Tx, scope: FiscalScope, actorId: string, taskId: string): Promise<void>;
  /** Trava as vendas da nota original; `false` = alguma já foi cancelada. */
  lockSales(tx: Tx, scope: FiscalScope, original: { documentId: string; itemIds: string[] }): Promise<boolean>;
  /** `false` = o mesmo pedido já está guardado. */
  insertHold(tx: Tx, scope: FiscalScope, hold: ReturnHold): Promise<boolean>;
  /** `false` = já tinha sido desfeita. */
  insertHoldUndo(tx: Tx, scope: FiscalScope, requestId: string, undone: NonNullable<ReturnHoldState['undone']>): Promise<boolean>;
  findHold(tx: Tx, scope: FiscalScope, requestId: string): Promise<ReturnHoldState | null>;
  /** Existe nota CANCELADA desta devolução, fora a `exceptDocumentId`? */
  hasCancelledNote(tx: Tx, scope: FiscalScope, requestId: string, exceptDocumentId: string): Promise<boolean>;
  /** Pedidos (devolução e complementar) da original, com o id da nota mais recente de cada um e o que foi guardado. */
  listForOriginal(tx: Tx, scope: FiscalScope, original: { documentId: string | null; receivedId: string | null }): Promise<ListedReturnRequest[]>;
}

export interface FiscalReturnBackend<Tx = unknown> {
  readonly requests: ReturnRequestRepository<Tx>;
  transaction<T>(scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

/**
 * ADR-0006 §2.4 (tarefa H4 implementa em `finance/returns`): efeito financeiro da devolução AUTORIZADA — abatimento na parcela
 * aberta da venda original ou crédito do cliente (título a pagar, ruling R-F4-03). Idempotente por
 * `deterministicUuid('dz23:fin-return:v1', [tenant, empresa, fiscalDocumentId])`.
 */
export interface FinanceReturnPort<Tx = unknown> {
  /** `settledCents`: a parte do valor que a pessoa já acertou por fora; só o resto é lançado. */
  recordReturn(tx: Tx, scope: FiscalScope, input: { fiscalDocumentId: string; originalDocumentId: string; amountCents: number; factDate: string; taxes?: CollectedTaxes; settledCents?: number }):
    Promise<{ outcome: 'abatimento' | 'credito_cliente' | 'misto' | 'sem_efeito'; replayed: boolean }>;
  /** Descontos dados à mão nos títulos da venda da nota original (baixas não estornadas). */
  handDiscountCents(tx: Tx, scope: FiscalScope, originalDocumentId: string): Promise<number>;
}

/** Efeitos da devolução guardada: o dinheiro na hora e, se a pessoa desistir, estoque e dinheiro de volta ao que eram. */
export interface HeldReturnEffectsPort<Tx = unknown> extends FinanceReturnPort<Tx> {
  /** `reference`: a do lançamento feito ao guardar; `null` = nada entrou no financeiro. */
  undoHeld(tx: Tx, scope: FiscalScope, input: { requestId: string; reference: string | null; originalDocumentId: string; cancelledBy: string }): Promise<void>;
}

/** O que a linha do tempo da original mostra (devoluções e complementares, com a nota de cada pedido). */
export interface RelatedReturnView {
  requestId: string;
  kind: ReturnRequestKind;
  factDate: string;
  createdAt: string;
  createdBy: string;
  lines: ReturnLine[];
  complement: ComplementaryInput | null;
  /** Devolução que foi guardada antes de a nota poder sair. */
  held?: HeldReturnView;
  document: Pick<FiscalDocumentV2, 'id' | 'status' | 'number' | 'series' | 'accessKey' | 'totals' | 'authorizedAt'> | null;
}

/** O que a pessoa lê da devolução guardada; os textos já vêm prontos. */
export interface HeldReturnView {
  requestId: string;
  taskId: string;
  heldAt: string;
  amountCents: number;
  settledByHandCents: number;
  waiting: boolean;
  undone: { at: string; reason: string } | null;
  done: string[];
  missing: string[];
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_RETURN_ORIGINAL_NOT_FOUND: { status: 404, message: 'Nota original não encontrada nesta empresa. Confira a lista de notas.' },
  FISCAL_RETURN_NOT_AUTHORIZED: {
    status: 409, message: 'Só nota AUTORIZADA (e não cancelada) recebe devolução ou complementar. Confira a situação da nota.',
  },
  FISCAL_RETURN_NOT_AVAILABLE: {
    status: 409, message: 'Este modelo de nota não tem devolução nem complementar pelo DZ23. Nada foi enviado.',
  },
  FISCAL_RETURN_SOURCE_UNAVAILABLE: {
    status: 409,
    message: 'O DZ23 não tem os itens faturados desta nota (emissão avulsa). Abra a devolução a partir da venda ou fale com o contador.',
  },
  FISCAL_RETURN_ORIGINAL_CHANGED: {
    status: 409,
    message: 'A operação de origem mudou depois de faturada: os itens não batem com a nota autorizada. Confira a venda antes de devolver.',
  },
  FISCAL_RETURN_RECEIVED_XML_MISSING: {
    status: 409,
    message: 'O XML completo desta nota recebida ainda não está guardado. Faça a ciência da operação e capture de novo antes de devolver.',
  },
  FISCAL_RETURN_EXCEEDS_ORIGINAL: {
    status: 409,
    message: 'A quantidade devolvida passa do que foi faturado (somando as devoluções anteriores). Reduza a quantidade.',
  },
  FISCAL_RETURN_LINES_INVALID: {
    status: 400, message: 'Itens da devolução inválidos: informe cada item uma vez, com quantidade maior que zero e até 4 casas.',
  },
  FISCAL_RETURN_OPERATION_RULE_MISSING: {
    status: 422,
    message: 'Não há regra de operação vigente para esta nota (finalidade e sentido certos). Cadastre em Configurações fiscais › Regras de operação; o contador valida.',
  },
  FISCAL_RETURN_OPERATION_RULE_AMBIGUOUS: {
    status: 422, message: 'Há mais de uma regra de operação possível. Escolha a natureza de operação da nota.',
  },
  FISCAL_COMPLEMENTARY_ONLY_INCREASES: {
    status: 422,
    message: 'A nota complementar só AUMENTA valor. Para reduzir, emita devolução ou o ajuste que o ato manda (fale com o contador).',
  },
  FISCAL_COMPLEMENTARY_KIND_NOT_SUPPORTED: {
    status: 422,
    message: 'O cálculo do DZ23 ainda não monta complementar só de imposto ou só de frete (sem item com valor). Nada foi enviado; fale com o contador.',
  },
  FISCAL_RETURN_SALE_CANCELLED: {
    status: 409, message: 'A venda desta nota foi cancelada: o dinheiro e o estoque dela já foram desfeitos. Nada foi guardado.',
  },
  FISCAL_RETURN_HAND_SETTLEMENT_UNCONFIRMED: {
    status: 409,
    message: 'Há desconto lançado à mão na conta desta venda. Diga quanto dele já é desta devolução (0 se nada), para o valor não ser abatido duas vezes.',
  },
  FISCAL_RETURN_HAND_SETTLEMENT_INVALID: {
    status: 400, message: 'O valor já acertado por fora vai de zero ao valor da devolução, e só vale na devolução de venda.',
  },
  FISCAL_RETURN_HOLD_NOT_FOUND: { status: 404, message: 'Devolução guardada não encontrada nesta empresa.' },
  FISCAL_RETURN_HOLD_UNDONE: {
    status: 409, message: 'Esta devolução guardada foi desfeita. Se o cliente devolveu mesmo, peça a devolução de novo pela nota.',
  },
  FISCAL_RETURN_HOLD_HAS_NOTE: {
    status: 409, message: 'A nota desta devolução já saiu ou está em andamento. Para voltar atrás, cancele a nota dela (Notas fiscais › a devolução › Cancelar).',
  },
  FISCAL_RETURN_HOLD_ENVIRONMENT: {
    status: 409, message: 'O dinheiro desta devolução já entrou no financeiro, e a empresa está emitindo em homologação. Volte para a produção antes de emitir a nota dela.',
  },
  FISCAL_RETURN_EFFECTS_UNAVAILABLE: {
    status: 503, message: 'O financeiro não está ligado nesta instalação: a devolução não pode ser guardada. Nada foi gravado.',
  },
  FISCAL_RETURN_IDEMPOTENCY_CONFLICT: {
    status: 409, message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e confirme de novo (uma chave nova é gerada).',
  },
} as const;

export type FiscalReturnErrorCode = keyof typeof ERRORS;
export const FISCAL_RETURN_ERROR_CODES = Object.keys(ERRORS) as FiscalReturnErrorCode[];
export const fiscalReturnErrorStatus = (code: FiscalReturnErrorCode): number => ERRORS[code].status;

export class FiscalReturnError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalReturnErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalReturnError';
    this.statusCode = ERRORS[code].status;
  }
}
