import type { PublicBuyerCode } from '../../../../shared/src/public-buyer.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { PendingPosSale, PosSaleDay } from '../pos-sale-day.js';
import type { OfflineSaleHabits } from './offline-sale-unusual.js';
import type { KitComposition, PosSaleV2CancelPreview, PosSaleV2Input, PosSaleV2ItemInput, SaleV2Backend, SaleV2Scope } from '../sales-v2/index.js';

/**
 * F5-D6 (ADR-0008 §2.6–§2.10; plano da F5, tarefa D6): venda offline do PDV. O aparelho guarda a venda numa fila (IndexedDB) e
 * a envia, uma por vez, quando a internet volta. O servidor decide tudo (sem last-write-wins): mesma chave derivada da venda
 * online (`pos-v2:<deviceId>:<clientSaleId>`), conflitos por domínio e nenhuma venda recusada descartada (o corpo fica em
 * `pos_offline_sales.payload`). Dinheiro em centavos inteiros, quantidade em milésimos inteiros.
 */

/** Formas permitidas sem internet (ADR-0008 §2.7): só dinheiro e Pix. Cartão exige a maquininha (TEF online). */
export const OFFLINE_PAYMENT_METHODS: ReadonlySet<string> = new Set(['dinheiro', 'pix']);
/** Aparelho sem heartbeat há MAIS que isto conta como "talvez com venda pendente" (ADR-0008 §2.9). */
export const GUARD_STALE_MS = 5 * 60_000;
/** Tolerância do relógio do aparelho em volta da janela do turno (ADR-0008 §2.6). */
export const CLOCK_TOLERANCE_MS = 5 * 60_000;

/** Quanto tempo o aparelho vende sem internet: o mesmo limite da fila do navegador (`QUEUE_LIMITS`, offline-queue.ts). */
export const OFFLINE_QUEUE_MAX_AGE_MS = 24 * 60 * 60_000;
/** Quantas vendas cabem na fila do aparelho (`QUEUE_LIMITS`, offline-queue.ts). */
export const OFFLINE_QUEUE_MAX_SALES = 500;

/** A venda foi feita antes de a assinatura acabar, com a tolerância de quem estava sem internet? */
export function isOfflineSaleWithinTolerance(soldAt: unknown, accessLostAt: string): boolean {
  return typeof soldAt === 'string' && Date.parse(soldAt) <= Date.parse(accessLostAt) + OFFLINE_QUEUE_MAX_AGE_MS;
}

export type OfflineSaleState = 'aceita' | 'pendencia_estoque' | 'recusada';
export type OfflineResolution = 'baixada' | 'estornada';

/** SEG-13: aprovação da venda que ficou abaixo da alçada de desconto. diffCents: quanto ficou abaixo do catálogo. */
export type OfflineApprovalState = 'pendente' | 'aprovada' | 'contestada';
export interface OfflineSaleApproval { state: OfflineApprovalState; diffCents: number; decidedAt: string | null; decidedBy: string | null; reason: string | null }
export type OfflineApprovalDecision = { kind: 'aprovar' } | { kind: 'contestar'; reason: string };

export type OfflineConflict =
  | { kind: 'preco'; productId: string; catalogCents: number; chargedCents: number; divergenceCents: number }
  | { kind: 'estoque'; productIds: string[] }
  | { kind: 'catalogo_ausente'; productIds: string[] }
  | { kind: 'relogio_divergente'; declaredSoldAt: string; businessSoldAt: string }
  /** FIX-O14C: o cliente informado não existe mais nesta empresa; a venda entrou sem cliente (sem guardar o texto digitado). */
  | { kind: 'cliente_removido' }
  /** R27: cliente órgão público, ou empresa que o cadastro não diz o que é: a venda entrou (o dinheiro já foi recebido), mas a nota não sai. */
  | { kind: 'comprador_publico'; code: PublicBuyerCode; message: string; nextStep: string }
  /** SEG-13: a venda fugiu do costume; é aviso para quem responde pelas vendas da empresa, e não muda a venda. */
  | { kind: 'fora_do_normal'; reasons: OfflineUnusualReason[] };

export type OfflineUnusualReason = 'muitas_vendas' | 'soma_do_dia' | 'valor_alto' | 'data_no_futuro' | 'venda_antiga' | 'fora_do_turno' | 'aparelho_nao_liberado' | 'aparelho_parado' | 'sem_assinatura' | 'dia_da_virada';
/** Por quantos dias a venda fora do normal fica no sino e na lista própria (na venda e na trilha fica sempre). */
export const OFFLINE_UNUSUAL_DAYS = 7;

/** Linha da venda offline: o nome gravado no aparelho serve para o item que saiu do catálogo (ADR-0008 §2.8). */
export type OfflineSaleItemInput = PosSaleV2ItemInput & { name?: string | undefined };

