import { randomUUID } from 'node:crypto';

import { businessToday } from '../../../../shared/src/finance.js';
import { AutoAccountingEventSink } from '../../accounting-events/index.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { partyReach } from '../../parties/party-reach.js';
import { assertNotUnderLegalHold } from '../../privacy/subject-requests/legal-hold-guard.js';
import { DrizzleFinanceSetupRepository } from '../setup/setup.repository.js';
import { LedgerCategoryHistory, NO_RECONCILIATION_RULES, PostgresCategoryHistory, suggestCategory } from './category-suggestion.js';
import { FinanceServiceError } from './finance.errors.js';
import { DrizzleFinanceLedgerRepository } from './ledger.repository.js';
import { FinanceLedgerService, PostgresFinancePartyReader } from './ledger.service.js';
import { InMemoryFinanceLedgerRepository } from './in-memory-ledger.repository.js';
import { FinanceLedgerError, MAX_ATTACHMENT_BYTES, MAX_TITLES_PAGE_SIZE } from './ledger.types.js';
import { isLockedOrigin, lockedOriginMessage } from './origin-locks.js';
import {
  decideTitleAction,
  documentVisible,
  isRestrictedVisibility,
  mergeTitleLists,
  redactDocument,
  sameVisibility,
  titleResourceOf,
  titleVisibilities,
  titleVisibilityFor,
} from './title-visibility.js';

