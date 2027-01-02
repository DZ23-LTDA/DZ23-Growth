import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PosPaymentMethod } from '../pos.types.js';

/**
 * F5-D2 (ADR-0008 §2.1–§2.4): turno do PDV = uma linha de `pos_cash_registers` (um operador — quem abriu, `created_by` —,
 * um terminal, um período). Estados `aberto → fechando → fechado | divergente`; "reaberto" não é estado, é o evento
 * `reabertura`. Fechamentos numerados (`closing_seq` 1, 2, 3…) e só de inserção (`pos_shift_closing_lines`); histórico em
 * `pos_shift_events` (só inserção). Tudo em centavos inteiros.
 */
export type ShiftScope = { tenantId: string; companyId: string; businessUnitIds?: string[] };

export type ShiftStatus = 'aberto' | 'fechando' | 'fechado' | 'divergente';

/** Formas conferidas no fechamento, na ordem fixa de exibição (iguais ao CHECK pos_shift_closing_lines_method_check). */
export const SHIFT_CLOSING_METHODS = ['dinheiro', 'pix', 'debito', 'credito', 'vale', 'voucher', 'fiado', 'crediario', 'link'] as const satisfies readonly PosPaymentMethod[];
export type ShiftClosingMethod = (typeof SHIFT_CLOSING_METHODS)[number];

export type ShiftCashMovementType = 'sangria' | 'suprimento';

/** Linha do turno como o repositório lê (datas em ISO, dinheiro em centavos). */
export interface ShiftRow {
  id: string;
  tenantId: string;
  companyId: string;
  businessUnitId: string | null;
  terminalId: string | null;
  operator: string;
  status: ShiftStatus;
  initialAmountCents: number;
  expectedAmountCents: number | null;
  informedAmountCents: number | null;
  differenceCents: number | null;
  version: number;
  notes: string | null;
  openedAt: string;
  closedAt: string | null;
  createdBy: string | null;
}

/** Turno como a API devolve. `ownerId` = quem abriu (dono do turno para "só os seus"). */
export interface Shift {
  id: string;
  terminalId: string | null;
  businessUnitId: string | null;
  operator: string;
  ownerId: string | null;
  status: ShiftStatus;
  initialAmountCents: number;
  /** Espelho do fechamento vigente (dinheiro): nulos enquanto aberto ou depois de reaberto. */
  expectedAmountCents: number | null;
  informedAmountCents: number | null;
  differenceCents: number | null;
  version: number;
  openedAt: string;
  closedAt: string | null;
  /** Último fechamento gravado (0 = nunca fechado). */
  closingSeq: number;
  /** Correção O8 (P-D7-a): só nas leituras `GET /api/pos/v2/shifts/:id` e `/current` (a tela não soma nada). */
  summary?: ShiftSalesSummary;
}

/**
 * Correção O8 (P-D7-a): resumo das vendas do turno, calculado no servidor (centavos inteiros).
 * - `salesCount`: vendas NÃO canceladas do turno; `canceledCount`: as canceladas;
 * - `totalSoldCents`: Σ `total_cents` das não canceladas (troco não entra, o total da venda já é o valor vendido);
 * - `averageTicketCents`: `totalSoldCents / salesCount` com meio para o par (NBR 5891); 0 sem venda.
 */
export interface ShiftSalesSummary {
  salesCount: number;
  canceledCount: number;
  totalSoldCents: number;
  averageTicketCents: number;
}

export interface ShiftTerminalRow {
  id: string;
  businessUnitId: string | null;
  active: boolean;
  isLegacyDefault: boolean;
}

/**
 * Fatos do turno para o esperado por forma (agregados no banco, em centavos):
 * - `paymentsByMethod`: Σ pagamentos por forma das vendas do turno (todas, inclusive canceladas);
 * - `changeCents`: Σ troco das vendas do turno;
 * - `suprimentoCents`/`sangriaCents`: movimentos manuais do turno;
 * - `cashRefundCents`: devoluções em dinheiro de cancelamentos feitos NESTE turno (movimento `cancelamento` do turno);
 * - `refundsByMethod`: por forma, EXCETO dinheiro (FIX-F5-O4, B8: o dinheiro devolvido é só o `cashRefundCents` acima, nunca
 *   entra aqui), os estornos dos cancelamentos feitos neste turno (o banco soma os pagamentos das vendas
 *   DESTE turno que estão canceladas — é o mesmo conjunto porque os fatos só são calculados para o turno aberto/em fechamento,
 *   que é o atual do terminal, e um turno fechado só reabre se for o último do terminal; venda de turno anterior cancelada
 *   agora não entra aqui: só o dinheiro devolvido, pelo movimento `cancelamento`. Conferido na junção O4);
 * - `salesCount`, `lastSale`, `movementsCount`: entram no `previewHash` (venda ou movimento novo invalida a prévia).
 */
export interface ClosingFacts {
  initialCents: number;
  paymentsByMethod: Partial<Record<ShiftClosingMethod, number>>;
  changeCents: number;
  suprimentoCents: number;
  sangriaCents: number;
  cashRefundCents: number;
  refundsByMethod: Partial<Record<ShiftClosingMethod, number>>;
  salesCount: number;
  lastSale: { createdAt: string; id: string } | null;
  movementsCount: number;
}