export interface OfflineSaleInput extends Omit<PosSaleV2Input, 'items' | 'offline'> {
  items: OfflineSaleItemInput[];
  offline: { soldAt: string };
}

export interface OfflineSubmitResult {
  offlineSaleId: string;
  state: OfflineSaleState;
  saleId: string | null;
  replayed: boolean;
  lateSync: boolean;
  conflicts: OfflineConflict[];
  /** Nulo: a venda não precisa de aprovação. */
  approval: OfflineSaleApproval | null;
  reason?: { code: string; message: string };
}

export interface PosDeviceRow {
  id: string;
  /** UUID do aparelho gerado no navegador (`estado.deviceId`). */
  deviceId: string;
  terminalId: string;
  businessUnitId: string | null;
  active: boolean;
  lastHeartbeatAt: string | null;
  pendingCount: number;
  oldestSoldAt: string | null;
  createdAt: string;
  createdBy: string;
  deactivatedAt: string | null;
  deactivatedBy: string | null;
}

export interface OfflineSaleRow {
  id: string;
  deviceId: string;
  clientSaleId: string;
  terminalId: string | null;
  shiftId: string | null;
  saleId: string | null;
  fingerprint: string;
  soldAt: string;
  receivedAt: string;
  state: OfflineSaleState;
  reasonCode: string | null;
  reasonMessage: string | null;
  conflicts: OfflineConflict[];
  lateSync: boolean;
  payload: Record<string, unknown>;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolution: OfflineResolution | null;
  approval: OfflineSaleApproval | null;
  /** Nome do operador do turno da venda, gravado na abertura do caixa. */
  operatorName: string | null;
  createdBy: string;
  /** Dono do turno da venda (quem abriu), para "só os seus"; nulo quando o turno é desconhecido. */
  shiftOwnerId: string | null;
}

export interface NewOfflineSale {
  deviceId: string;
  clientSaleId: string;
  terminalId: string | null;
  shiftId: string | null;
  businessUnitId: string | null;
  saleId: string | null;
  fingerprint: string;
  soldAt: string;
  state: OfflineSaleState;
  reasonCode: string | null;
  reasonMessage: string | null;
  conflicts: OfflineConflict[];
  lateSync: boolean;
  payload: Record<string, unknown>;
  approval: OfflineSaleApproval | null;
  actorId: string;
  shiftOwnerId: string | null;
}

export interface OfflineSaleView extends Omit<OfflineSaleRow, 'shiftOwnerId'> {
  productIds: string[];
}

export interface OfflineSaleListQuery { ownerId: string | null; state?: OfflineSaleState; approval?: OfflineApprovalState; unusualSince?: string; limit: number; cursor?: { receivedAt: string; id: string } | null }