import type { FinanceDirection, FinanceOrigin, FinancePaymentMethod } from '../../../../shared/src/finance.js';
import type { AccountingEventSink } from '../../accounting-events/index.js';
import type { AccessAction, EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { ChargeContext } from '../../payments/charges/charges.service.js';
import type { LegalHoldTarget } from '../../privacy/subject-requests/legal-hold-guard.js';
import type { StorageService } from '../../storage/index.js';
import type { FinanceScope, FinanceSetupRepository } from '../setup/setup.repository.js';
import type { CategoryHistory, CategorySuggestion, ReconciliationRuleSuggester } from './category-suggestion.js';
import type { FinanceLedgerRepository } from './ledger.repository.js';
import type { CreateDocumentInput, DocumentPatchInput, DocumentView, FinanceActor, FinancePartyReader, InstallmentPlan, SettlementView, TransferView } from './ledger.service.js';
import type { AttachmentMime, AttachmentRow, DocumentAggregate, InstallmentRow, TitleFilter, TitleList, TitleRow, TitleVisibility, TransferListFilter, TransferListRow } from './ledger.types.js';

/**
 * F3-B5: orquestra a API de títulos sobre o serviço de lançamentos (B3), POR REQUISIÇÃO:
 *
 * - o `FinanceLedgerService` é montado a cada chamada com o gravador da trilha PRESO à requisição (quem
 *   fez, IP, id da requisição) e grava na MESMA transação da mudança (falhou a trilha → nada fica);
 * - visibilidade (title-visibility.ts): título fora do que o perfil vê é 404, como inexistente; a ação
 *   no recurso da direção (receber → finance_receivables, pagar → finance_payables) é 403;
 * - anexo: tipo pelos primeiros bytes (PDF/PNG/JPEG → senão 415), até 10 MB (413); apagar só ANTES de
 *   qualquer baixa do título (409 FINANCE_ATTACHMENT_LOCKED — o arquivo vira comprovante);
 * - reprogramar, cancelar ou renegociar parcela a receber cancela a cobrança viva dela
 *   (`ChargesService.cancelForInstallment`) DEPOIS do commit (o provedor fica fora da transação); se o
 *   provedor falhar, a parcela continua cancelada/reprogramada e a resposta avisa em `charges`.
 */

/* ------------------------------------------------------------------------------------------------
 * Tipos públicos
 * ---------------------------------------------------------------------------------------------- */

export interface FinanceTitlesBackend<Tx = unknown> {
  readonly ledger: FinanceLedgerRepository<Tx>;
  readonly setup: FinanceSetupRepository<Tx>;
  readonly parties: FinancePartyReader<Tx>;
  readonly history: CategoryHistory<Tx>;
  /** Regras de conciliação (D4) para a sugestão de categoria. Padrão: nenhuma. */
  readonly rules?: ReconciliationRuleSuggester<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Ponto de salvamento dentro da transação (o serviço do razão recupera conflito de idempotência nele). */
  savepoint<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** R-SEG-19: recusa (409) apagar o que um processo aberto alcança. Em memória não há processo a conferir. */
  assertNoLegalHold?(tx: Tx, scope: FinanceScope, target: LegalHoldTarget): Promise<void>;
  /** F3-AE: log de eventos contábeis (padrão: Postgres na transação do banco, memória no app de teste). */
  events?: AccountingEventSink<Tx>;
}

/** Arquivos dos anexos (objeto no armazenamento; a linha fica em `fin_document_attachments`). */
export interface FinanceAttachmentStore {
  put(input: { key: string; body: Buffer; contentType: string }): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

/** O que a API de títulos usa das cobranças (E1). */
export interface InstallmentChargeCanceller {
  cancelForInstallment(context: ChargeContext, scope: FinanceScope, input: { installmentId: string; reason: string }): Promise<unknown>;
}

/** Contexto da requisição: empresa, ator, perfil e o gravador da trilha preso a ela. */
export interface TitlesContext {
  scope: FinanceScope;
  actorId: string;
  access: EffectiveAccess;
  /** Grava o evento na trilha da requisição, na transação de banco recebida (ou direto, em memória). */
  audit: (event: AuditEvent | Omit<AuditEvent, 'scope'>, transaction: DatabaseTransaction | undefined) => Promise<void>;
  /** Falha de limpeza (arquivo órfão no armazenamento): só para o log. */
  warn?: (message: string, details: Record<string, unknown>) => void;
}

/**
 * Resultado de cada cobrança da parcela alterada. `cancelada`: a cobrança viva foi cancelada (ou já estava
 * cancelada/expirada); `encerrada` (F3-FIX7b): era uma tentativa sem resposta do provedor, resolvida como 'falhou'
 * (não havia cobrança viva a cancelar); `falhou`: a cobrança continua viva no provedor — cancele em Cobranças.
 */
export type ChargeCancellation = { installmentId: string; status: 'cancelada' | 'encerrada' | 'falhou'; chargeId?: string; code?: string; message?: string };

/** F3-FIX7b (10): o rótulo pela situação da cobrança que o cancelamento devolveu. */
export function cancellationOf(installmentId: string, chargeId: string, status: string | undefined): ChargeCancellation {
  if (status === 'cancelada' || status === 'expirada') return { installmentId, status: 'cancelada', chargeId };
  if (status === 'falhou') {
    return { installmentId, status: 'encerrada', chargeId,
      message: 'A tentativa de cobrança anterior não estava viva no provedor (ficou encerrada): não havia cobrança para cancelar.' };
  }
  return { installmentId, status: 'falhou', chargeId, code: 'CHARGE_NOT_CANCELLED',
    message: 'A parcela foi alterada, mas a cobrança continua ativa no provedor. Cancele a cobrança em Cobranças.' };
}

export type TitleListItem = {
  installmentId: string;
  documentId: string;
  direction: FinanceDirection;
  number: number;
  installments: number;
  partyId: string | null;
  partyName: string | null;
  description: string;
  documentNumber: string | null;
  competenceDate: string;
  dueDate: string;
  amountCents: number;
  paidCents: number;
  openCents: number;
  status: TitleRow['status'];
  overdue: boolean;
  origin: FinanceOrigin;
  /** F3-FIX10: referência da origem (id da venda, contrato…) — o selo "Veio da Venda nº 123" da lista vira link. */
  originRef: string | null;
  originLabel: string;
  documentStatus: TitleRow['documentStatus'];
  categoryIds: string[];
  categoryNames: string[];
  costCenterIds: string[];
  costCenterNames: string[];
  ownerId: string;
  expectedBankAccountId: string | null;
  paymentMethod: FinancePaymentMethod | null;
  dunningPaused: boolean;
  /** F3-FIX12: data da última baixa ativa (não estornada) da parcela quitada; `null` se não está paga (parcial incluída). */
  paidOn: string | null;
  /** F3-FIX12: criação do título (documento), ISO 8601 em UTC. */
  createdAt: string;
};

export type TitleListResult = {
  items: TitleListItem[];
  total: number;
  page: number;
  pageSize: number;
  totals: { amountCents: number; paidCents: number; openCents: number; overdueCents: number };
  /** O perfil vê só parte (dono, centro ou conta): os totais somam só o visível. */
  partial: boolean;
};

export type AttachmentView = { id: string; documentId: string; fileName: string; mime: AttachmentMime; sizeBytes: number; createdAt: string; createdBy: string };

export type DocumentDetail = {
  document: DocumentAggregate['document'];
  originLabel: string;
  locked: boolean;
  lockedMessage: string | null;
  allocations: Array<DocumentAggregate['allocations'][number] & { categoryName: string | null; costCenterName: string | null }>;
  installments: InstallmentRow[];
  settlements: DocumentAggregate['settlements'];
  attachments: AttachmentView[];
  /** Histórico da trilha: `GET /api/audit/records/fin_documents/:id` (mesma regra de acesso do detalhe). */
  historyPath: string;
};

export type CreateTitleInput = Omit<CreateDocumentInput, 'origin' | 'ownerId'> & { ownerId?: string };

export type DocumentDraft = {
  direction: FinanceDirection;
  partyId: string | null;
  description: string;
  documentNumber: string | null;
  competenceDate: string;
  allocations: Array<{ categoryId: string; costCenterId?: string; amountCents: number }>;
  installments: Array<{ dueDate: string; amountCents: number; discountCents?: number; discountUntil?: string }>;
  fineBp: number;
  interestMonthlyBp: number;
  expectedBankAccountId: string | null;
  paymentMethod: FinancePaymentMethod | null;
  notes: string | null;
};

/* ------------------------------------------------------------------------------------------------
 * Erros próprios da API de títulos
 * ---------------------------------------------------------------------------------------------- */

export type FinanceTitlesErrorCode =
  | 'FINANCE_ATTACHMENT_MULTIPART_REQUIRED'
  | 'FINANCE_ATTACHMENT_EMPTY'
  | 'FINANCE_ATTACHMENT_TOO_LARGE'
  | 'FINANCE_ATTACHMENT_TYPE_NOT_ALLOWED'
  | 'FINANCE_ATTACHMENT_NOT_FOUND'
  | 'FINANCE_ATTACHMENT_LOCKED'
  | 'FINANCE_ATTACHMENT_STORAGE_UNAVAILABLE'
  | 'FINANCE_TITLES_PAGE_TOO_DEEP'
  | 'FINANCE_BANK_ACCOUNT_NOT_FOUND';

export const FINANCE_TITLES_ERRORS: Record<FinanceTitlesErrorCode, { status: number; message: string }> = {
  FINANCE_BANK_ACCOUNT_NOT_FOUND: { status: 404, message: 'Conta bancária não encontrada nesta empresa (ou fora das contas do seu perfil).' },
  FINANCE_ATTACHMENT_MULTIPART_REQUIRED: { status: 400, message: 'Envie o arquivo como multipart/form-data, no campo file (um arquivo só).' },
  FINANCE_ATTACHMENT_EMPTY: { status: 422, message: 'O arquivo está vazio. Escolha o arquivo de novo.' },
  FINANCE_ATTACHMENT_TOO_LARGE: { status: 413, message: 'O anexo passa de 10 MB. Reduza o arquivo (ou digitalize em resolução menor) e envie de novo.' },
  FINANCE_ATTACHMENT_TYPE_NOT_ALLOWED: { status: 415, message: 'Só PDF, PNG ou JPEG. O conteúdo do arquivo não é de nenhum desses (a extensão do nome não conta).' },
  FINANCE_ATTACHMENT_NOT_FOUND: { status: 404, message: 'Anexo não encontrado neste título. Atualize a tela.' },
  FINANCE_ATTACHMENT_LOCKED: {
    status: 409,
    message: 'Este título já teve baixa: o anexo fica guardado como comprovante e não pode ser apagado. Se precisar corrigir, anexe a versão certa como um novo arquivo.',
  },
  FINANCE_ATTACHMENT_STORAGE_UNAVAILABLE: { status: 503, message: 'O armazenamento de arquivos não respondeu, então nada foi gravado. Tente de novo em instantes.' },
  FINANCE_TITLES_PAGE_TOO_DEEP: {
    status: 422,
    message: 'Página muito adiante para a lista das duas direções juntas. Filtre por "a receber" ou "a pagar" (direction) para seguir paginando.',
  },
};

export class FinanceTitlesError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FinanceTitlesErrorCode, message?: string) {
    super(message ?? FINANCE_TITLES_ERRORS[code].message);
    this.name = 'FinanceTitlesError';
    this.statusCode = FINANCE_TITLES_ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Rótulos, tipo de arquivo e chaves
 * ---------------------------------------------------------------------------------------------- */

export const ORIGIN_LABELS: Readonly<Record<FinanceOrigin, string>> = Object.freeze({
  manual: 'Lançamento manual', venda: 'Venda', contrato: 'Contrato', pdv: 'PDV', comissao: 'Comissão', conciliacao: 'Conciliação bancária',
  dda: 'DDA', importacao: 'Importação', migracao: 'Migração do sistema antigo', renegociacao: 'Renegociação', recorrencia: 'Recorrência', agente: 'Assistente',
  cobranca: 'Tarifa do provedor de cobrança',
  // F4-H4/F4-F3: títulos que só o fiscal cria.
  nota_fiscal: 'Crédito de devolução (nota fiscal)', nota_recebida: 'Nota fiscal recebida',
  // F5-C4: conta a pagar do recebimento de compra sem nota.
  compra: 'Recebimento de compra',
});

/** Tipo do anexo pelos primeiros bytes (a extensão e o Content-Type do envio não contam). */
export function sniffAttachmentMime(content: Buffer): AttachmentMime | null {
  if (content.length >= 5 && content.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (content.length >= 8 && content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (content.length >= 3 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) return 'image/jpeg';
  return null;
}

/** Nome exibido do arquivo: só o nome (sem pasta), sem caracteres de controle, até 255. */
export function attachmentFileName(raw: string, mime: AttachmentMime): string {
  const base = raw.replace(/^.*[\\/]/u, '').replace(/[\p{Cc}\p{Cf}"]/gu, '').trim().slice(0, 255);
  if (base) return base;
  return mime === 'application/pdf' ? 'anexo.pdf' : mime === 'image/png' ? 'anexo.png' : 'anexo.jpg';
}

const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,200}$/u;
const segment = (value: string) => (SAFE_SEGMENT.test(value) ? value : Buffer.from(value, 'utf8').toString('hex').slice(0, 200));

export function attachmentStorageKey(scope: FinanceScope, documentId: string, attachmentId: string): string {
  return `tenants/${segment(scope.tenantId)}/companies/${segment(scope.companyId)}/finance/documents/${documentId}/${attachmentId}`;
}

const brazilianDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

const MAX_MERGED_ROWS = 2_000;

export class FinanceTitlesService<Tx = unknown> {
  private readonly now: () => Date;
  /** F3-AE: onde os títulos, baixas e transferências desta API gravam o evento contábil. */
  readonly accountingEvents: AccountingEventSink<Tx>;

  constructor(private readonly options: {
    backend: FinanceTitlesBackend<Tx>;
    attachments: FinanceAttachmentStore;
    /** Cobranças (E1). `null`: não há cobrança neste app. */
    charges: InstallmentChargeCanceller | null;
    now?: () => Date;
  }) {
    this.now = options.now ?? (() => new Date());
    this.accountingEvents = options.backend.events ?? new AutoAccountingEventSink(this.now);
  }

  private get backend(): FinanceTitlesBackend<Tx> {
    return this.options.backend;
  }

  /** O serviço do razão desta requisição: trilha presa a ela, na transação da mudança. */
  private ledgerFor(context: TitlesContext): FinanceLedgerService<Tx> {
    return new FinanceLedgerService<Tx>({
      ledger: this.backend.ledger,
      setup: this.backend.setup,
      parties: this.backend.parties,
      savepoint: (tx, work) => this.backend.savepoint(tx, work),
      audit: (event, tx) => context.audit(event, this.backend.auditTransaction(tx)),
      events: this.accountingEvents,
      now: this.now,
    });
  }

  private actor(context: TitlesContext): FinanceActor {
    return { actorId: context.actorId, access: context.access, via: 'api' };
  }

  /** F3-FUSO: "hoje" da empresa (fuso de `public.companies.timezone`), na transação da requisição. */
  private async today(tx: Tx, scope: FinanceScope): Promise<string> {
    return businessToday(this.now(), await businessTimeZoneOf(this.backend.setup, tx, scope));
  }

  /* ------------------------------------------- lista ------------------------------------------ */

  async list(context: TitlesContext, filter: TitleFilter): Promise<TitleListResult> {
    const page = filter.page ?? 1;
    const pageSize = filter.pageSize ?? 50;
    const visibilities = titleVisibilities(context.actorId, context.access, 'view');
    const directions = (filter.direction ? [filter.direction] : (['receber', 'pagar'] as const))
      .filter((direction) => visibilities[direction] !== null) as FinanceDirection[];
    if (directions.length === 0) throw denied('finance_receivables', 'view');
    return this.backend.transaction(context.scope, async (tx) => {
      const base: TitleFilter = { ...filter, today: filter.today ?? await this.today(tx, context.scope) };
      let list: TitleList;
      if (directions.length === 1) {
        list = await this.backend.ledger.listTitles(tx, context.scope, { ...base, direction: directions[0]!, page, pageSize }, visibilities[directions[0]!]!);
      } else if (sameVisibility(visibilities.receber!, visibilities.pagar!)) {
        list = await this.backend.ledger.listTitles(tx, context.scope, { ...base, page, pageSize }, visibilities.receber!);
      } else {
        if (page * pageSize > MAX_MERGED_ROWS) throw new FinanceTitlesError('FINANCE_TITLES_PAGE_TOO_DEEP');
        const lists = await Promise.all(directions.map(async (direction) => this.prefix(tx, context.scope, { ...base, direction }, visibilities[direction]!, page * pageSize)));
        list = mergeTitleLists(lists, { page, pageSize });
      }
      const names = await this.names(tx, context.scope);
      return {
        items: list.items.map((row) => listItem(row, names)),
        total: list.total, page, pageSize,
        totals: list.sums,
        partial: directions.some((direction) => isRestrictedVisibility(visibilities[direction])),
      };
    });
  }

  /** As primeiras `count` linhas de uma direção (páginas do repositório de 200 em 200), com total e somas. */
  private async prefix(tx: Tx, scope: FinanceScope, filter: TitleFilter, visibility: TitleVisibility, count: number): Promise<TitleList> {
    const items: TitleRow[] = [];
    let first: TitleList | null = null;
    for (let page = 1; ; page += 1) {
      const list = await this.backend.ledger.listTitles(tx, scope, { ...filter, page, pageSize: MAX_TITLES_PAGE_SIZE }, visibility);
      first ??= list;
      items.push(...list.items);
      if (items.length >= count || page * MAX_TITLES_PAGE_SIZE >= list.total || list.items.length === 0) break;
    }
    return { items, total: first.total, sums: first.sums };
  }

  /* ------------------------------------------- detalhe ---------------------------------------- */

  async getDocument(context: TitlesContext, id: string): Promise<DocumentDetail> {
    return this.backend.transaction(context.scope, async (tx) => {
      const { aggregate, visibility } = await this.visibleDocument(tx, context, id, 'view');
      return this.detail(tx, context.scope, aggregate, visibility);
    });
  }

  async cloneDocument(context: TitlesContext, id: string): Promise<DocumentDraft> {
    return this.backend.transaction(context.scope, async (tx) => {
      const { aggregate } = await this.visibleDocument(tx, context, id, 'create');
      const doc = aggregate.document;
      const first = aggregate.installments[0];
      return {
        direction: doc.direction, partyId: doc.partyId, description: doc.description, documentNumber: doc.documentNumber, competenceDate: doc.competenceDate,
        allocations: aggregate.allocations.map((row) => ({ categoryId: row.categoryId, ...(row.costCenterId ? { costCenterId: row.costCenterId } : {}), amountCents: row.amountCents })),
        installments: aggregate.installments.map((row) => ({ dueDate: row.dueDate, amountCents: row.amountCents,
          ...(row.discountCents > 0 ? { discountCents: row.discountCents } : {}), ...(row.discountUntil ? { discountUntil: row.discountUntil } : {}) })),
        fineBp: doc.fineBp, interestMonthlyBp: doc.interestMonthlyBp, expectedBankAccountId: first?.expectedBankAccountId ?? null,
        paymentMethod: first?.paymentMethod ?? null, notes: doc.notes,
      };
    });
  }

  /* ------------------------------------------- lançar e editar -------------------------------- */

  async createDocument(context: TitlesContext, input: CreateTitleInput): Promise<DocumentDetail & { replayed: boolean }> {
    const ownerId = input.ownerId ?? context.actorId;
    assertAllowed(context, input.direction, 'create', { ownerId });
    if (input.settleNow) assertAllowed(context, input.direction, 'edit', { ownerId });
    return this.backend.transaction(context.scope, async (tx) => {
      const view = await this.ledgerFor(context).createDocument(tx, this.actor(context), context.scope, { ...input, origin: 'manual', ownerId });
      return this.viewFor(tx, context, view);
    });
  }

  async updateDocument(context: TitlesContext, id: string, patch: DocumentPatchInput): Promise<DocumentDetail> {
    return this.backend.transaction(context.scope, async (tx) => {
      const { aggregate } = await this.visibleDocument(tx, context, id, 'edit');
      const view = await this.ledgerFor(context).updateDocument(tx, this.actor(context), context.scope, aggregate.document.id, patch);
      const { replayed: _replayed, ...detail } = await this.viewFor(tx, context, view);
      return detail;
    });
  }

  /* ------------------------------------------- parcelas --------------------------------------- */

  async amountDue(context: TitlesContext, installmentId: string, payDate: string | undefined) {
    return this.backend.transaction(context.scope, async (tx) => {
      await this.visibleInstallment(tx, context, installmentId, 'view');
      return this.ledgerFor(context).amountDue(tx, context.scope, installmentId, payDate ?? await this.today(tx, context.scope));
    });
  }

  async settle(context: TitlesContext, installmentId: string, input: {
    paidOn: string; bankAccountId: string; method: FinancePaymentMethod; principalCents?: number; fineCents?: number; interestCents?: number;
    discountCents?: number; idempotencyKey: string;
  }): Promise<Omit<SettlementView, 'entries'>> {
    return this.backend.transaction(context.scope, async (tx) => {
      await this.visibleInstallment(tx, context, installmentId, 'edit');
      const view = await this.ledgerFor(context).settle(tx, this.actor(context), context.scope, { ...input, installmentId, source: 'manual' });
      return { settlement: view.settlement, installment: view.installment, replayed: view.replayed };
    });
  }

  async reverseSettlement(context: TitlesContext, settlementId: string, input: { reason: string; idempotencyKey: string }): Promise<Omit<SettlementView, 'entries'>> {
    return this.backend.transaction(context.scope, async (tx) => {
      const settlement = await this.backend.ledger.findSettlement(tx, context.scope, settlementId);
      if (!settlement) throw new FinanceServiceError('FINANCE_SETTLEMENT_NOT_FOUND');
      try {
        await this.visibleInstallment(tx, context, settlement.installmentId, 'approve');
      } catch (error) {
        if (error instanceof FinanceLedgerError && error.code === 'FINANCE_INSTALLMENT_NOT_FOUND') throw new FinanceServiceError('FINANCE_SETTLEMENT_NOT_FOUND');
        throw error;
      }
      const view = await this.ledgerFor(context).reverseSettlement(tx, this.actor(context), context.scope, { settlementId: settlement.id, ...input });
      return { settlement: view.settlement, installment: view.installment, replayed: view.replayed };
    });
  }

  async reschedule(context: TitlesContext, installmentId: string, input: { dueDate: string; reason: string }): Promise<{ installment: InstallmentRow; charges: ChargeCancellation[] }> {
    const { installment, direction } = await this.backend.transaction(context.scope, async (tx) => {
      const { aggregate } = await this.visibleInstallment(tx, context, installmentId, 'edit');
      const row = await this.ledgerFor(context).reschedule(tx, this.actor(context), context.scope, { installmentId, ...input });
      return { installment: row, direction: aggregate.document.direction };
    });
    const charges = direction === 'receber'
      ? await this.cancelCharges(context, [installment.id], `Parcela reprogramada para ${brazilianDate(input.dueDate)}: ${input.reason}`)
      : [];
    return { installment, charges };
  }

  async cancelInstallments(context: TitlesContext, input: { installmentIds: string[]; reason: string }): Promise<{ cancelled: number; charges: ChargeCancellation[] }> {
    const { cancelled, receivable } = await this.backend.transaction(context.scope, async (tx) => {
      const ids = input.installmentIds.map((id) => id.toLowerCase());
      const toCharge: string[] = [];
      // FIX-F6-RISCO: todas de uma vez, na ordem do id (uma a uma, dois pedidos em ordens diferentes se travam).
      await this.backend.ledger.lockInstallments(tx, context.scope, ids);
      for (const id of ids) {
        const { aggregate, installment } = await this.visibleInstallment(tx, context, id, 'delete');
        if (aggregate.document.direction === 'receber' && installment.status !== 'cancelada') toCharge.push(installment.id);
      }
      const result = await this.ledgerFor(context).cancelInstallments(tx, this.actor(context), context.scope, { installmentIds: ids, reason: input.reason });
      return { cancelled: result.cancelled, receivable: toCharge };
    });
    return { cancelled, charges: await this.cancelCharges(context, receivable, `Parcela cancelada: ${input.reason}`) };
  }

  async renegotiate(context: TitlesContext, input: {
    installmentIds: string[]; adjustmentCents: number; reason: string; installments: InstallmentPlan; idempotencyKey: string;
  }): Promise<DocumentDetail & { replayed: boolean; charges: ChargeCancellation[] }> {
    const { detail, receivable } = await this.backend.transaction(context.scope, async (tx) => {
      const ids = input.installmentIds.map((id) => id.toLowerCase());
      let direction: FinanceDirection | null = null;
      await this.backend.ledger.lockInstallments(tx, context.scope, ids);
      for (const id of ids) {
        const { aggregate } = await this.visibleInstallment(tx, context, id, 'approve');
        direction = aggregate.document.direction;
      }
      const view = await this.ledgerFor(context).renegotiate(tx, this.actor(context), context.scope, { ...input, installmentIds: ids });
      return { detail: await this.viewFor(tx, context, view), receivable: direction === 'receber' && !view.replayed ? ids : [] };
    });
    return { ...detail, charges: await this.cancelCharges(context, receivable, `Parcela renegociada: ${input.reason}`) };
  }

  /* ------------------------------------------- transferências --------------------------------- */

  async transfer(context: TitlesContext, input: { fromAccountId: string; toAccountId: string; amountCents: number; transferDate: string; description: string; idempotencyKey: string }): Promise<TransferView> {
    return this.backend.transaction(context.scope, (tx) => this.ledgerFor(context).transfer(tx, this.actor(context), context.scope, input));
  }

  async reverseTransfer(context: TitlesContext, transferId: string, input: { reason: string }): Promise<TransferView> {
    return this.backend.transaction(context.scope, (tx) => this.ledgerFor(context).reverseTransfer(tx, this.actor(context), context.scope, { transferId, ...input }));
  }

  /**
   * F3-FIX11: transferências originais (mais nova primeiro), com a situação e o estorno, para "Desfazer transferência".
   * Escopo de conta do perfil: só aparece a transferência com as DUAS pontas no escopo (uma ponta fora → some, `partial`);
   * conta pedida fora do escopo → 404, como inexistente. Só leitura: não grava trilha.
   */
  async listTransfers(context: TitlesContext, filter: Omit<TransferListFilter, 'accountIds'>): Promise<{ items: TransferListRow[]; total: number; page: number; pageSize: number; partial: boolean }> {
    const access = context.access as Partial<EffectiveAccess> | undefined;
    const raw = access?.isOwner === true ? 'all' : access?.scopes?.bankAccountIds;
    const accountIds: 'all' | string[] = raw === 'all' ? 'all'
      : Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string' && id !== '').map((id) => id.toLowerCase()) : [];
    if (filter.bankAccountId !== undefined && accountIds !== 'all' && !accountIds.includes(filter.bankAccountId.toLowerCase())) {
      throw new FinanceTitlesError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    }
    return this.backend.transaction(context.scope, async (tx) => {
      if (filter.bankAccountId !== undefined && !(await this.backend.setup.listBankAccounts(tx, context.scope)).some((account) => account.id.toLowerCase() === filter.bankAccountId!.toLowerCase())) {
        throw new FinanceTitlesError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
      }
      const list = await this.backend.ledger.listTransfers(tx, context.scope, { ...filter, accountIds });
      return { ...list, page: filter.page, pageSize: filter.pageSize, partial: accountIds !== 'all' };
    });
  }

  /* ------------------------------------------- anexos ----------------------------------------- */

  async addAttachment(context: TitlesContext, documentId: string, file: { fileName: string; content: Buffer }): Promise<AttachmentView> {
    if (file.content.length === 0) throw new FinanceTitlesError('FINANCE_ATTACHMENT_EMPTY');
    if (file.content.length > MAX_ATTACHMENT_BYTES) throw new FinanceTitlesError('FINANCE_ATTACHMENT_TOO_LARGE');
    const mime = sniffAttachmentMime(file.content);
    if (!mime) throw new FinanceTitlesError('FINANCE_ATTACHMENT_TYPE_NOT_ALLOWED');
    const fileName = attachmentFileName(file.fileName, mime);
    const document = await this.backend.transaction(context.scope, async (tx) => (await this.visibleDocument(tx, context, documentId, 'edit')).aggregate.document);
    const id = randomUUID();
    const storageKey = attachmentStorageKey(context.scope, document.id, id);
    try {
      await this.options.attachments.put({ key: storageKey, body: file.content, contentType: mime });
    } catch {
      throw new FinanceTitlesError('FINANCE_ATTACHMENT_STORAGE_UNAVAILABLE');
    }
    try {
      return await this.backend.transaction(context.scope, async (tx) => {
        await this.visibleDocument(tx, context, document.id, 'edit');
        await this.backend.ledger.insertAttachment(tx, context.scope, { id, documentId: document.id, storageKey, fileName, mime, sizeBytes: file.content.length,
          createdBy: context.actorId });
        await context.audit({ action: 'finance.attachment.create', resource: 'fin_document_attachments', recordId: id, scope: context.scope,
          summary: `Anexo incluído no título: ${fileName}`.slice(0, 500), after: { documentId: document.id, fileName, mime, sizeBytes: file.content.length } },
        this.backend.auditTransaction(tx));
        const stored = (await this.backend.ledger.findDocument(tx, context.scope, document.id))?.attachments.find((row) => row.id === id);
        return attachmentView(stored ?? { id, documentId: document.id, storageKey, fileName, mime, sizeBytes: file.content.length, createdBy: context.actorId,
          createdAt: this.now().toISOString() });
      });
    } catch (error) {
      await this.options.attachments.delete(storageKey).catch((cleanup: unknown) => context.warn?.('anexo órfão no armazenamento', { storageKey, error: String(cleanup) }));
      throw error;
    }
  }

  async getAttachment(context: TitlesContext, documentId: string, attachmentId: string): Promise<{ attachment: AttachmentView; content: Buffer }> {
    const row = await this.backend.transaction(context.scope, async (tx) => {
      const { aggregate } = await this.visibleDocument(tx, context, documentId, 'view');
      return findAttachment(aggregate, attachmentId);
    });
    let content: Buffer;
    try {
      content = await this.options.attachments.get(row.storageKey);
    } catch {
      throw new FinanceTitlesError('FINANCE_ATTACHMENT_STORAGE_UNAVAILABLE', 'O armazenamento de arquivos não respondeu. Tente baixar de novo em instantes.');
    }
    return { attachment: attachmentView(row), content };
  }

  /** Apaga o anexo só ANTES de qualquer baixa do título (com as parcelas travadas: a baixa concorrente espera). */
  async deleteAttachment(context: TitlesContext, documentId: string, attachmentId: string): Promise<{ deleted: true; attachmentId: string }> {
    const row = await this.backend.transaction(context.scope, async (tx) => {
      const { aggregate } = await this.visibleDocument(tx, context, documentId, 'edit');
      const attachment = findAttachment(aggregate, attachmentId);
      await this.backend.ledger.lockInstallments(tx, context.scope, aggregate.installments.map((installment) => installment.id));
      const fresh = (await this.backend.ledger.findDocument(tx, context.scope, aggregate.document.id))!;
      if (fresh.settlements.some((settlement) => settlement.kind === 'baixa')) throw new FinanceTitlesError('FINANCE_ATTACHMENT_LOCKED');
      await this.backend.assertNoLegalHold?.(tx, context.scope, { partyIds: [aggregate.document.partyId],
        records: [{ source: 'fin_document', sourceId: aggregate.document.id }, ...aggregate.installments.map((installment) => ({ source: 'receivable', sourceId: installment.id }))] });
      if (!(await this.backend.ledger.deleteAttachment(tx, context.scope, attachment.id))) throw new FinanceTitlesError('FINANCE_ATTACHMENT_NOT_FOUND');
      await context.audit({ action: 'finance.attachment.delete', resource: 'fin_document_attachments', recordId: attachment.id, scope: context.scope,
        summary: `Anexo apagado do título: ${attachment.fileName}`.slice(0, 500),
        before: { documentId: aggregate.document.id, fileName: attachment.fileName, mime: attachment.mime, sizeBytes: attachment.sizeBytes } },
      this.backend.auditTransaction(tx));
      return attachment;
    });
    await this.options.attachments.delete(row.storageKey).catch((error: unknown) => context.warn?.('anexo órfão no armazenamento', { storageKey: row.storageKey, error: String(error) }));
    return { deleted: true, attachmentId: row.id };
  }

  /* ------------------------------------------- sugestão --------------------------------------- */

  async suggestCategory(context: TitlesContext, input: { direction: FinanceDirection; partyId?: string; description?: string }): Promise<CategorySuggestion | null> {
    assertAllowed(context, input.direction, 'view');
    return this.backend.transaction(context.scope, async (tx) => {
      // Pessoa fora do alcance responde como a que não existe: fica só a regra pela descrição.
      const party = input.partyId ? await this.backend.parties.find(tx, context.scope, input.partyId) : null;
      const { partyId: _asked, ...rest } = input;
      const reached = party && partyReach(context.actorId, context.access, context.scope)(party) ? { ...rest, partyId: party.id } : rest;
      return suggestCategory({ history: this.backend.history, rules: this.backend.rules ?? (NO_RECONCILIATION_RULES as ReconciliationRuleSuggester<Tx>),
        setup: this.backend.setup }, tx, context.scope, { ...reached, today: await this.today(tx, context.scope) });
    });
  }

  /* ------------------------------------------- histórico -------------------------------------- */

  /** Para o histórico da trilha (`/api/audit/records/fin_documents/:id`): o mesmo critério do detalhe. */
  async assertDocumentVisible(context: TitlesContext, id: string): Promise<string> {
    return this.backend.transaction(context.scope, async (tx) => (await this.visibleDocument(tx, context, id, 'view')).aggregate.document.id);
  }

  /* =========================================== internos ======================================= */

  /**
   * Documento que o perfil vê (senão 404, como inexistente) e, para ações, a permissão da ação no recurso da
   * direção (403). "Só os seus" na ação: dono do documento (ou da parcela, quando `ownerId` vem).
   */
  private async visibleDocument(tx: Tx, context: TitlesContext, id: string, action: AccessAction, ownerId?: string): Promise<{ aggregate: DocumentAggregate; visibility: TitleVisibility }> {
    const aggregate = await this.backend.ledger.findDocument(tx, context.scope, id);
    if (!aggregate) throw new FinanceLedgerError('FINANCE_DOCUMENT_NOT_FOUND');
    const visibility = titleVisibilityFor(context.actorId, context.access, aggregate.document.direction, 'view');
    if (!visibility || !documentVisible(aggregate, visibility)) throw new FinanceLedgerError('FINANCE_DOCUMENT_NOT_FOUND');
    if (action !== 'view') assertAllowed(context, aggregate.document.direction, action, { ownerId: ownerId ?? aggregate.document.ownerId });
    return { aggregate, visibility };
  }

  /** Parcela que o perfil vê (documento visível e, em "só os seus", a parcela é do ator); senão 404. */
  private async visibleInstallment(tx: Tx, context: TitlesContext, id: string, action: AccessAction): Promise<{ aggregate: DocumentAggregate; installment: InstallmentRow }> {
    const [installment] = await this.backend.ledger.lockInstallments(tx, context.scope, [id]);
    if (!installment) throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
    let found: { aggregate: DocumentAggregate; visibility: TitleVisibility };
    try {
      found = await this.visibleDocument(tx, context, installment.documentId, 'view');
    } catch (error) {
      if (error instanceof FinanceLedgerError && error.code === 'FINANCE_DOCUMENT_NOT_FOUND') throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
      throw error;
    }
    if (found.visibility.ownerId !== undefined && installment.ownerId !== found.visibility.ownerId) throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
    if (action !== 'view') assertAllowed(context, found.aggregate.document.direction, action, { ownerId: installment.ownerId });
    return { aggregate: found.aggregate, installment };
  }

  private async viewFor(tx: Tx, context: TitlesContext, view: DocumentView): Promise<DocumentDetail & { replayed: boolean }> {
    const visibility = titleVisibilityFor(context.actorId, context.access, view.document.direction, 'view') ?? { costCenterIds: [], bankAccountIds: [] };
    const { replayed, ...aggregate } = view;
    return { ...(await this.detail(tx, context.scope, aggregate, visibility)), replayed };
  }

  private async detail(tx: Tx, scope: FinanceScope, aggregate: DocumentAggregate, visibility: TitleVisibility): Promise<DocumentDetail> {
    const names = await this.names(tx, scope);
    const redacted = redactDocument(aggregate, visibility);
    const doc = aggregate.document;
    return {
      document: doc,
      originLabel: ORIGIN_LABELS[doc.origin],
      locked: isLockedOrigin(doc.origin),
      lockedMessage: isLockedOrigin(doc.origin) ? lockedOriginMessage(doc) : null,
      allocations: aggregate.allocations.map((row) => ({ ...row, categoryName: names.categories.get(row.categoryId) ?? null,
        costCenterName: row.costCenterId ? names.costCenters.get(row.costCenterId) ?? null : null })),
      installments: redacted.installments,
      settlements: redacted.settlements,
      attachments: aggregate.attachments.map(attachmentView),
      historyPath: `/api/audit/records/fin_documents/${doc.id}`,
    };
  }

  private async names(tx: Tx, scope: FinanceScope): Promise<{ categories: Map<string, string>; costCenters: Map<string, string> }> {
    const [categories, costCenters] = await Promise.all([this.backend.setup.listCategories(tx, scope), this.backend.setup.listCostCenters(tx, scope)]);
    return { categories: new Map(categories.map((row) => [row.id, row.name])), costCenters: new Map(costCenters.map((row) => [row.id, row.name])) };
  }

  /** Cancela a cobrança viva de cada parcela a receber, DEPOIS do commit (o provedor fica fora da transação). */
  private async cancelCharges(context: TitlesContext, installmentIds: readonly string[], reason: string): Promise<ChargeCancellation[]> {
    const charges = this.options.charges;
    if (!charges || installmentIds.length === 0) return [];
    const chargeContext: ChargeContext = {
      actorId: context.actorId,
      audit: (event, transaction) => context.audit(event, transaction as DatabaseTransaction | undefined),
      // cancelForInstallment não pede autorização: a permissão é a da parcela (cancelar/reprogramar/renegociar).
      authorize: () => undefined,
    };
    const results: ChargeCancellation[] = [];
    for (const installmentId of installmentIds) {
      try {
        const cancelled = await charges.cancelForInstallment(chargeContext, context.scope, { installmentId, reason: reason.slice(0, 500) }) as { id?: string; status?: string } | null;
        // F3-FIX7b (10): o rótulo sai da situação REAL da cobrança devolvida (antes: tudo virava "cancelada").
        if (cancelled && typeof cancelled.id === 'string') results.push(cancellationOf(installmentId, cancelled.id, cancelled.status));
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'CHARGE_CANCEL_FAILED';
        const detail = error instanceof Error && (error as { expose?: boolean }).expose ? ` ${error.message}` : '';
        results.push({ installmentId, status: 'falhou', code,
          message: `A parcela foi alterada, mas a cobrança continua ativa no provedor.${detail} Cancele a cobrança em Cobranças.`.slice(0, 500) });
        context.warn?.('cobrança não cancelada junto da parcela', { installmentId, code });
      }
    }
    return results;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Apoio
 * ---------------------------------------------------------------------------------------------- */

function denied(resource: 'finance_receivables' | 'finance_payables', action: AccessAction, code: 'ACCESS_ACTION_DENIED' | 'ACCESS_OWN_ONLY' = 'ACCESS_ACTION_DENIED'): AccessDeniedError {
  return new AccessDeniedError(code, accessDeniedMessage(code, { resource, action }));
}

function assertAllowed(context: TitlesContext, direction: FinanceDirection, action: AccessAction, record?: { ownerId: string }): void {
  const decision = decideTitleAction(context.actorId, context.access, direction, action, record);
  if (!decision.allowed) throw denied(titleResourceOf(direction), action, decision.code);
}

function findAttachment(aggregate: DocumentAggregate, attachmentId: string): AttachmentRow {
  const row = aggregate.attachments.find((attachment) => attachment.id === attachmentId.toLowerCase());
  if (!row) throw new FinanceTitlesError('FINANCE_ATTACHMENT_NOT_FOUND');
  return row;
}

function attachmentView(row: AttachmentRow): AttachmentView {
  return { id: row.id, documentId: row.documentId, fileName: row.fileName, mime: row.mime, sizeBytes: row.sizeBytes, createdAt: row.createdAt, createdBy: row.createdBy };
}

function listItem(row: TitleRow, names: { categories: Map<string, string>; costCenters: Map<string, string> }): TitleListItem {
  return {
    installmentId: row.installmentId, documentId: row.documentId, direction: row.direction, number: row.number, installments: row.installmentsCount,
    partyId: row.partyId, partyName: row.partyName, description: row.description, documentNumber: row.documentNumber, competenceDate: row.competenceDate,
    dueDate: row.dueDate, amountCents: row.amountCents, paidCents: row.paidCents, openCents: row.openCents, status: row.status, overdue: row.overdue,
    origin: row.origin, originRef: row.originRef ?? null, originLabel: ORIGIN_LABELS[row.origin], documentStatus: row.documentStatus,
    categoryIds: row.categoryIds, categoryNames: row.categoryIds.map((id) => names.categories.get(id) ?? 'Categoria removida'),
    costCenterIds: row.costCenterIds, costCenterNames: row.costCenterIds.map((id) => names.costCenters.get(id) ?? 'Centro removido'),
    ownerId: row.ownerId, expectedBankAccountId: row.expectedBankAccountId, paymentMethod: row.paymentMethod, dunningPaused: row.dunningPaused,
    paidOn: row.paidOn, createdAt: row.documentCreatedAt,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Montagem (Postgres e memória) e armazenamento dos anexos
 * ---------------------------------------------------------------------------------------------- */

export function postgresFinanceTitlesBackend(database: DatabaseService, options: { rules?: ReconciliationRuleSuggester<DatabaseTransaction> } = {}): FinanceTitlesBackend<DatabaseTransaction> {
  return {
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    parties: new PostgresFinancePartyReader(),
    history: new PostgresCategoryHistory(),
    ...(options.rules ? { rules: options.rules } : {}),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    savepoint: (tx, work) => tx.transaction(work),
    auditTransaction: (tx) => tx,
    assertNoLegalHold: (tx, scope, target) => assertNotUnderLegalHold(tx, scope, target),
  };
}

export type InMemoryFinanceTitlesBackend = FinanceTitlesBackend<unknown> & { readonly ledger: InMemoryFinanceLedgerRepository };

export function inMemoryFinanceTitlesBackend(options: { setup: FinanceSetupRepository<unknown>; parties: FinancePartyReader<unknown>; now?: () => Date;
  rules?: ReconciliationRuleSuggester<unknown> }): InMemoryFinanceTitlesBackend {
  const ledger = new InMemoryFinanceLedgerRepository({ setup: options.setup, ...(options.now ? { now: options.now } : {}) });
  return {
    ledger,
    setup: options.setup,
    parties: options.parties,
    history: new LedgerCategoryHistory(ledger),
    ...(options.rules ? { rules: options.rules } : {}),
    transaction: async (_scope, work) => work(undefined),
    savepoint: (tx, work) => work(tx),
    auditTransaction: () => undefined,
  };
}

/** Anexos no armazenamento de objetos do app (`app.storage`). */
export class StorageFinanceAttachmentStore implements FinanceAttachmentStore {
  constructor(private readonly storage: Pick<StorageService, 'putObject' | 'getObject' | 'deleteObject'>) {}

  async put(input: { key: string; body: Buffer; contentType: string }): Promise<void> {
    await this.storage.putObject({ key: input.key, body: input.body, contentType: input.contentType });
  }

  async get(key: string): Promise<Buffer> {
    return Buffer.from((await this.storage.getObject(key)).body);
  }

  async delete(key: string): Promise<void> {
    await this.storage.deleteObject(key);
  }
}

/** Anexos em memória (app de teste). */
export class InMemoryFinanceAttachmentStore implements FinanceAttachmentStore {
  private readonly objects = new Map<string, Buffer>();

  async put(input: { key: string; body: Buffer; contentType: string }): Promise<void> {
    this.objects.set(input.key, Buffer.from(input.body));
  }

  async get(key: string): Promise<Buffer> {
    const body = this.objects.get(key);
    if (!body) throw new Error('OBJECT_NOT_FOUND');
    return Buffer.from(body);
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  size(): number {
    return this.objects.size;
  }
}