export interface ExpectedLine { method: ShiftClosingMethod; expectedCents: number }

export interface InformedLine { method: ShiftClosingMethod; informedCents: number; justification?: string | undefined }

export interface ClosingLine {
  method: ShiftClosingMethod;
  expectedCents: number;
  informedCents: number;
  differenceCents: number;
  justification: string | null;
}

export interface ClosingLineRow extends ClosingLine { closingSeq: number; createdAt: string; createdBy: string }

export type ShiftEventType =
  | 'aberto' | 'suprimento' | 'sangria' | 'fechamento_iniciado' | 'fechamento_cancelado' | 'fechamento' | 'fechamento_forcado'
  | 'reabertura' | 'divergencia_aceita' | 'venda_apos_fechamento' | 'estorno_venda';

export interface ShiftEventRow {
  id: string;
  registerId: string;
  eventType: ShiftEventType;
  closingSeq: number | null;
  amountCents: number | null;
  cashMovementId: string | null;
  reason: string | null;
  approvedBy: string | null;
  payload: Record<string, unknown>;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  createdAt: string;
  createdBy: string;
}

export interface NewShiftEvent {
  registerId: string;
  eventType: ShiftEventType;
  closingSeq?: number | null;
  amountCents?: number | null;
  cashMovementId?: string | null;
  reason?: string | null;
  approvedBy?: string | null;
  payload?: Record<string, unknown>;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
  createdBy: string;
}

export interface CashMovement {
  id: string;
  shiftId: string;
  type: ShiftCashMovementType;
  amountCents: number;
  reason: string;
  createdAt: string;
}

/** O que a guarda de pendência offline (ADR-0008 §2.9) acusou; a D6 liga a implementação real. */
export interface ShiftGuardReport {
  allowed: boolean;
  devices: Array<{ deviceId: string; pendingCount: number; lastHeartbeatAt: string | null; oldestSoldAt: string | null }>;
  /**
   * FIX-O10B (1B-B-02): cobranças de cartão do turno que seguram o fechamento — aprovada sem venda ligada (o cliente pagou e a
   * venda não foi gravada), pendente ou incerta. Ausente = nada a acusar. Forçar (`pos.approve`, com motivo) grava a lista.
   */
  cards?: OpenCardCharges;
}

/** JUNCAO-O11 (triagem O10, T8 a): `ids` = as cobranças em aberto (ordem de id) — entram na prévia de forçar o fechamento. */
export interface OpenCardCharges { approvedWithoutSale: number; pendente: number; incerta: number; ids: string[] }

/* ------------------------------------------------------------------------------------------------
 * Contexto de quem age
 * ---------------------------------------------------------------------------------------------- */

export type ShiftAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

/**
 * - `ownerOnly`: a ação vale só no turno que a pessoa abriu ("só os seus"); a conferência é feita DENTRO da transação,
 *   depois do `FOR UPDATE` no turno (sem janela entre conferir e gravar).
 * - `foreignShift`: como responder ao turno alheio — `not_found` (API nova: 404 POS_SHIFT_NOT_FOUND, igual ao inexistente,
 *   ADR-0008 §5) ou `forbidden` (rotas antigas: 403 ACCESS_OWN_ONLY, contrato já publicado pelo FIX-F5-O0).
 */
