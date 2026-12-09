import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { AutoAccountingEventSink, buildAccountingEvent, competenceOf } from '../../accounting-events/index.js';
import { InMemoryFinanceSetupRepository } from './in-memory-setup.repository.js';
import { DrizzleFinanceSetupRepository, FinanceSetupError, isUuid, translateFinanceSetupError } from './setup.repository.js';

import type { AccountingEventSink } from '../../accounting-events/index.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type {
  BankAccountInput,
  CategoryInput,
  CostCenterInput,
  FinanceBankAccount,
  FinanceCategory,
  FinanceCostCenter,
  FinanceScope,
  FinanceSettings,
  FinanceSettingsPatch,
  FinanceSetupRepository,
} from './setup.repository.js';
import type { CategoryKind } from './setup.schema.js';

/**
 * F3-B4: regras da API dos cadastros financeiros que não dependem de HTTP (categorias, centros de
 * custo, contas bancárias e configurações). Quem pode o quê e o escopo do perfil são decididos na
 * rota (`plugins/finance-setup.ts`), que passa aqui o que a pessoa enxerga.
 *
 * - Toda escrita roda numa transação da empresa (`withTenantScope`), com o evento da trilha na MESMA
 *   transação: se a trilha falhar, nada fica gravado.
 * - As regras do cadastro (árvore de categorias, nomes únicos, conta padrão, juros e multa) são do
 *   repositório da B1 e voltam como `FinanceSetupError` (códigos estáveis); as recusas do banco passam
 *   por `translateFinanceSetupError`.
 * - Criação idempotente: a `idempotencyKey` vira o id (HKDF de empresa + pessoa + tipo + chave);
 *   repetir devolve o mesmo registro (200) e dois pedidos ao mesmo tempo esbarram na chave primária.
 * - Conta bancária: saldo = saldo inicial + Σ lançamentos de caixa do razão (B2). Desativar conta com
 *   saldo diferente de zero → 409 `BANK_ACCOUNT_HAS_BALANCE`; mudar a abertura para depois do primeiro
 *   lançamento de caixa → 409 `BANK_ACCOUNT_OPENING_AFTER_ENTRIES` (o banco também recusa lançamento
 *   antes da abertura, `DZ23_FIN_BEFORE_OPENING`).
 */

/* ------------------------------------------------------------------------------------------------
 * Erros próprios da API (os do cadastro são os `FinanceSetupError` da B1)
 * ---------------------------------------------------------------------------------------------- */

export type FinanceSetupApiErrorCode = 'BANK_ACCOUNT_HAS_BALANCE' | 'BANK_ACCOUNT_OPENING_AFTER_ENTRIES' | 'FINANCE_SETUP_PATCH_EMPTY';

const API_ERRORS: Record<FinanceSetupApiErrorCode, { status: number; message: string }> = {
  BANK_ACCOUNT_HAS_BALANCE: {
    status: 409,
    message: 'Esta conta ainda tem saldo. Transfira o saldo para outra conta (ou lance o ajuste) antes de desativar.',
  },
  BANK_ACCOUNT_OPENING_AFTER_ENTRIES: {
    status: 409,
    message: 'Já há movimentação nesta conta antes da nova data de abertura. Escolha uma data de abertura igual ou anterior ao primeiro lançamento.',
  },
  FINANCE_SETUP_PATCH_EMPTY: { status: 400, message: 'Nada para alterar: envie ao menos um campo.' },
};

