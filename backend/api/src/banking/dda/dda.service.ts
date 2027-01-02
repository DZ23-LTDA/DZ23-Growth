import { boletoAmountCents, boletoDueDate, isValidLinhaDigitavel, normalizeLinhaDigitavel } from '../../../../shared/src/boleto.js';
import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { businessToday } from '../../../../shared/src/finance.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { AutoAccountingEventSink } from '../../accounting-events/index.js';
import { FinanceLedgerService } from '../../finance/ledger/ledger.service.js';
import { MAX_TITLES_PAGE_SIZE } from '../../finance/ledger/ledger.types.js';
import { PaymentProviderError } from '../../payments/payment-provider.port.js';
import { createPartnerPaymentProvider, PARTNER_ID } from '../../payments/partner/index.js';
import { DdaRepositoryError, documentKindOf } from './dda.repository.js';
import { partyReach } from '../../parties/party-reach.js';

import type { AccountingEventSink } from '../../accounting-events/index.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import type { FinanceActor, FinancePartyReader } from '../../finance/ledger/ledger.service.js';
import type { DocumentAggregate, InstallmentRow, TitleRow, TitleVisibility } from '../../finance/ledger/ledger.types.js';
import type { FinanceScope, FinanceSetupRepository } from '../../finance/setup/setup.repository.js';
import type { PaymentConnections } from '../../payments/payment-connections.js';
import type { PartnerDdaBoleto, PartnerEnv } from '../../payments/partner/index.js';
import type { DdaBoletoRow, DdaRepository, DdaStatus, DdaSupplier, DdaSupplierDirectory, NewDdaBoleto } from './dda.repository.js';

/**
 * F3-D6: DDA — os boletos que o parceiro (Débito Direto Autorizado) lista contra a empresa viram contas a
 * pagar SUGERIDAS. Nada é pago aqui: o pagamento sai pelo lote com alçada (E8), sempre com humano.
 *
 * SINCRONIZAR (`dda-sync`, diária às 7h, ou o botão "Sincronizar agora"): pede ao parceiro os boletos vistos
 * nos últimos 35 dias e guarda os NOVOS (o mesmo boleto do parceiro uma vez por empresa: sincronizar de novo
 * não duplica). Ao guardar, confere a linha digitável (dígitos verificadores, valor embutido igual ao
 * informado, valor maior que zero): se não confere, o boleto fica com AVISO e não é lançado nem vinculado
 * (o banco repete a regra). Na mesma rodada, boleto ligado cuja parcela foi paga vira 'pago'.
 *
 * DECIDIR (pessoa com `payment_batches.create`):
 *   - lançar → título a pagar `origin: 'dda'` (uma parcela, vencimento e valor do boleto, forma 'boleto', a
 *     linha digitável nas observações e no boleto ligado à parcela) e o fornecedor achado pelo documento do
 *     beneficiário ou criado (pessoa jurídica pelo CNPJ, física pelo CPF). Id do título por HKDF da chave
 *     `dda:<boleto>`: clique duplo devolve o mesmo título;
 *   - vincular → liga a um título a pagar já lançado (mesmo fornecedor pelo documento e MESMO valor aberto),
 *     sem criar outro. Sugestão automática: título aberto do mesmo CNPJ e valor, vencimento ±5 dias;
 *   - ignorar → com motivo.
 * Escopo do perfil (centro de custo e conta) vale e falha fechado: lançar fora do escopo → 403; boleto ligado
 * a título fora do escopo some da lista (`partial: true`); parcela fora do escopo no vínculo → 404.
 * Sem parceiro configurado: 503 PAYMENT_PARTNER_NOT_CONFIGURED "Pronto, aguardando credencial". Trilha
 * `payment.dda.*` na transação da mudança.
 */

export const DDA_SYSTEM_ACTOR = 'sistema:dda';
/** Janela pedida ao parceiro em cada sincronização (dias corridos antes de hoje). */
export const DDA_LOOKBACK_DAYS = 35;
/** Sugestão de vínculo: vencimento do título até 5 dias antes ou depois do vencimento do boleto. */
export const DDA_SUGGESTION_DAYS = 5;
const MAX_SYNC_ITEMS = 1000;
const MAX_LINKED_CHECK = 500;
/** F3-FIX5: lista com escopo restrito percorre a empresa em blocos (filtra antes de contar e paginar), até este teto. */
const DDA_SCOPED_SCAN_PAGE = 500;
const DDA_SCOPED_SCAN_MAX = 10_000;
const ID_INFO = { boleto: 'dz23:fin-dda-boleto:v1', supplier: 'dz23:fin-dda-supplier:v1' } as const;

export const DDA_MESSAGES = {
  notConfigured: 'Pronto, aguardando credencial: o DDA chega pelo parceiro de pagamentos. Cadastre a chave da subconta da empresa no parceiro '
    + '(Configurações > Integrações) para os boletos emitidos contra a empresa aparecerem aqui.',
  invalidLine: 'A linha digitável não confere (dígito verificador). Confira o boleto com o fornecedor antes de pagar: ele não será lançado.',
  amountMismatch: (line: number, informed: number) => `O valor da linha digitável (${brl(line)}) é diferente do informado pelo DDA (${brl(informed)}). Confira com o fornecedor: o boleto não será lançado.`,
  zeroAmount: 'Boleto sem valor informado: confira com o fornecedor. Ele não será lançado.',
  dueMismatch: (line: string, informed: string) => `O vencimento da linha digitável (${br(line)}) é diferente do informado pelo DDA (${br(informed)}).`,
  badDocument: 'Documento do beneficiário fora do formato (CPF ou CNPJ): para lançar, escolha o fornecedor já cadastrado.',
} as const;