export interface PosActorContext {
  scope: ShiftScope;
  actorId: string;
  ownerOnly: boolean;
  foreignShift: 'not_found' | 'forbidden';
  audit?: ShiftAuditWriter;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type ShiftErrorCode =
  | 'POS_SHIFT_NOT_FOUND'
  | 'POS_TERMINAL_NOT_FOUND'
  | 'POS_TERMINAL_INACTIVE'
  | 'POS_SHIFT_ALREADY_OPEN'
  | 'POS_SHIFT_FISCAL_NOT_READY'
  | 'POS_SHIFT_CLOSING'
  | 'POS_SHIFT_CLOSED'
  | 'POS_SHIFT_REQUIRED'
  | 'POS_SHIFT_NOT_CLOSING'
  | 'POS_SHIFT_NOT_CLOSED'
  | 'POS_SHIFT_NOT_DIVERGENT'
  | 'POS_SHIFT_DIVERGENCE_ALREADY_ACCEPTED'
  | 'POS_SHIFT_PREVIEW_STALE'
  | 'POS_SHIFT_REOPEN_NOT_LATEST'
  | 'POS_SHIFT_HAS_PENDING_SYNC'
  | 'POS_SHIFT_HAS_OPEN_CARD_CHARGES'
  | 'POS_SHIFT_IDEMPOTENCY_CONFLICT'
  | 'POS_SHIFT_CONCURRENT_UPDATE'
  | 'POS_CASH_INSUFFICIENT'
  | 'POS_CLOSING_JUSTIFICATION_REQUIRED'
  | 'POS_CLOSING_LINES_INCOMPLETE'
  | 'POS_SHIFT_REASON_REQUIRED'
  | 'POS_SHIFT_INVALID'
  | 'POS_SHIFT_WRITE_FAILED';

const ERRORS: Record<ShiftErrorCode, { status: number; message: string }> = {
  POS_SHIFT_NOT_FOUND: { status: 404, message: 'Turno de caixa não encontrado nesta empresa. Confira o caixa escolhido e atualize a tela.' },
  POS_TERMINAL_NOT_FOUND: { status: 404, message: 'Terminal de caixa não encontrado nesta empresa. Confira a lista em Caixa → Terminais.' },
  POS_TERMINAL_INACTIVE: { status: 409, message: 'Este terminal está desativado. Escolha outro caixa ou peça a um gerente para reativá-lo.' },
  POS_SHIFT_ALREADY_OPEN: { status: 409, message: 'Este terminal já tem um turno aberto ou em fechamento. Feche o turno atual ou use outro caixa.' },
  POS_SHIFT_FISCAL_NOT_READY: { status: 409, message: 'As notas do caixa não estão saindo pelo DZ23. Dá para vender assim mesmo: confirme que está ciente para abrir o turno.' },
  POS_SHIFT_CLOSING: { status: 409, message: 'O caixa está em fechamento. Cancele o fechamento para continuar.' },
  POS_SHIFT_CLOSED: { status: 409, message: 'O turno já foi fechado. Abra um turno para continuar.' },
  POS_SHIFT_REQUIRED: { status: 409, message: 'Abra um turno no caixa para devolver o dinheiro e depois cancele a venda.' },
  POS_SHIFT_NOT_CLOSING: { status: 409, message: 'O fechamento deste turno ainda não foi iniciado. Inicie o fechamento e tente de novo.' },
  POS_SHIFT_NOT_CLOSED: { status: 409, message: 'Este turno ainda está aberto. Só um turno fechado pode ser reaberto ou ter a divergência aceita.' },
  POS_SHIFT_NOT_DIVERGENT: { status: 409, message: 'Este turno não está com divergência. Não há divergência para aceitar.' },
  POS_SHIFT_DIVERGENCE_ALREADY_ACCEPTED: { status: 409, message: 'A divergência deste fechamento já foi aceita. Confira o histórico do turno.' },
  POS_SHIFT_PREVIEW_STALE: { status: 409, message: 'O caixa mudou depois da prévia (venda, movimento ou outra ação). Confira a prévia de novo.' },
  POS_SHIFT_REOPEN_NOT_LATEST: { status: 409, message: 'Só o último turno do terminal pode ser reaberto: já houve turno depois deste. Confira o turno mais recente.' },
  POS_SHIFT_HAS_OPEN_CARD_CHARGES: {
    status: 409,
    message: 'Há cobrança de cartão deste turno aprovada sem venda, ainda pendente ou incerta: o cliente pode ter pago sem a venda gravada. Conclua a venda, desfaça a cobrança ou confira com a maquininha em Caixa → Cartões; para fechar mesmo assim, peça a um gerente para forçar o fechamento.',
  },
  POS_SHIFT_HAS_PENDING_SYNC: {
    status: 409,
    message: 'Há aparelhos deste caixa com vendas sem enviar ou que pararam de dar sinal. Sincronize os aparelhos ou peça a um gerente para forçar o fechamento.',
  },
  POS_SHIFT_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Esta chave de envio já foi usada com outros dados. Atualize a tela e envie de novo (uma chave nova é gerada).' },
  POS_SHIFT_CONCURRENT_UPDATE: { status: 409, message: 'Outra pessoa mexeu neste caixa ao mesmo tempo. Atualize a tela e tente de novo.' },
  POS_CASH_INSUFFICIENT: { status: 409, message: 'O valor é maior que o dinheiro esperado no caixa. Confira o valor e tente de novo.' },
  POS_CLOSING_JUSTIFICATION_REQUIRED: { status: 422, message: 'Há diferença na contagem. Escreva uma justificativa (de 10 a 500 caracteres) em cada forma com diferença.' },
  POS_CLOSING_LINES_INCOMPLETE: { status: 422, message: 'Informe a contagem de todas as formas com movimento no turno e tente de novo.' },
  POS_SHIFT_REASON_REQUIRED: { status: 422, message: 'Informe o motivo, de 10 a 500 caracteres.' },
  POS_SHIFT_INVALID: { status: 422, message: 'Dados do caixa fora do formato. Confira os campos e tente de novo.' },
  // FIX-F5-O2: a gravação não voltou na releitura (RLS ou escopo errado). A transação é desfeita: nada fica gravado.
  POS_SHIFT_WRITE_FAILED: {
    status: 500,
    message: 'Não foi possível confirmar a gravação no caixa (o registro não voltou na releitura). Nada foi gravado: atualize a tela e tente de novo.',
  },
};

export class ShiftError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ShiftErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'ShiftError';
    this.statusCode = ERRORS[code].status;
  }
}

export const SHIFT_ERROR_CODES = Object.keys(ERRORS) as ShiftErrorCode[];

export function shiftErrorStatus(code: ShiftErrorCode): number {
  return ERRORS[code].status;
}