/** O que a sincronização lê e grava além da venda v2 (D3). Tudo na transação de quem chama; nenhuma conexão própria. */
export interface OfflineSyncRepository<Tx> {
  settings(tx: Tx, scope: SaleV2Scope): Promise<{ offlineSalesEnabled: boolean }>;
  device(tx: Tx, scope: SaleV2Scope, deviceId: string, lock: 'none' | 'update'): Promise<PosDeviceRow | null>;
  /** `null` = outra sessão registrou o mesmo aparelho no meio (FIX-F6-RISCO): quem chama relê travado e decide de novo. */
  insertDevice(tx: Tx, scope: SaleV2Scope, input: { deviceId: string; terminalId: string; actorId: string }): Promise<PosDeviceRow | null>;
  updateDevice(tx: Tx, scope: SaleV2Scope, deviceId: string, patch: Partial<Pick<PosDeviceRow, 'terminalId' | 'active' | 'deactivatedAt' | 'deactivatedBy'>> & { actorId: string }): Promise<PosDeviceRow | null>;
  heartbeat(tx: Tx, scope: SaleV2Scope, deviceId: string, input: { at: string; pendingCount: number; oldestSoldAt: string | null; actorId: string }): Promise<PosDeviceRow | null>;
  devicesOfTerminal(tx: Tx, scope: SaleV2Scope, terminalId: string): Promise<PosDeviceRow[]>;
  offlineSale(tx: Tx, scope: SaleV2Scope, deviceId: string, clientSaleId: string): Promise<OfflineSaleRow | null>;
  offlineSaleById(tx: Tx, scope: SaleV2Scope, id: string, lock: 'none' | 'update'): Promise<OfflineSaleRow | null>;
  /** `INSERT … ON CONFLICT (tenant_id, company_id, device_id, client_sale_id) DO NOTHING`: a outra aba que gravou primeiro vale. */
  insertOfflineSale(tx: Tx, scope: SaleV2Scope, input: NewOfflineSale): Promise<{ inserted: boolean; row: OfflineSaleRow }>;
  resolveOfflineSale(tx: Tx, scope: SaleV2Scope, id: string, input: { state: OfflineSaleState; resolution: OfflineResolution; actorId: string }): Promise<boolean>;
  /** SEG-13: grava a decisão só se ainda estiver pendente (false = outra pessoa decidiu antes). */
  decideApproval(tx: Tx, scope: SaleV2Scope, id: string, input: { state: Exclude<OfflineApprovalState, 'pendente'>; reason: string | null; actorId: string }): Promise<boolean>;
  /**
   * SEG-13: se o dia deste aparelho (o que chegou depois de `since`) já foi marcado como fora do costume, deixa a conferir toda venda dele no
   * dia que entrou sem aprovação, menos a que o dono fez no próprio turno. Devolve as que passaram a esperar.
   */
  holdUnusualDay(tx: Tx, scope: SaleV2Scope, deviceId: string, since: string, actorId: string): Promise<string[]>;
  listOfflineSales(tx: Tx, scope: SaleV2Scope, query: OfflineSaleListQuery): Promise<OfflineSaleRow[]>;
  /** Abertura e fechamento do turno (relógio do aparelho), sem trava. */
  shiftWindow(tx: Tx, scope: SaleV2Scope, shiftId: string): Promise<{ openedAt: string; closedAt: string | null } | null>;
  /** REQ-F4-095: o dia desta venda, que ainda vai ser gravada no turno (`pos-sale-day.ts`). */
  saleDay(tx: Tx, scope: SaleV2Scope, sale: PendingPosSale): Promise<PosSaleDay>;
  /** Quantas vendas deste aparelho chegaram depois de `since` (qualquer desfecho). */
  countReceivedSince(tx: Tx, scope: SaleV2Scope, deviceId: string, since: string): Promise<number>;
  /** SEG-13: o costume do aparelho (desde `since`) e da empresa, para o aviso de venda fora do normal. */
  habits(tx: Tx, scope: SaleV2Scope, deviceId: string, since: string): Promise<OfflineSaleHabits>;
  setSoldAt(tx: Tx, scope: SaleV2Scope, saleId: string, soldAt: string): Promise<void>;
  /** Evento só-inserção `venda_apos_fechamento` no turno original (o fechamento gravado não muda). */
  insertLateSyncEvent(tx: Tx, scope: SaleV2Scope, input: { registerId: string; saleId: string; payload: Record<string, unknown>; actorId: string }): Promise<void>;
  /** Tira a pendência dos itens e guarda, no kit, a composição que acabou de sair do estoque. */
  markItemsStocked(tx: Tx, scope: SaleV2Scope, saleId: string, components: ReadonlyMap<string, NonNullable<KitComposition>>): Promise<void>;
}