export class FinanceSetupApiError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FinanceSetupApiErrorCode, readonly details?: Record<string, unknown>) {
    super(API_ERRORS[code].message);
    this.name = 'FinanceSetupApiError';
    this.statusCode = API_ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Razão visto pelas contas (B2 grava; aqui só se lê)
 * ---------------------------------------------------------------------------------------------- */

export type BankAccountCashSummary = {
  /** Σ dos lançamentos de caixa da conta (entrada +, saída −), em centavos. */
  movementCents: number;
  /** Data (AAAA-MM-DD) do primeiro lançamento de caixa da conta, ou `null` sem lançamento. */
  firstEntryDate: string | null;
};

export interface BankAccountLedgerProbe<Tx> {
  cashSummary(tx: Tx, scope: FinanceScope, accountId: string): Promise<BankAccountCashSummary>;
}

/**
 * Postgres: lê `public.fin_ledger_entries` (B2, mesma onda) quando a tabela existe; antes dela não
 * há lançamento nenhum (saldo = saldo inicial). Só linhas de caixa da conta, na empresa da sessão.
 */
export class PostgresBankAccountLedgerProbe implements BankAccountLedgerProbe<DatabaseTransaction> {
  async cashSummary(tx: DatabaseTransaction, scope: FinanceScope, accountId: string): Promise<BankAccountCashSummary> {
    const table = await tx.execute(sql`SELECT pg_catalog.to_regclass('public.fin_ledger_entries') IS NOT NULL AS present`);
    if (!(table.rows[0] as { present?: boolean } | undefined)?.present) return { movementCents: 0, firstEntryDate: null };
    const result = await tx.execute(sql`
      SELECT COALESCE(SUM(entry.amount_cents), 0)::text AS movement, MIN(entry.entry_date)::text AS first_date
        FROM public.fin_ledger_entries AS entry
       WHERE entry.tenant_id = ${scope.tenantId} AND entry.company_id = ${scope.companyId}
         AND entry.basis = 'caixa' AND entry.bank_account_id = ${accountId}::uuid
    `);
    const row = result.rows[0] as { movement: string; first_date: string | null } | undefined;
    const movementCents = Number(row?.movement ?? '0');
    if (!Number.isSafeInteger(movementCents)) throw new Error('FINANCE_LEDGER_BALANCE_OUT_OF_RANGE');
    return { movementCents, firstEntryDate: row?.first_date ?? null };
  }
}

/** Memória (app de teste): lançamentos de caixa semeados pelo teste. */
export class InMemoryBankAccountLedger implements BankAccountLedgerProbe<unknown> {
  private readonly entries: Array<FinanceScope & { accountId: string; entryDate: string; amountCents: number }> = [];

  addCashEntry(scope: FinanceScope, accountId: string, entryDate: string, amountCents: number): void {
    this.entries.push({ ...scope, accountId, entryDate, amountCents });
  }