function brl(cents: number): string {
  return `R$ ${(cents / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/gu, '.')}`;
}
function br(date: string): string {
  return `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  DDA_BOLETO_NOT_FOUND: { status: 404, message: 'Boleto do DDA não encontrado nesta empresa. Atualize a lista.' },
  FINANCE_INSTALLMENT_NOT_FOUND: { status: 404, message: 'Parcela não encontrada nesta empresa (ou fora do escopo do seu perfil).' },
  DDA_INPUT_INVALID: { status: 422, message: 'Dados inválidos. Confira os campos e tente de novo.' },
  DDA_ALREADY_DECIDED: { status: 409, message: 'Este boleto já foi lançado, vinculado ou ignorado. Atualize a lista para ver a decisão.' },
  DDA_LINHA_INVALIDA: { status: 422, message: 'A linha digitável deste boleto não confere (ou o valor não bate): ele não vira conta a pagar. Confira com o fornecedor.' },
  DDA_BENEFICIARY_DOCUMENT_INVALID: { status: 422, message: 'O documento do beneficiário está fora do formato: escolha o fornecedor já cadastrado (partyId) para lançar.' },
  DDA_PARTY_NOT_FOUND: { status: 422, message: 'Fornecedor não encontrado nesta empresa. Escolha outro ou deixe o DDA criar pelo documento do boleto.' },
  DDA_SUPPLIER_MISMATCH: { status: 422, message: 'O fornecedor escolhido tem documento diferente do beneficiário do boleto. Confira antes de lançar.' },
  DDA_INSTALLMENT_NOT_LINKABLE: { status: 409, message: 'Só parcela a pagar em aberto, de título ativo, recebe o boleto.' },
  DDA_LINK_AMOUNT_MISMATCH: { status: 422, message: 'O valor em aberto da parcela é diferente do valor do boleto. Vincule à parcela certa ou lance o boleto como novo título.' },
  DDA_LINK_SUPPLIER_MISMATCH: { status: 422, message: 'O título é de outro fornecedor (documento diferente do beneficiário do boleto). Vincule ao título do mesmo fornecedor.' },
  DDA_INSTALLMENT_ALREADY_LINKED: { status: 409, message: 'Esta parcela já está ligada a outro boleto do DDA.' },
  DDA_CONFLICT: { status: 409, message: 'O boleto mudou ao mesmo tempo por outra pessoa. Atualize a lista e tente de novo.' },
  PAYMENT_PARTNER_NOT_CONFIGURED: { status: 503, message: DDA_MESSAGES.notConfigured },
} as const;

export type DdaErrorCode = keyof typeof ERRORS;

export class DdaError extends Error {
  readonly statusCode: number;
  readonly expose = true;

  constructor(readonly code: DdaErrorCode, message?: string, readonly details?: Record<string, unknown>) {
    super(message ?? ERRORS[code].message);
    this.name = 'DdaError';
    this.statusCode = ERRORS[code].status;
  }
}

const fail = (code: DdaErrorCode, details?: Record<string, unknown>, message?: string) => new DdaError(code, message, details);

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

export interface DdaContext {
  scope: FinanceScope;
  actorId: string;
  /** Perfil de quem age; `'system'` na rotina do worker. */
  access: EffectiveAccess | 'system';
  /** Grava o evento na trilha na transação de banco recebida (ou direto, em memória). */
  audit: (event: Omit<AuditEvent, 'scope'> & { scope?: AuditEvent['scope'] }, transaction: DatabaseTransaction | undefined) => Promise<void>;
}

export interface DdaBackend<Tx = unknown> {
  readonly repository: DdaRepository<Tx>;
  readonly suppliers: DdaSupplierDirectory<Tx>;
  readonly ledger: FinanceLedgerRepository<Tx>;
  readonly setup: FinanceSetupRepository<Tx>;
  readonly parties: FinancePartyReader<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  savepoint<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** F3-AE: log de eventos contábeis do título lançado (padrão: Postgres na transação do banco, memória no app de teste). */
  events?: AccountingEventSink<Tx>;
}

/** Fonte do DDA da empresa (o parceiro). `null` = sem parceiro configurado (503 "aguardando credencial"). */
export interface DdaPartnerResolver {
  resolve(scope: FinanceScope): Promise<{ key: `parceiro_${string}`; source: { listDdaBoletos(input: { since: string }): Promise<PartnerDdaBoleto[]> } } | null>;
}

export interface DdaSuggestion {
  installmentId: string;
  documentId: string;
  description: string;
  dueDate: string;
  amountCents: number;
  partyId: string;
}

export interface DdaBoletoView extends DdaBoletoRow {
  /** Pode virar conta a pagar ou ser vinculado (linha confere e ainda 'novo'). */
  canLaunch: boolean;
  /** Título aberto do mesmo CNPJ e valor, vencimento ±5 dias (só nos 'novo'). */
  suggestion: DdaSuggestion | null;
}

export interface DdaSyncReport {
  fetched: number;
  created: number;
  existing: number;
  skipped: number;
  paid: number;
}

export interface DdaDecisionResult {
  boleto: DdaBoletoView;
  replayed: boolean;
}

export interface DdaLaunchResult extends DdaDecisionResult {
  documentId: string;
  installmentId: string;
}

export interface DdaLaunchInput {
  categoryId: string;
  costCenterId?: string;
  partyId?: string;
  competenceDate?: string;
  description?: string;
}

/* ------------------------------------------------------------------------------------------------
 * Escopo do perfil (conta e centro de custo)
 * ---------------------------------------------------------------------------------------------- */

type ScopeList = 'all' | ReadonlySet<string>;
const lower = (value: string) => value.toLowerCase();

function scopesOf(access: EffectiveAccess | 'system'): { accounts: ScopeList; centers: ScopeList } {
  if (access === 'system' || access.isOwner === true) return { accounts: 'all', centers: 'all' };
  const list = (value: unknown): ScopeList => (value === 'all' ? 'all'
    : new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').map(lower) : []));
  return { accounts: list(access.scopes?.bankAccountIds), centers: list(access.scopes?.costCenterIds) };
}

const allows = (list: ScopeList, id: string | null) => list === 'all' || (id !== null && list.has(lower(id)));

function visibilityOf(access: EffectiveAccess | 'system'): TitleVisibility {
  const { accounts, centers } = scopesOf(access);
  return { costCenterIds: centers === 'all' ? 'all' : [...centers], bankAccountIds: accounts === 'all' ? 'all' : [...accounts] };
}

/* ------------------------------------------------------------------------------------------------
 * Conferência do boleto (ao guardar)
 * ---------------------------------------------------------------------------------------------- */

/** Documento canônico: só letras e dígitos, maiúsculas (CNPJ alfanumérico e CPF com ou sem máscara). */
export function canonicalDdaDocument(value: string): string {
  return typeof value === 'string' ? value.toUpperCase().replace(/[^0-9A-Z]/gu, '').slice(0, 20) : '';
}

/** Linha conferida, avisos para a tela e se o boleto pode virar conta a pagar. */
export function assessDdaBoleto(item: { linhaDigitavel: string; amountCents: number; dueDate: string; beneficiaryDocument: string }): {
  linha: string; linhaValida: boolean; warning: string | null;
} {
  const digits = normalizeLinhaDigitavel(item.linhaDigitavel).slice(0, 60);
  const warnings: string[] = [];
  const checksum = isValidLinhaDigitavel(digits);
  let launchable = checksum && item.amountCents > 0;
  if (!checksum) {
    warnings.push(DDA_MESSAGES.invalidLine);
  } else {
    const embedded = boletoAmountCents(digits);
    if (embedded !== null && embedded !== item.amountCents) {
      warnings.push(DDA_MESSAGES.amountMismatch(embedded, item.amountCents));
      launchable = false;
    }
    if (item.amountCents <= 0) warnings.push(DDA_MESSAGES.zeroAmount);
    const due = boletoDueDate(digits, item.dueDate);
    if (due !== null && due !== item.dueDate) warnings.push(DDA_MESSAGES.dueMismatch(due, item.dueDate));
  }
  if (!documentKindOf(canonicalDdaDocument(item.beneficiaryDocument))) warnings.push(DDA_MESSAGES.badDocument);
  const warning = warnings.length === 0 ? null : warnings.join(' ').slice(0, 500);
  return { linha: digits, linhaValida: launchable, warning };
}

function shiftDays(day: string, days: number): string {
  const [year, month, dayOfMonth] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, dayOfMonth + days)).toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export class DdaService<Tx = unknown> {
  private readonly now: () => Date;
  /** F3-AE: onde o título lançado do DDA grava o evento contábil. */
  readonly accountingEvents: AccountingEventSink<Tx>;

  constructor(private readonly options: { backend: DdaBackend<Tx>; partner: DdaPartnerResolver; now?: () => Date;
    /** F3-FUSO: fuso de negócio da empresa (worker: o da rodada); padrão America/Sao_Paulo. */
    timeZone?: string; }) {
    this.now = options.now ?? (() => new Date());
    this.accountingEvents = options.backend.events ?? new AutoAccountingEventSink(this.now);
  }

  private get backend(): DdaBackend<Tx> {
    return this.options.backend;
  }

  private get repo(): DdaRepository<Tx> {
    return this.options.backend.repository;
  }

  private today(): string {
    return businessToday(this.now(), this.options.timeZone);
  }

  private async partner(scope: FinanceScope) {
    const resolved = await this.options.partner.resolve(scope);
    if (!resolved) throw fail('PAYMENT_PARTNER_NOT_CONFIGURED');
    return resolved;
  }

  /* ------------------------------------------- sincronizar ------------------------------------ */

  async sync(context: DdaContext): Promise<DdaSyncReport> {
    const { key, source } = await this.partner(context.scope);
    const since = shiftDays(this.today(), -DDA_LOOKBACK_DAYS);
    let items: PartnerDdaBoleto[];
    try {
      items = await source.listDdaBoletos({ since });
    } catch (error) {
      // Parceiro sem DDA na API (Asaas real, K1): mesmo estado "aguardando credencial/fonte", nunca 500.
      if (error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED') throw fail('PAYMENT_PARTNER_NOT_CONFIGURED');
      if (error instanceof PaymentProviderError) (error as PaymentProviderError & { expose: boolean }).expose = true;
      throw error;
    }
    const report: DdaSyncReport = { fetched: items.length, created: 0, existing: 0, skipped: 0, paid: 0 };
    const accepted = items.slice(0, MAX_SYNC_ITEMS);
    report.skipped += items.length - accepted.length;
    return this.backend.transaction(context.scope, async (tx) => {
      const createdIds: string[] = [];
      for (const item of accepted) {
        const row = this.newRow(context, key, item);
        if (!row) {
          report.skipped += 1;
          continue;
        }
        if (await this.repo.insertIfNew(tx, context.scope, row)) {
          report.created += 1;
          createdIds.push(row.id);
        } else {
          report.existing += 1;
        }
      }
      // Ligados cuja parcela foi paga (pelo lote, pela conciliação ou à mão) → 'pago'.
      const linked = await this.repo.listLinkedUnpaid(tx, context.scope, MAX_LINKED_CHECK);
      const installments = linked.length === 0 ? [] : await this.backend.ledger.lockInstallments(tx, context.scope, linked.map((row) => row.installmentId!));
      const paidInstallments = new Set(installments.filter((row) => row.status === 'paga').map((row) => lower(row.id)));
      const paidIds: string[] = [];
      for (const row of linked) {
        if (!row.installmentId || !paidInstallments.has(lower(row.installmentId))) continue;
        const updated = await this.repo.update(tx, context.scope, row.id, row.status, { status: 'pago', updatedBy: context.actorId });
        if (updated) {
          report.paid += 1;
          paidIds.push(row.id);
        }
      }
      await context.audit({ action: 'payment.dda.sync', resource: 'fin_dda_boletos',
        summary: `DDA sincronizado: ${report.created} boleto(s) novo(s), ${report.existing} já conhecido(s), ${report.paid} pago(s)`,
        after: { provider: key, since, fetched: report.fetched, created: report.created, existing: report.existing, skipped: report.skipped, paid: report.paid,
          createdIds: createdIds.slice(0, 50), paidIds: paidIds.slice(0, 50) } }, this.backend.auditTransaction(tx));
      return report;
    });
  }

  /* ------------------------------------------- listar ----------------------------------------- */

  /**
   * F3-FIX11: listar NÃO exige parceiro. Sem parceiro configurado, a lista sai com o que já foi guardado (em geral nada)
   * e `partner: { configured: false, message }` ("Pronto, aguardando credencial"), em vez do 503 — a tela mostra a caixa
   * com o motivo. Buscar no parceiro (`sync`) e lançar continuam exigindo o parceiro.
   */
  async list(context: DdaContext, filter: { status?: DdaStatus; page: number; pageSize: number }): Promise<{
    items: DdaBoletoView[]; total: number; page: number; pageSize: number; partial: boolean; truncated: boolean;
    partner: { configured: boolean; message: string | null };
  }> {
    let configured: boolean;
    try {
      configured = (await this.options.partner.resolve(context.scope)) !== null;
    } catch (error) {
      if (!(error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED')) throw error;
      configured = false;
    }
    const partner = { configured, message: configured ? null : DDA_MESSAGES.notConfigured };
    return { ...(await this.listStored(context, filter)), partner };
  }

  private async listStored(context: DdaContext, filter: { status?: DdaStatus; page: number; pageSize: number }): Promise<{
    items: DdaBoletoView[]; total: number; page: number; pageSize: number; partial: boolean; truncated: boolean;
  }> {
    const { centers, accounts } = scopesOf(context.access);
    const restricted = centers !== 'all' || accounts !== 'all';
    return this.backend.transaction(context.scope, async (tx) => {
      if (!restricted) {
        const list = await this.repo.list(tx, context.scope, filter);
        return { items: await this.views(tx, context, list.items), total: list.total, page: filter.page, pageSize: filter.pageSize, partial: false, truncated: false };
      }
      // F3-FIX5: com escopo restrito, filtra ANTES de contar e paginar (o total não revela boleto fora do escopo e
      // a página vem cheia). Percorre em blocos até DDA_SCOPED_SCAN_MAX boletos da empresa.
      // F3-FIX7b (14): parou no teto com mais por ler → `truncated: true` (a tela avisa "há mais: filtre pela
      // situação") em vez de cortar em silêncio; o `total` é só o que foi lido.
      const visible: DdaBoletoRow[] = [];
      let truncated = false;
      for (let page = 1; ; page += 1) {
        if ((page - 1) * DDA_SCOPED_SCAN_PAGE >= DDA_SCOPED_SCAN_MAX) {
          truncated = true;
          break;
        }
        const chunk = await this.repo.list(tx, context.scope, { ...(filter.status ? { status: filter.status } : {}), page, pageSize: DDA_SCOPED_SCAN_PAGE });
        const shown = await this.visibleInstallments(tx, context, chunk.items.flatMap((row) => row.installmentId ?? []));
        visible.push(...chunk.items.filter((row) => !row.installmentId || shown.has(lower(row.installmentId))));
        if (chunk.items.length < DDA_SCOPED_SCAN_PAGE || page * DDA_SCOPED_SCAN_PAGE >= chunk.total) break;
      }
      const slice = visible.slice((filter.page - 1) * filter.pageSize, filter.page * filter.pageSize);
      return { items: await this.views(tx, context, slice), total: visible.length, page: filter.page, pageSize: filter.pageSize, partial: true, truncated };
    });
  }

  /* ------------------------------------------- decidir ---------------------------------------- */

  async launch(context: DdaContext, id: string, input: DdaLaunchInput): Promise<DdaLaunchResult> {
    const categoryId = requireUuid(input?.categoryId, 'Categoria');
    const costCenterId = input.costCenterId === undefined || input.costCenterId === null ? undefined : requireUuid(input.costCenterId, 'Centro de custo');
    const partyId = input.partyId === undefined || input.partyId === null ? undefined : requireUuid(input.partyId, 'Fornecedor');
    const competenceDate = input.competenceDate === undefined ? undefined : requireDate(input.competenceDate, 'Competência');
    const description = input.description === undefined ? undefined : requireText(input.description, 'Descrição', 250);
    return this.backend.transaction(context.scope, async (tx) => {
      const row = await this.lockedRow(tx, context, id);
      if (row.status === 'lancado') return this.replayLaunch(tx, context, row, { categoryId, costCenterId, partyId });
      if (row.status !== 'novo') throw fail('DDA_ALREADY_DECIDED');
      if (!row.linhaValida) throw fail('DDA_LINHA_INVALIDA', { warning: row.warning });

      const supplier = await this.supplierFor(tx, context, row, partyId);
      const ledger = this.ledgerService(context);
      const actor: FinanceActor = { actorId: context.actorId, access: context.access, via: 'api', ...(competenceDate === undefined ? { lateFacts: 'data_aberta' as const } : {}) };
      const document = await ledger.createDocument(tx, actor, context.scope, {
        direction: 'pagar', partyId: supplier.id, description: description ?? `Boleto DDA — ${row.beneficiaryName}`.slice(0, 250),
        competenceDate: competenceDate ?? row.dueDate, origin: 'dda', originRef: `dda:${row.id}`, ownerId: context.actorId,
        allocations: [{ categoryId, ...(costCenterId ? { costCenterId } : {}), amountCents: row.amountCents }],
        installments: [{ dueDate: row.dueDate, amountCents: row.amountCents }], paymentMethod: 'boleto',
        notes: `Boleto do DDA (${row.provider}, ${row.providerBoletoId}). Linha digitável: ${row.linhaDigitavel}`.slice(0, 2000),
        idempotencyKey: `dda:${row.id}`,
      });
      const installmentId = document.installments[0]!.id;
      const updated = await this.decide(tx, context, row, { status: 'lancado', installmentId, partyId: supplier.id, decidedBy: context.actorId });
      if (!updated) return this.replayLaunch(tx, context, (await this.repo.find(tx, context.scope, row.id))!, { categoryId, costCenterId, partyId });
      await this.audit(context, tx, { action: 'payment.dda.launch', resource: 'fin_dda_boletos', recordId: row.id,
        summary: `Boleto do DDA lançado como conta a pagar: ${row.beneficiaryName} — ${brl(row.amountCents)}`.slice(0, 500),
        before: { status: row.status },
        after: { status: 'lancado', documentId: document.document.id, installmentId, partyId: supplier.id, supplierCreated: supplier.created,
          categoryId, costCenterId: costCenterId ?? null, amountCents: row.amountCents, dueDate: row.dueDate } });
      return { boleto: this.view(updated), replayed: false, documentId: document.document.id, installmentId };
    });
  }

  async link(context: DdaContext, id: string, input: { installmentId: string }): Promise<DdaDecisionResult> {
    const installmentId = lower(requireUuid(input?.installmentId, 'Parcela'));
    return this.backend.transaction(context.scope, async (tx) => {
      const row = await this.lockedRow(tx, context, id);
      if (row.status === 'vinculado' && row.installmentId === installmentId) return { boleto: this.view(row), replayed: true };
      if (row.status !== 'novo') throw fail('DDA_ALREADY_DECIDED');
      if (!row.linhaValida) throw fail('DDA_LINHA_INVALIDA', { warning: row.warning });

      const { installment, aggregate } = await this.visiblePayable(tx, context, installmentId);
      if (aggregate.document.direction !== 'pagar' || aggregate.document.status !== 'ativo' || !['aberta', 'parcial'].includes(installment.status)) {
        throw fail('DDA_INSTALLMENT_NOT_LINKABLE');
      }
      if (installment.amountCents - installment.paidCents !== row.amountCents) {
        throw fail('DDA_LINK_AMOUNT_MISMATCH', { installmentOpenCents: installment.amountCents - installment.paidCents, boletoCents: row.amountCents });
      }
      const party = aggregate.document.partyId ? await this.backend.suppliers.findById(tx, context.scope, aggregate.document.partyId) : null;
      if (!party || !party.document || canonicalDdaDocument(party.document) !== row.beneficiaryDocument) throw fail('DDA_LINK_SUPPLIER_MISMATCH');
      const other = await this.repo.findByInstallment(tx, context.scope, installmentId);
      if (other && other.id !== row.id) throw fail('DDA_INSTALLMENT_ALREADY_LINKED');

      const updated = await this.decide(tx, context, row, { status: 'vinculado', installmentId, partyId: party.id, decidedBy: context.actorId });
      if (!updated) {
        const current = (await this.repo.find(tx, context.scope, row.id))!;
        if (current.status === 'vinculado' && current.installmentId === installmentId) return { boleto: this.view(current), replayed: true };
        throw fail('DDA_ALREADY_DECIDED');
      }
      await this.audit(context, tx, { action: 'payment.dda.link', resource: 'fin_dda_boletos', recordId: row.id,
        summary: `Boleto do DDA vinculado ao título já lançado: ${row.beneficiaryName} — ${brl(row.amountCents)}`.slice(0, 500),
        before: { status: row.status },
        after: { status: 'vinculado', installmentId, documentId: aggregate.document.id, partyId: party.id, amountCents: row.amountCents } });
      return { boleto: this.view(updated), replayed: false };
    });
  }

  async ignore(context: DdaContext, id: string, input: { reason: string }): Promise<DdaDecisionResult> {
    const reason = requireText(input?.reason, 'Motivo', 500, 3);
    return this.backend.transaction(context.scope, async (tx) => {
      const row = await this.lockedRow(tx, context, id);
      if (row.status === 'ignorado' && row.ignoreReason === reason) return { boleto: this.view(row), replayed: true };
      if (row.status !== 'novo') throw fail('DDA_ALREADY_DECIDED');
      const updated = await this.decide(tx, context, row, { status: 'ignorado', ignoreReason: reason, decidedBy: context.actorId });
      if (!updated) throw fail('DDA_ALREADY_DECIDED');
      await this.audit(context, tx, { action: 'payment.dda.ignore', resource: 'fin_dda_boletos', recordId: row.id,
        summary: `Boleto do DDA ignorado: ${row.beneficiaryName} — ${reason}`.slice(0, 500),
        before: { status: row.status }, after: { status: 'ignorado', reason, amountCents: row.amountCents } });
      return { boleto: this.view(updated), replayed: false };
    });
  }

  /* =========================================== internos ======================================= */

  private newRow(context: DdaContext, provider: `parceiro_${string}`, item: PartnerDdaBoleto): NewDdaBoleto | null {
    if (!item || typeof item.providerBoletoId !== 'string' || item.providerBoletoId.length === 0 || item.providerBoletoId.length > 255) return null;
    if (typeof item.amountCents !== 'number' || !Number.isSafeInteger(item.amountCents) || item.amountCents < 0) return null;
    if (!isValidIsoDate(item.dueDate)) return null;
    const document = canonicalDdaDocument(item.beneficiaryDocument);
    const name = (typeof item.beneficiaryName === 'string' ? item.beneficiaryName.trim() : '').slice(0, 200) || 'Beneficiário sem nome';
    const assessed = assessDdaBoleto({ linhaDigitavel: item.linhaDigitavel, amountCents: item.amountCents, dueDate: item.dueDate, beneficiaryDocument: document });
    return {
      id: deterministicUuid(ID_INFO.boleto, [context.scope.tenantId, context.scope.companyId, provider, item.providerBoletoId]),
      provider, providerBoletoId: item.providerBoletoId, beneficiaryName: name, beneficiaryDocument: document, amountCents: item.amountCents,
      dueDate: item.dueDate, linhaDigitavel: assessed.linha, linhaValida: assessed.linhaValida, warning: assessed.warning, createdBy: context.actorId,
    };
  }

  private async lockedRow(tx: Tx, context: DdaContext, id: string): Promise<DdaBoletoRow> {
    const row = typeof id === 'string' ? await this.repo.find(tx, context.scope, id, { lock: true }) : null;
    if (!row) throw fail('DDA_BOLETO_NOT_FOUND');
    if (row.installmentId && !(await this.visibleInstallments(tx, context, [row.installmentId])).has(lower(row.installmentId))) throw fail('DDA_BOLETO_NOT_FOUND');
    return row;
  }

  private async decide(tx: Tx, context: DdaContext, row: DdaBoletoRow, patch: Parameters<DdaRepository<Tx>['update']>[4]): Promise<DdaBoletoRow | null> {
    try {
      return await this.repo.update(tx, context.scope, row.id, 'novo', patch);
    } catch (error) {
      if (error instanceof DdaRepositoryError && error.code === 'installment_conflict') throw fail('DDA_INSTALLMENT_ALREADY_LINKED');
      throw error;
    }
  }

  /** Repetição do lançamento: mesmo título se a categoria/centro/fornecedor pedidos são os do título; senão 409. */
  private async replayLaunch(tx: Tx, context: DdaContext, row: DdaBoletoRow, input: { categoryId: string; costCenterId?: string | undefined; partyId?: string | undefined }): Promise<DdaLaunchResult> {
    if (row.status !== 'lancado' || !row.installmentId) throw fail('DDA_ALREADY_DECIDED');
    // FIX-F6-RISCO: só leitura. Com o boleto travado, travar a parcela aqui cruzava com a sincronização (parcela → boleto).
    const installment = (await this.backend.ledger.readInstallments(tx, context.scope, [row.installmentId]))[0];
    const aggregate = installment ? await this.backend.ledger.findDocument(tx, context.scope, installment.documentId) : null;
    const allocation = aggregate?.allocations.length === 1 ? aggregate.allocations[0] : undefined;
    const same = allocation !== undefined && lower(allocation.categoryId) === lower(input.categoryId)
      && (allocation.costCenterId ?? null) === (input.costCenterId ? lower(input.costCenterId) : null)
      && (input.partyId === undefined || lower(input.partyId) === aggregate!.document.partyId);
    if (!same) throw fail('DDA_ALREADY_DECIDED');
    return { boleto: this.view(row), replayed: true, documentId: aggregate!.document.id, installmentId: row.installmentId };
  }

  /** Fornecedor do título: o escolhido (mesmo documento), o achado pelo documento ou um novo. */
  private async supplierFor(tx: Tx, context: DdaContext, row: DdaBoletoRow, partyId: string | undefined): Promise<DdaSupplier & { created: boolean }> {
    const suppliers = this.backend.suppliers;
    if (partyId) {
      const chosen = await suppliers.findById(tx, context.scope, partyId);
      if (!chosen || (context.access !== 'system' && !partyReach(context.actorId, context.access, context.scope)(chosen))) throw fail('DDA_PARTY_NOT_FOUND');
      if (chosen.document && row.beneficiaryDocument && canonicalDdaDocument(chosen.document) !== row.beneficiaryDocument) throw fail('DDA_SUPPLIER_MISMATCH');
      return { id: chosen.id, name: chosen.name, document: chosen.document, created: false };
    }
    if (!documentKindOf(row.beneficiaryDocument)) throw fail('DDA_BENEFICIARY_DOCUMENT_INVALID');
    const found = await suppliers.findByDocument(tx, context.scope, row.beneficiaryDocument);
    if (found) return { ...found, created: false };
    const id = deterministicUuid(ID_INFO.supplier, [context.scope.tenantId, context.scope.companyId, row.beneficiaryDocument]);
    let created: DdaSupplier;
    try {
      created = await this.backend.savepoint(tx, (inner) => suppliers.create(inner, context.scope, { id, name: row.beneficiaryName, document: row.beneficiaryDocument }, context.actorId));
    } catch (error) {
      // Corrida: outra decisão criou o mesmo fornecedor primeiro → usa o dela (sem trilha de criação).
      const winner = await suppliers.findByDocument(tx, context.scope, row.beneficiaryDocument);
      if (winner) return { ...winner, created: false };
      throw error;
    }
    await this.audit(context, tx, { action: 'party.create', resource: 'parties', recordId: created.id,
      summary: `Cadastro criado (fornecedor): ${created.name} — boleto do DDA`.slice(0, 500),
      after: { name: created.name, roles: ['supplier'], kind: documentKindOf(row.beneficiaryDocument) === 'cpf' ? 'pf' : 'pj', via: 'dda' } });
    return { ...created, created: true };
  }

  private async visiblePayable(tx: Tx, context: DdaContext, installmentId: string): Promise<{ installment: InstallmentRow; aggregate: DocumentAggregate }> {
    const installment = (await this.backend.ledger.lockInstallments(tx, context.scope, [installmentId]))[0];
    const aggregate = installment ? await this.backend.ledger.findDocument(tx, context.scope, installment.documentId) : null;
    if (!installment || !aggregate || !this.visible(context, installment, aggregate)) throw fail('FINANCE_INSTALLMENT_NOT_FOUND');
    return { installment, aggregate };
  }

  private visible(context: DdaContext, installment: InstallmentRow, aggregate: DocumentAggregate): boolean {
    const { accounts, centers } = scopesOf(context.access);
    if (!aggregate.allocations.every((allocation) => allows(centers, allocation.costCenterId))) return false;
    return installment.expectedBankAccountId === null || allows(accounts, installment.expectedBankAccountId);
  }

  /** Das parcelas pedidas, as que a pessoa vê (centro e conta), em minúsculas. */
  private async visibleInstallments(tx: Tx, context: DdaContext, installmentIds: readonly string[]): Promise<Set<string>> {
    const { accounts, centers } = scopesOf(context.access);
    if (accounts === 'all' && centers === 'all') return new Set(installmentIds.map(lower));
    const installments = await this.backend.ledger.readInstallments(tx, context.scope, [...installmentIds]);
    const documents = await this.backend.ledger.findDocuments(tx, context.scope, installments.map((installment) => installment.documentId));
    return new Set(installments.filter((installment) => {
      const aggregate = documents.get(lower(installment.documentId));
      return aggregate !== undefined && this.visible(context, installment, aggregate);
    }).map((installment) => lower(installment.id)));
  }

  /**
   * Para cada boleto novo, o título aberto do mesmo fornecedor (documento) e valor, vencimento ±5 dias, sem outro boleto ligado. A
   * página inteira lê junto: o número de consultas não depende de quantos boletos vieram.
   */
  private async suggestions(tx: Tx, context: DdaContext, rows: readonly DdaBoletoRow[]): Promise<Map<string, DdaSuggestion>> {
    const found = new Map<string, DdaSuggestion>();
    const open = rows.filter((row) => row.status === 'novo' && row.linhaValida && documentKindOf(row.beneficiaryDocument));
    const suppliers = await this.backend.suppliers.findByDocuments(tx, context.scope, open.map((row) => row.beneficiaryDocument));
    if (suppliers.size === 0) return found;
    const wanted = open.filter((row) => suppliers.has(row.beneficiaryDocument));
    const dueDates = wanted.map((row) => row.dueDate).sort();
    const titles: TitleRow[] = [];
    for (let page = 1; ; page += 1) {
      const list = await this.backend.ledger.listTitles(tx, context.scope, {
        direction: 'pagar', status: 'aberta', partyIds: [...new Set([...suppliers.values()].map((supplier) => supplier.id))],
        openCents: [...new Set(wanted.map((row) => row.amountCents))], dueFrom: shiftDays(dueDates[0]!, -DDA_SUGGESTION_DAYS),
        dueTo: shiftDays(dueDates[dueDates.length - 1]!, DDA_SUGGESTION_DAYS), today: this.today(), page, pageSize: MAX_TITLES_PAGE_SIZE,
      }, visibilityOf(context.access));
      titles.push(...list.items);
      if (list.items.length < MAX_TITLES_PAGE_SIZE || titles.length >= list.total) break;
    }
    const linked = await this.repo.linkedInstallments(tx, context.scope, titles.map((title) => title.installmentId));
    const free = titles.filter((title) => title.documentStatus === 'ativo' && !linked.has(lower(title.installmentId)));
    for (const row of wanted) {
      const supplier = suppliers.get(row.beneficiaryDocument)!;
      const [best] = free.filter((title) => title.partyId === supplier.id && title.openCents === row.amountCents && distance(title.dueDate, row.dueDate) <= DDA_SUGGESTION_DAYS * 86_400_000)
        .sort((a, b) => distance(a.dueDate, row.dueDate) - distance(b.dueDate, row.dueDate) || a.installmentId.localeCompare(b.installmentId));
      if (best) {
        found.set(row.id, { installmentId: best.installmentId, documentId: best.documentId, description: best.description, dueDate: best.dueDate,
          amountCents: best.openCents, partyId: supplier.id });
      }
    }
    return found;
  }

  /** A página da lista, com a sugestão de vínculo de cada boleto. */
  private async views(tx: Tx, context: DdaContext, rows: readonly DdaBoletoRow[]): Promise<DdaBoletoView[]> {
    const suggestions = await this.suggestions(tx, context, rows);
    return rows.map((row) => ({ ...this.view(row), suggestion: suggestions.get(row.id) ?? null }));
  }

  private view(row: DdaBoletoRow): DdaBoletoView {
    return { ...row, canLaunch: row.status === 'novo' && row.linhaValida, suggestion: null };
  }

  private ledgerService(context: DdaContext): FinanceLedgerService<Tx> {
    return new FinanceLedgerService<Tx>({
      ledger: this.backend.ledger, setup: this.backend.setup, parties: this.backend.parties,
      savepoint: (inner, work) => this.backend.savepoint(inner, work),
      // O título grava a própria trilha (finance.document.create) na transação da decisão.
      audit: (event, inner) => context.audit(event, this.backend.auditTransaction(inner)),
      events: this.accountingEvents,
      now: this.now,
    });
  }

  private async audit(context: DdaContext, tx: Tx, event: Omit<AuditEvent, 'scope'>): Promise<void> {
    await context.audit(event, this.backend.auditTransaction(tx));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Auxiliares
 * ---------------------------------------------------------------------------------------------- */

function distance(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function requireUuid(value: unknown, label: string): string {
  if (typeof value !== 'string' || !UUID.test(value)) throw fail('DDA_INPUT_INVALID', { field: label }, `${label}: identificador inválido.`);
  return value;
}

function requireDate(value: unknown, label: string): string {
  if (!isValidIsoDate(value)) throw fail('DDA_INPUT_INVALID', { field: label }, `${label}: use uma data válida (AAAA-MM-DD).`);
  return value;
}

function requireText(value: unknown, label: string, max: number, min = 1): string {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) {
    throw fail('DDA_INPUT_INVALID', { field: label }, `${label}: informe um texto de ${min} a ${max} caracteres.`);
  }
  return value.trim();
}

/* ------------------------------------------------------------------------------------------------
 * Parceiro do DDA
 * ---------------------------------------------------------------------------------------------- */

/**
 * PAYMENT_BATCH_PROVIDER (none | simulador | asaas) + chave da subconta da empresa — o DDA anda com os
 * pagamentos em lote (mesmo recurso de acesso). Sem nada → `null` (503 "Pronto, aguardando credencial").
 * Asaas real não tem DDA na API (K1 F10): a sincronização responde o mesmo 503 até a fonte do Polp entrar.
 */
export function createDdaPartnerResolver(options: { env: PartnerEnv; connections: PaymentConnections }): DdaPartnerResolver {
  return {
    async resolve(scope) {
      const credential = await options.connections.partner(scope);
      const provider = createPartnerPaymentProvider(options.env, credential, 'batch');
      return provider ? { key: `parceiro_${PARTNER_ID}`, source: provider } : null;
    },
  };
}