export interface OfflineSyncBackend<Tx = unknown> {
  readonly sales: SaleV2Backend<Tx>;
  readonly repository: OfflineSyncRepository<Tx>;
  transaction<T>(scope: SaleV2Scope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** SAVEPOINT na mesma conexão (Postgres: `tx.transaction(...)`): a falha volta só até ele. */
  savepoint<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export interface OfflineResolvePreview {
  offlineSale: OfflineSaleView;
  /** Prévia de "baixar agora" (pos.edit): estado, venda e quantidades — o custo é calculado pelo razão no momento. */
  stockNowPreviewHash: string | null;
  /** Prévia de "estornar" (pos.delete): a do cancelamento da venda v2 (D3). */
  cancelPreview: PosSaleV2CancelPreview | null;
}

export type OfflineResolveAction = { kind: 'baixar_agora' } | { kind: 'estornar'; reason: string };

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem em português com a próxima ação)
 * ---------------------------------------------------------------------------------------------- */

export type OfflineSyncErrorCode =
  | 'POS_OFFLINE_INVALID'
  | 'POS_OFFLINE_DISABLED'
  | 'POS_DEVICE_NOT_REGISTERED'
  | 'POS_DEVICE_DEACTIVATED'
  | 'POS_DEVICE_TERMINAL_MISMATCH'
  | 'POS_DEVICE_QUEUE_NOT_EMPTY'
  | 'POS_OFFLINE_REASON_REQUIRED'
  | 'POS_OFFLINE_SALE_NOT_FOUND'
  | 'POS_OFFLINE_SALE_NOT_PENDING'
  | 'POS_OFFLINE_APPROVAL_NOT_PENDING'
  | 'POS_OFFLINE_APPROVAL_OTHER_PERSON'
  | 'POS_OFFLINE_PREVIEW_STALE'
  | 'POS_OFFLINE_PRODUCT_STILL_MISSING'
  | 'POS_TERMINAL_NOT_FOUND'
  | 'POS_TERMINAL_INACTIVE'
  | 'POS_OFFLINE_CONCURRENT_UPDATE';

const ERRORS: Record<OfflineSyncErrorCode, { status: number; message: string }> = {
  POS_OFFLINE_INVALID: { status: 422, message: 'Dados da venda offline fora do formato. Confira o aparelho, a data da venda e os valores.' },
  POS_OFFLINE_DISABLED: { status: 409, message: 'A venda offline está desligada nesta empresa. Um gerente liga em Configurações → Caixa.' },
  POS_DEVICE_NOT_REGISTERED: { status: 404, message: 'Este aparelho não está registrado no caixa desta empresa. Registre o aparelho no terminal e tente de novo.' },
  POS_DEVICE_DEACTIVATED: { status: 409, message: 'Este aparelho foi desativado por um gerente. Use outro aparelho ou peça a reativação.' },
  POS_DEVICE_TERMINAL_MISMATCH: { status: 409, message: 'O aparelho está ligado a outro terminal. Atualize a tela do caixa ou registre o aparelho no terminal certo.' },
  POS_DEVICE_QUEUE_NOT_EMPTY: { status: 409, message: 'O aparelho ainda tem vendas na fila. Envie as vendas pendentes antes de trocar de terminal.' },
  POS_OFFLINE_REASON_REQUIRED: { status: 422, message: 'Informe o motivo, de 10 a 500 caracteres.' },
  POS_OFFLINE_SALE_NOT_FOUND: { status: 404, message: 'Venda offline não encontrada nesta empresa. Atualize a lista de pendências do caixa.' },
  POS_OFFLINE_SALE_NOT_PENDING: { status: 409, message: 'Esta venda offline não tem pendência de estoque (ou já foi resolvida). Atualize a lista de pendências.' },
  POS_OFFLINE_APPROVAL_NOT_PENDING: { status: 409, message: 'Esta venda não está esperando aprovação (ou já foi decidida). Atualize a lista de pendências do caixa.' },
  POS_OFFLINE_APPROVAL_OTHER_PERSON: { status: 403, message: 'Quem vendeu não aprova a própria venda. Peça a outra pessoa com permissão de aprovar vendas.' },
  POS_OFFLINE_PREVIEW_STALE: { status: 409, message: 'A pendência mudou depois da prévia. Abra a prévia de novo e confirme.' },
  POS_OFFLINE_PRODUCT_STILL_MISSING: { status: 409, message: 'Um item da venda continua fora do catálogo. Reative o produto no catálogo ou estorne a venda.' },
  POS_TERMINAL_NOT_FOUND: { status: 404, message: 'Terminal de caixa não encontrado nesta empresa. Confira a lista em Caixa → Terminais.' },
  POS_TERMINAL_INACTIVE: { status: 409, message: 'Este terminal está desativado. Escolha outro caixa ou peça a um gerente para reativá-lo.' },
  POS_OFFLINE_CONCURRENT_UPDATE: { status: 409, message: 'A pendência mudou ao mesmo tempo por outra operação. Atualize a tela e tente de novo.' },
};

export class OfflineSyncError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: OfflineSyncErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'OfflineSyncError';
    this.statusCode = ERRORS[code].status;
  }
}

export const OFFLINE_SYNC_ERROR_CODES = Object.keys(ERRORS) as OfflineSyncErrorCode[];

export function offlineSyncErrorStatus(code: OfflineSyncErrorCode): number {
  return ERRORS[code].status;
}

/** Motivos de recusa guardados no servidor (estado `recusada`, ADR-0008 §2.8 e §5): o corpo fica em `payload`. */
export const OFFLINE_REFUSAL_MESSAGES: Record<string, string> = {
  POS_OFFLINE_DISABLED: 'A venda offline está desligada nesta empresa. A venda ficou guardada no servidor: um gerente pode lançá-la online ou descartá-la com motivo.',
  POS_DEVICE_NOT_REGISTERED: 'Este aparelho não está registrado (ou foi desativado). A venda ficou guardada no servidor para o gerente decidir.',
  POS_OFFLINE_CARD_NOT_ALLOWED: 'Cartão exige internet (maquininha). A venda ficou guardada no servidor: lance-a online ou descarte com motivo.',
  POS_OFFLINE_PAYMENT_METHOD_NOT_ALLOWED: 'Sem internet só vale dinheiro e Pix. A venda ficou guardada no servidor: lance-a online ou descarte com motivo.',
  POS_OFFLINE_DISCOUNT_NOT_ALLOWED: 'Desconto manual só com internet. A venda ficou guardada no servidor: lance-a online ou descarte com motivo.',
  POS_OFFLINE_SHIFT_UNKNOWN: 'O turno da venda não é deste terminal (ou não existe). A venda ficou guardada no servidor para o gerente decidir.',
  POS_IDEMPOTENCY_CONFLICT: 'Esta venda já chegou com outro conteúdo; vale a primeira. Acione o suporte se o caixa não reconhecer a diferença.',
};