  async cashSummary(_tx: unknown, scope: FinanceScope, accountId: string): Promise<BankAccountCashSummary> {
    const mine = this.entries.filter((entry) => entry.tenantId === scope.tenantId && entry.companyId === scope.companyId && entry.accountId === accountId);
    return {
      movementCents: mine.reduce((sum, entry) => sum + entry.amountCents, 0),
      firstEntryDate: mine.map((entry) => entry.entryDate).sort()[0] ?? null,
    };
  }
}

/* ------------------------------------------------------------------------------------------------
 * Armazenamento (Postgres ou memória)
 * ---------------------------------------------------------------------------------------------- */

export interface FinanceSetupBackend<Tx = unknown> {
  readonly repository: FinanceSetupRepository<Tx>;
  readonly ledger: BankAccountLedgerProbe<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** F3-AE: log de eventos contábeis (saldo inicial). Padrão: Postgres na transação do banco, memória no app de teste. */
  events?: AccountingEventSink<Tx>;
}

/** Id do registro que está sendo criado (idempotência): os repositórios da B1 pedem o id a esta função. */
const creatingId = new AsyncLocalStorage<string>();
const scopedNewId = (): string => creatingId.getStore() ?? randomUUID();

export function postgresFinanceSetupBackend(database: DatabaseService): FinanceSetupBackend<DatabaseTransaction> {
  return {
    repository: new DrizzleFinanceSetupRepository(scopedNewId),
    ledger: new PostgresBankAccountLedgerProbe(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryFinanceSetupBackend = FinanceSetupBackend<unknown> & {
  readonly memory: { repository: InMemoryFinanceSetupRepository; ledger: InMemoryBankAccountLedger };
};

export function inMemoryFinanceSetupBackend(options: { now?: () => Date } = {}): InMemoryFinanceSetupBackend {
  const repository = new InMemoryFinanceSetupRepository({ ...(options.now ? { now: options.now } : {}), newId: scopedNewId });
  const ledger = new InMemoryBankAccountLedger();
  return {
    repository,
    ledger,
    transaction: async (_scope, work) => work(undefined),
    auditTransaction: () => undefined,
    memory: { repository, ledger },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export type FinanceSetupAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export type FinanceSetupContext = { scope: FinanceScope; actorId: string; audit: FinanceSetupAuditWriter };

/** O que a pessoa enxerga: `'all'` ou a lista de ids do escopo do perfil (fora dela → 404). */
export type ScopeVisibility = 'all' | readonly string[];

export type CategoryCreate = Omit<CategoryInput, 'id' | 'active'>;
export type CategoryPatch = Omit<CategoryInput, 'id'>;
export type CostCenterCreate = Omit<CostCenterInput, 'id' | 'active'>;
export type CostCenterPatch = Omit<CostCenterInput, 'id'>;
export type BankAccountCreate = Omit<BankAccountInput, 'id' | 'active'>;
export type BankAccountPatch = Omit<BankAccountInput, 'id'>;

type Created<T> = { record: T; replayed: boolean };
type Kind = 'category' | 'cost_center' | 'bank_account';

const ID_INFO = 'dz23:f3:finance-setup-create:v1';

/** Id do cadastro criado com a chave: mesma empresa + pessoa + tipo + chave → mesmo id. */
export function idempotentFinanceSetupId(scope: FinanceScope, actorId: string, kind: Kind, idempotencyKey: string): string {
  return deterministicUuid(ID_INFO, [kind, scope.tenantId, scope.companyId, actorId, idempotencyKey]);
}

const visible = (visibility: ScopeVisibility, id: string) => visibility === 'all' || visibility.includes(id);
const normalizedId = (id: string) => id.toLowerCase();

function categoryAudit(category: FinanceCategory): Record<string, unknown> {
  return { name: category.name, parentId: category.parentId, kind: category.kind, dreGroup: category.dreGroup, systemKey: category.systemKey,
    active: category.active, position: category.position };
}

function costCenterAudit(center: FinanceCostCenter): Record<string, unknown> {
  return { name: center.name, code: center.code, active: center.active };
}

/** Sem agência e número da conta na trilha (dado bancário fica só no cadastro). */
function bankAccountAudit(account: FinanceBankAccount): Record<string, unknown> {
  return { name: account.name, kind: account.kind, bankCode: account.bankCode, openingBalanceCents: account.openingBalanceCents,
    openingDate: account.openingDate, isDefault: account.isDefault, active: account.active };
}

function settingsAudit(settings: FinanceSettings): Record<string, unknown> {
  return { defaultFineBp: settings.defaultFineBp, defaultInterestMonthlyBp: settings.defaultInterestMonthlyBp, posCashAccountId: settings.posCashAccountId,
    posCardAccountId: settings.posCardAccountId, chargesAccountId: settings.chargesAccountId, paymentBatchAccountId: settings.paymentBatchAccountId };
}

function assertPatch(patch: object): void {
  if (Object.values(patch).every((value) => value === undefined)) throw new FinanceSetupApiError('FINANCE_SETUP_PATCH_EMPTY');
}

const OPENING_BALANCE_FACT_INFO = 'dz23:acc-fact-opening-balance:v1';

export class FinanceSetupService<Tx = unknown> {
  /** F3-AE: onde o saldo inicial definido ou alterado grava o evento contábil. */
  readonly accountingEvents: AccountingEventSink<Tx>;

  constructor(private readonly backend: FinanceSetupBackend<Tx>) {
    this.accountingEvents = backend.events ?? new AutoAccountingEventSink();
  }

  /* ---------------------------------------- categorias ---------------------------------------- */

  listCategories(scope: FinanceScope, filter: { kind?: CategoryKind; active?: boolean } = {}): Promise<FinanceCategory[]> {
    return this.read(scope, (tx) => this.backend.repository.listCategories(tx, scope, filter));
  }

  getCategory(scope: FinanceScope, id: string): Promise<FinanceCategory> {
    return this.read(scope, (tx) => this.findCategory(tx, scope, id));
  }

  async createCategory(context: FinanceSetupContext, idempotencyKey: string, input: CategoryCreate): Promise<Created<FinanceCategory>> {
    const id = idempotentFinanceSetupId(context.scope, context.actorId, 'category', idempotencyKey);
    return this.createOnce(context.scope, id, (tx) => this.optionalCategory(tx, context.scope, id), (tx) => this.write(context, tx, async () => {
      let values: CategoryInput = { ...input };
      if (input.parentId && (input.kind === undefined || input.dreGroup === undefined)) {
        // Filha sem tipo/grupo herda os da categoria-mãe.
        const parent = await this.optionalCategory(tx, context.scope, input.parentId);
        if (!parent) throw new FinanceSetupError('FINANCE_CATEGORY_PARENT_NOT_FOUND');
        values = { ...values, kind: input.kind ?? parent.kind, dreGroup: input.dreGroup ?? parent.dreGroup };
      }
      const created = await creatingId.run(id, () => this.backend.repository.saveCategory(tx, context.scope, values, context.actorId));
      return { result: created, event: { action: 'finance.category.create', resource: 'fin_categories', recordId: created.id,
        summary: `Categoria financeira criada: ${created.name}`, after: categoryAudit(created) } };
    }));
  }

  updateCategory(context: FinanceSetupContext, id: string, patch: CategoryPatch): Promise<FinanceCategory> {
    assertPatch(patch);
    return this.transaction(context, async (tx) => {
      const before = await this.findCategory(tx, context.scope, id);
      const after = await this.backend.repository.saveCategory(tx, context.scope, { ...patch, id: before.id }, context.actorId);
      return { result: after, event: { action: 'finance.category.update', resource: 'fin_categories', recordId: after.id,
        summary: `Categoria financeira alterada: ${after.name}`, before: categoryAudit(before), after: categoryAudit(after) } };
    });
  }

  deactivateCategory(context: FinanceSetupContext, id: string): Promise<FinanceCategory> {
    return this.transaction(context, async (tx) => {
      const before = await this.findCategory(tx, context.scope, id);
      const after = await this.backend.repository.saveCategory(tx, context.scope, { id: before.id, active: false }, context.actorId);
      return { result: after, event: { action: 'finance.category.deactivate', resource: 'fin_categories', recordId: after.id,
        summary: `Categoria financeira desativada: ${after.name}`, before: categoryAudit(before), after: categoryAudit(after) } };
    });
  }

  /* ---------------------------------------- centros de custo ---------------------------------- */

  listCostCenters(scope: FinanceScope, visibility: ScopeVisibility, filter: { active?: boolean } = {}): Promise<FinanceCostCenter[]> {
    return this.read(scope, async (tx) => (await this.backend.repository.listCostCenters(tx, scope, filter)).filter((center) => visible(visibility, center.id)));
  }

  getCostCenter(scope: FinanceScope, visibility: ScopeVisibility, id: string): Promise<FinanceCostCenter> {
    return this.read(scope, (tx) => this.findCostCenter(tx, scope, visibility, id));
  }

  async createCostCenter(context: FinanceSetupContext, idempotencyKey: string, input: CostCenterCreate): Promise<Created<FinanceCostCenter>> {
    const id = idempotentFinanceSetupId(context.scope, context.actorId, 'cost_center', idempotencyKey);
    return this.createOnce(context.scope, id, (tx) => this.optionalCostCenter(tx, context.scope, id), (tx) => this.write(context, tx, async () => {
      const created = await creatingId.run(id, () => this.backend.repository.saveCostCenter(tx, context.scope, { ...input }, context.actorId));
      return { result: created, event: { action: 'finance.cost_center.create', resource: 'fin_cost_centers', recordId: created.id,
        summary: `Centro de custo criado: ${created.name}`, after: costCenterAudit(created) } };
    }));
  }

  updateCostCenter(context: FinanceSetupContext, visibility: ScopeVisibility, id: string, patch: CostCenterPatch): Promise<FinanceCostCenter> {
    assertPatch(patch);
    return this.transaction(context, async (tx) => {
      const before = await this.findCostCenter(tx, context.scope, visibility, id);
      const after = await this.backend.repository.saveCostCenter(tx, context.scope, { ...patch, id: before.id }, context.actorId);
      return { result: after, event: { action: 'finance.cost_center.update', resource: 'fin_cost_centers', recordId: after.id,
        summary: `Centro de custo alterado: ${after.name}`, before: costCenterAudit(before), after: costCenterAudit(after) } };
    });
  }

  deactivateCostCenter(context: FinanceSetupContext, visibility: ScopeVisibility, id: string): Promise<FinanceCostCenter> {
    return this.transaction(context, async (tx) => {
      const before = await this.findCostCenter(tx, context.scope, visibility, id);
      const after = await this.backend.repository.saveCostCenter(tx, context.scope, { id: before.id, active: false }, context.actorId);
      return { result: after, event: { action: 'finance.cost_center.deactivate', resource: 'fin_cost_centers', recordId: after.id,
        summary: `Centro de custo desativado: ${after.name}`, before: costCenterAudit(before), after: costCenterAudit(after) } };
    });
  }

  /* ---------------------------------------- contas -------------------------------------------- */

  listBankAccounts(scope: FinanceScope, visibility: ScopeVisibility, filter: { active?: boolean } = {}): Promise<FinanceBankAccount[]> {
    return this.read(scope, async (tx) => (await this.backend.repository.listBankAccounts(tx, scope, filter)).filter((account) => visible(visibility, account.id)));
  }

  getBankAccount(scope: FinanceScope, visibility: ScopeVisibility, id: string): Promise<FinanceBankAccount> {
    return this.read(scope, (tx) => this.findBankAccount(tx, scope, visibility, id));
  }

  async createBankAccount(context: FinanceSetupContext, idempotencyKey: string, input: BankAccountCreate): Promise<Created<FinanceBankAccount>> {
    const id = idempotentFinanceSetupId(context.scope, context.actorId, 'bank_account', idempotencyKey);
    return this.createOnce(context.scope, id, (tx) => this.optionalBankAccount(tx, context.scope, id), (tx) => this.write(context, tx, async () => {
      const created = await creatingId.run(id, () => this.backend.repository.saveBankAccount(tx, context.scope, { ...input }, context.actorId));
      if (created.openingBalanceCents !== 0) await this.openingBalanceEvent(tx, context, created, null, created.id);
      return { result: created, event: { action: 'finance.bank_account.create', resource: 'fin_bank_accounts', recordId: created.id,
        summary: `Conta criada: ${created.name}`, after: bankAccountAudit(created) } };
    }));
  }

  updateBankAccount(context: FinanceSetupContext, visibility: ScopeVisibility, id: string, patch: BankAccountPatch): Promise<FinanceBankAccount> {
    assertPatch(patch);
    return this.transaction(context, async (tx) => {
      // F3-FIX7b (3/6): trava a conta ANTES de ler (FOR UPDATE): a baixa/transferência que estiver lançando no caixa
      // dela (FOR SHARE) termina antes, e a próxima espera esta mudança — o saldo e o primeiro lançamento conferidos
      // abaixo não mudam por baixo (desativar com saldo, abertura depois de um lançamento).
      await this.backend.repository.lockBankAccount(tx, context.scope, id, 'update');
      const before = await this.findBankAccount(tx, context.scope, visibility, id);
      const deactivating = patch.active === false && before.active;
      await this.assertAccountChange(tx, context.scope, before, patch, deactivating);
      const after = await this.backend.repository.saveBankAccount(tx, context.scope, { ...patch, id: before.id }, context.actorId);
      if (after.openingBalanceCents !== before.openingBalanceCents || after.openingDate !== before.openingDate) {
        // F3-FIX7b (achado B, lote 7): semente ESTÁVEL — a conta, o antes/depois do saldo e da abertura e a versão da
        // conta antes da mudança (`updated_at`, gravado pelo banco). Repetir a mesma mudança (transação que falhou e é
        // refeita) dá o MESMO fato; uma mudança nova parte de outra versão e vira outro fato. Sem relógio de parede.
        const fact = deterministicUuid(OPENING_BALANCE_FACT_INFO, [after.id, String(before.openingBalanceCents), String(after.openingBalanceCents), before.openingDate,
          after.openingDate, before.updatedAt]);
        await this.openingBalanceEvent(tx, context, after, before, fact);
      }
      return { result: after, event: { action: deactivating ? 'finance.bank_account.deactivate' : 'finance.bank_account.update', resource: 'fin_bank_accounts',
        recordId: after.id, summary: `Conta ${deactivating ? 'desativada' : 'alterada'}: ${after.name}`, before: bankAccountAudit(before), after: bankAccountAudit(after) } };
    });
  }

  deactivateBankAccount(context: FinanceSetupContext, visibility: ScopeVisibility, id: string): Promise<FinanceBankAccount> {
    return this.updateBankAccount(context, visibility, id, { active: false });
  }

  /* ---------------------------------------- configurações ------------------------------------- */

  getSettings(scope: FinanceScope): Promise<FinanceSettings> {
    return this.read(scope, (tx) => this.backend.repository.getSettings(tx, scope));
  }

  updateSettings(context: FinanceSetupContext, patch: FinanceSettingsPatch): Promise<FinanceSettings> {
    assertPatch(patch);
    return this.transaction(context, async (tx) => {
      const before = await this.backend.repository.getSettings(tx, context.scope);
      const after = await this.backend.repository.saveSettings(tx, context.scope, patch, context.actorId);
      return { result: after, event: { action: 'finance.settings.update', resource: 'fin_settings', recordId: context.scope.companyId,
        summary: 'Configurações do financeiro alteradas', before: settingsAudit(before), after: settingsAudit(after) } };
    });
  }

  /* ---------------------------------------- apoio --------------------------------------------- */

  /**
   * F3-AE: saldo inicial definido (criação) ou alterado: valor fora do razão (o saldo inicial é campo da conta),
   * a diferença em relação ao anterior, na data de abertura. Sem dado bancário (agência/número) no evento.
   */
  private async openingBalanceEvent(tx: Tx, context: FinanceSetupContext, after: FinanceBankAccount, before: FinanceBankAccount | null, factId: string): Promise<void> {
    const delta = after.openingBalanceCents - (before?.openingBalanceCents ?? 0);
    await this.accountingEvents.record(tx, buildAccountingEvent(context.scope, {
      type: 'finance.bank_account.opening_balance_set', occurredOn: after.openingDate, competence: competenceOf(after.openingDate),
      source: { domain: 'finance', entity: 'fin_bank_accounts', entityId: after.id, eventId: factId }, direction: null,
      lines: delta === 0 ? [] : [{ role: 'saldo_inicial', amountCents: delta, basis: null, categoryId: null, costCenterId: null, bankAccountId: after.id, ledgerEntryId: null }],
      refs: {}, actor: { actorId: context.actorId, actorKind: 'user' }, auditAction: before ? 'finance.bank_account.update' : 'finance.bank_account.create',
    }));
  }

  /**
   * Antes de mexer na conta: com saldo ≠ 0 não desativa; a abertura não passa do primeiro lançamento
   * de caixa (o razão da B2 não aceita lançamento antes da abertura).
   */
  private async assertAccountChange(tx: Tx, scope: FinanceScope, before: FinanceBankAccount, patch: BankAccountPatch, deactivating: boolean): Promise<void> {
    const openingChanges = patch.openingDate !== undefined && patch.openingDate !== before.openingDate;
    if (!deactivating && !openingChanges) return;
    const summary = await this.backend.ledger.cashSummary(tx, scope, before.id);
    if (openingChanges && summary.firstEntryDate !== null && patch.openingDate! > summary.firstEntryDate) {
      throw new FinanceSetupApiError('BANK_ACCOUNT_OPENING_AFTER_ENTRIES', { firstEntryDate: summary.firstEntryDate });
    }
    if (deactivating) {
      const balanceCents = (patch.openingBalanceCents ?? before.openingBalanceCents) + summary.movementCents;
      if (balanceCents !== 0) throw new FinanceSetupApiError('BANK_ACCOUNT_HAS_BALANCE', { balanceCents });
    }
  }

  private async optionalCategory(tx: Tx, scope: FinanceScope, id: string): Promise<FinanceCategory | null> {
    if (!isUuid(id)) return null;
    return (await this.backend.repository.listCategories(tx, scope)).find((category) => category.id === normalizedId(id)) ?? null;
  }

  private async findCategory(tx: Tx, scope: FinanceScope, id: string): Promise<FinanceCategory> {
    const found = await this.optionalCategory(tx, scope, id);
    if (!found) throw new FinanceSetupError('FINANCE_CATEGORY_NOT_FOUND');
    return found;
  }

  private async optionalCostCenter(tx: Tx, scope: FinanceScope, id: string): Promise<FinanceCostCenter | null> {
    if (!isUuid(id)) return null;
    return (await this.backend.repository.listCostCenters(tx, scope)).find((center) => center.id === normalizedId(id)) ?? null;
  }

  private async findCostCenter(tx: Tx, scope: FinanceScope, visibility: ScopeVisibility, id: string): Promise<FinanceCostCenter> {
    const found = await this.optionalCostCenter(tx, scope, id);
    // Fora do escopo do perfil é igual a não existir (não revela o cadastro).
    if (!found || !visible(visibility, found.id)) throw new FinanceSetupError('FINANCE_COST_CENTER_NOT_FOUND');
    return found;
  }

  private async optionalBankAccount(tx: Tx, scope: FinanceScope, id: string): Promise<FinanceBankAccount | null> {
    if (!isUuid(id)) return null;
    return (await this.backend.repository.listBankAccounts(tx, scope)).find((account) => account.id === normalizedId(id)) ?? null;
  }

  private async findBankAccount(tx: Tx, scope: FinanceScope, visibility: ScopeVisibility, id: string): Promise<FinanceBankAccount> {
    const found = await this.optionalBankAccount(tx, scope, id);
    if (!found || !visible(visibility, found.id)) throw new FinanceSetupError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    return found;
  }

  /**
   * Cria uma vez só: se o id da chave já existe, devolve o registro (200). Corrida entre dois pedidos
   * com a mesma chave: o segundo esbarra (chave primária ou nome único) e devolve o do primeiro.
   */
  private async createOnce<T>(scope: FinanceScope, id: string, find: (tx: Tx) => Promise<T | null>, create: (tx: Tx) => Promise<T>): Promise<Created<T>> {
    const existing = await this.read(scope, find);
    if (existing) return { record: existing, replayed: true };
    try {
      return { record: await this.backend.transaction(scope, create), replayed: false };
    } catch (error) {
      const winner = await this.read(scope, find).catch(() => null);
      if (winner) return { record: winner, replayed: true };
      throw translateFinanceSetupError(error);
    }
  }

  private read<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.backend.transaction(scope, work);
  }

  private async write<T>(context: FinanceSetupContext, tx: Tx, work: () => Promise<{ result: T; event: Omit<AuditEvent, 'scope'> }>): Promise<T> {
    const { result, event } = await work();
    await context.audit({ ...event, scope: context.scope }, this.backend.auditTransaction(tx));
    return result;
  }

  private async transaction<T>(context: FinanceSetupContext, work: (tx: Tx) => Promise<{ result: T; event: Omit<AuditEvent, 'scope'> }>): Promise<T> {
    try {
      return await this.backend.transaction(context.scope, (tx) => this.write(context, tx, () => work(tx)));
    } catch (error) {
      throw translateFinanceSetupError(error);
    }
  }
}
