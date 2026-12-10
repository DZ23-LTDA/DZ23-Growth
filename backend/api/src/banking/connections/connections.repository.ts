import { and, asc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { finBankAccounts } from '../../finance/setup/setup.schema.js';

import type { BankAccountKind } from '../../finance/setup/setup.schema.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { BankingAccount, BankingProviderId } from '../open-finance/index.js';

/**
 * F3-D3: tabelas da migração 20261203000500_f3_conexoes_e_webhooks.sql e o repositório das conexões de
 * Open Finance (Postgres e memória com o MESMO contrato). Tudo roda na transação de quem chama, já no
 * escopo da empresa (`withTenantScope`: RLS por dz23.tenant_id/dz23.company_id). O app nunca apaga:
 * revogar = situação 'revogada'; desligar conta = `unlinked_at`. Só `webhookTargets` roda sem empresa
 * (função SECURITY DEFINER que devolve só ids).
 */
export type BankConnectionScope = { tenantId: string; companyId: string };
export const BANK_CONNECTION_STATUSES = ['pendente', 'ativa', 'expirada', 'erro', 'revogada'] as const;
export type BankConnectionStatus = (typeof BANK_CONNECTION_STATUSES)[number];

/** Conta que o provedor mostrou na autorização (sem saldo; o número é o da conta da própria empresa). */
export type ProviderAccountSnapshot = Pick<BankingAccount, 'providerAccountId' | 'bankCode' | 'bankName' | 'branch' | 'number' | 'kind'>;

export const finBankConnections = pgTable('fin_bank_connections', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  provider: text('provider').$type<BankingProviderId>().notNull(),
  providerItemId: text('provider_item_id'),
  status: text('status').$type<BankConnectionStatus>().notNull(),
  institutionId: text('institution_id'),
  institutionName: text('institution_name'),
  providerAccounts: jsonb('provider_accounts').$type<ProviderAccountSnapshot[]>().notNull(),
  connectNonceSha256: text('connect_nonce_sha256'),
  connectExpiresAt: timestamp('connect_expires_at', { withTimezone: true }),
  consentGrantedAt: timestamp('consent_granted_at', { withTimezone: true }),
  consentGrantedBy: text('consent_granted_by'),
  consentExpiresAt: timestamp('consent_expires_at', { withTimezone: true }),
  consentExpiringNotifiedAt: timestamp('consent_expiring_notified_at', { withTimezone: true }),
  consentRevokedAt: timestamp('consent_revoked_at', { withTimezone: true }),
  consentRevokedBy: text('consent_revoked_by'),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  lastErrorCode: text('last_error_code'),
  lastErrorAt: timestamp('last_error_at', { withTimezone: true }),
  syncRequestedAt: timestamp('sync_requested_at', { withTimezone: true }),
  syncCursor: jsonb('sync_cursor').$type<Record<string, string>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
});

export const finBankConnectionAccounts = pgTable('fin_bank_connection_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  providerAccountId: text('provider_account_id').notNull(),
  bankAccountId: uuid('bank_account_id').notNull(),
  unlinkedAt: timestamp('unlinked_at', { withTimezone: true }),
  unlinkedBy: text('unlinked_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
});

export interface LinkedAccount {
  id: string;
  providerAccountId: string;
  bankAccountId: string;
  createdAt: string;
  createdBy: string;
}

export interface BankConnectionRecord {
  id: string;
  provider: BankingProviderId;
  providerItemId: string | null;
  status: BankConnectionStatus;
  institutionId: string | null;
  institutionName: string | null;
  providerAccounts: ProviderAccountSnapshot[];
  connectNonceSha256: string | null;
  connectExpiresAt: string | null;
  consentGrantedAt: string | null;
  consentGrantedBy: string | null;
  consentExpiresAt: string | null;
  consentExpiringNotifiedAt: string | null;
  consentRevokedAt: string | null;
  consentRevokedBy: string | null;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  syncRequestedAt: string | null;
  syncCursor: Record<string, string> | null;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  /** Ligações ATIVAS (sem `unlinked_at`). */
  accounts: LinkedAccount[];
}

export type BankConnectionPatch = Partial<Pick<BankConnectionRecord,
  'providerItemId' | 'status' | 'institutionName' | 'providerAccounts' | 'connectNonceSha256' | 'connectExpiresAt' | 'consentGrantedAt'
  | 'consentGrantedBy' | 'consentExpiresAt' | 'consentExpiringNotifiedAt' | 'consentRevokedAt' | 'consentRevokedBy' | 'lastSyncAt'
  | 'lastSuccessAt' | 'lastErrorCode' | 'lastErrorAt' | 'syncRequestedAt' | 'syncCursor'>>;

export interface NewPendingConnection {
  id: string;
  provider: BankingProviderId;
  institutionId: string | null;
  connectNonceSha256: string;
  connectExpiresAt: string;
  createdBy: string;
}

export interface ConnectionBankAccount { id: string; active: boolean }

export interface NewConnectionBankAccount {
  id: string;
  name: string;
  kind: BankAccountKind;
  bankCode: string | null;
  branch: string | null;
  accountNumber: string | null;
  openingDate: string;
}

export type WebhookTarget = { scope: BankConnectionScope; connectionId: string };

export type BankConnectionErrorCode =
  | 'BANK_CONNECTION_NOT_FOUND'
  | 'BANK_CONNECTION_ALREADY_LINKED'
  | 'BANK_CONNECTION_ACCOUNT_IN_USE'
  | 'BANK_CONNECTION_NOT_ACTIVE'
  | 'BANK_CONNECTION_ACCOUNT_UNKNOWN'
  | 'BANK_CONNECTION_NEW_ACCOUNT_SCOPE'
  | 'BANK_CONNECTION_REDIRECT_NOT_CONFIGURED'
  | 'BANK_CONNECTION_SESSION_MISMATCH'
  | 'FINANCE_BANK_ACCOUNT_NOT_FOUND'
  | 'BANK_ACCOUNT_INACTIVE';

const ERRORS: Record<BankConnectionErrorCode, { status: number; message: string }> = {
  BANK_CONNECTION_NOT_FOUND: { status: 404, message: 'Conexão bancária não encontrada nesta empresa. Atualize a lista de bancos.' },
  BANK_CONNECTION_ALREADY_LINKED: { status: 409, message: 'Esta autorização do banco já está ligada a uma conexão. Use a conexão existente em Bancos.' },
  BANK_CONNECTION_ACCOUNT_IN_USE: { status: 409, message: 'Esta conta já recebe extrato de outra conexão do Open Finance. Desligue a outra conexão antes.' },
  BANK_CONNECTION_NOT_ACTIVE: { status: 409, message: 'Esta conexão não está ativa. Reconecte o banco em Bancos.' },
  BANK_CONNECTION_ACCOUNT_UNKNOWN: { status: 422, message: 'Uma das contas escolhidas não veio desta autorização do banco. Atualize a tela e escolha de novo.' },
  BANK_CONNECTION_NEW_ACCOUNT_SCOPE: { status: 403, message: 'Seu perfil vê só algumas contas: ligue o banco a uma conta existente ou peça a quem vê todas as contas para criar a conta nova.' },
  BANK_CONNECTION_REDIRECT_NOT_CONFIGURED: { status: 503, message: 'O endereço de retorno do Open Finance não está configurado. Peça ao administrador para configurar OPEN_FINANCE_REDIRECT_URL.' },
  BANK_CONNECTION_SESSION_MISMATCH: { status: 403, message: 'O retorno do banco é de outra empresa ou de outra pessoa. Entre na empresa certa e comece a conexão de novo.' },
  FINANCE_BANK_ACCOUNT_NOT_FOUND: { status: 404, message: 'Conta não encontrada nesta empresa. Atualize a lista e tente de novo.' },
  BANK_ACCOUNT_INACTIVE: { status: 409, message: 'Esta conta está desativada. Reative a conta antes de ligar o banco.' },
};

export class BankConnectionError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: BankConnectionErrorCode, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'BankConnectionError';
    this.statusCode = ERRORS[code].status;
  }
}

export interface BankConnectionsRepository<Tx = unknown> {
  /** F3-FUSO: fuso de negócio da empresa (dia do saldo, abertura da conta); opcional — sem ele, America/Sao_Paulo. */
  businessTimeZone?(tx: Tx, scope: BankConnectionScope): Promise<string>;
  transaction<T>(scope: BankConnectionScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  databaseTransaction(tx: Tx): DatabaseTransaction | undefined;
  insertPending(tx: Tx, scope: BankConnectionScope, input: NewPendingConnection): Promise<void>;
  /** `lock`: trava a linha até o fim da transação (FOR UPDATE). */
  find(tx: Tx, scope: BankConnectionScope, id: string, options?: { lock?: boolean }): Promise<BankConnectionRecord | null>;
  findPendingByNonce(tx: Tx, scope: BankConnectionScope, nonceSha256: string): Promise<BankConnectionRecord | null>;
  list(tx: Tx, scope: BankConnectionScope): Promise<BankConnectionRecord[]>;
  update(tx: Tx, scope: BankConnectionScope, id: string, patch: BankConnectionPatch, actorId: string): Promise<void>;
  findBankAccount(tx: Tx, scope: BankConnectionScope, id: string): Promise<ConnectionBankAccount | null>;
  createBankAccount(tx: Tx, scope: BankConnectionScope, input: NewConnectionBankAccount, actorId: string): Promise<void>;
  insertLink(tx: Tx, scope: BankConnectionScope, input: { connectionId: string; providerAccountId: string; bankAccountId: string }, actorId: string): Promise<void>;
  unlinkAll(tx: Tx, scope: BankConnectionScope, connectionId: string, actorId: string): Promise<void>;
  /** Conexões que a rotina deve sincronizar agora: pedidas pelo aviso, nunca sincronizadas ou mais velhas que `staleBefore`. */
  listDue(tx: Tx, scope: BankConnectionScope, staleBefore: string): Promise<string[]>;
  /** Sem empresa: conexões ativas/expiradas/com erro pelo item ou pela conta ligada do provedor. */
  webhookTargets(provider: BankingProviderId, itemId: string | null, providerAccountId: string | null): Promise<WebhookTarget[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isConnectionUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const isoOrNull = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());
const toDate = (value: string | null | undefined): Date | null | undefined => (value === undefined ? undefined : value === null ? null : new Date(value));

type ConnectionRow = typeof finBankConnections.$inferSelect;
type LinkRow = typeof finBankConnectionAccounts.$inferSelect;

function connectionFromRow(row: ConnectionRow, links: readonly LinkRow[]): BankConnectionRecord {
  return {
    id: row.id,
    provider: row.provider,
    providerItemId: row.providerItemId,
    status: row.status,
    institutionId: row.institutionId,
    institutionName: row.institutionName,
    providerAccounts: Array.isArray(row.providerAccounts) ? row.providerAccounts : [],
    connectNonceSha256: row.connectNonceSha256,
    connectExpiresAt: isoOrNull(row.connectExpiresAt),
    consentGrantedAt: isoOrNull(row.consentGrantedAt),
    consentGrantedBy: row.consentGrantedBy,
    consentExpiresAt: isoOrNull(row.consentExpiresAt),
    consentExpiringNotifiedAt: isoOrNull(row.consentExpiringNotifiedAt),
    consentRevokedAt: isoOrNull(row.consentRevokedAt),
    consentRevokedBy: row.consentRevokedBy,
    lastSyncAt: isoOrNull(row.lastSyncAt),
    lastSuccessAt: isoOrNull(row.lastSuccessAt),
    lastErrorCode: row.lastErrorCode,
    lastErrorAt: isoOrNull(row.lastErrorAt),
    syncRequestedAt: isoOrNull(row.syncRequestedAt),
    syncCursor: row.syncCursor ?? null,
    createdAt: isoOrNull(row.createdAt)!,
    createdBy: row.createdBy,
    updatedAt: isoOrNull(row.updatedAt)!,
    accounts: links
      .filter((link) => link.connectionId === row.id && link.unlinkedAt === null)
      .map((link) => ({ id: link.id, providerAccountId: link.providerAccountId, bankAccountId: link.bankAccountId, createdAt: isoOrNull(link.createdAt)!, createdBy: link.createdBy })),
  };
}

function pgCode(error: unknown): { code?: string | undefined; constraint?: string | undefined } {
  const value = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return { code: value.code ?? value.cause?.code, constraint: value.constraint ?? value.cause?.constraint };
}

/** Converte violação de UNIQUE do banco no erro de negócio (concorrência: o banco é quem garante). */
function translateUnique(error: unknown): never {
  const { code, constraint } = pgCode(error);
  if (code === '23505' && constraint === 'fin_bank_connections_provider_item_key') throw new BankConnectionError('BANK_CONNECTION_ALREADY_LINKED');
  if (code === '23505' && (constraint === 'fin_bank_connection_accounts_active_bank_account_key' || constraint === 'fin_bank_connection_accounts_pair_key')) {
    throw new BankConnectionError('BANK_CONNECTION_ACCOUNT_IN_USE');
  }
  throw error;
}

function patchValues(patch: BankConnectionPatch, actorId: string): Partial<typeof finBankConnections.$inferInsert> {
  const values: Partial<typeof finBankConnections.$inferInsert> = { updatedBy: actorId };
  if (patch.providerItemId !== undefined) values.providerItemId = patch.providerItemId;
  if (patch.status !== undefined) values.status = patch.status;
  if (patch.institutionName !== undefined) values.institutionName = patch.institutionName;
  if (patch.providerAccounts !== undefined) values.providerAccounts = patch.providerAccounts;
  if (patch.connectNonceSha256 !== undefined) values.connectNonceSha256 = patch.connectNonceSha256;
  if (patch.syncCursor !== undefined) values.syncCursor = patch.syncCursor;
  if (patch.consentGrantedBy !== undefined) values.consentGrantedBy = patch.consentGrantedBy;
  if (patch.consentRevokedBy !== undefined) values.consentRevokedBy = patch.consentRevokedBy;
  if (patch.lastErrorCode !== undefined) values.lastErrorCode = patch.lastErrorCode;
  const dates = ['connectExpiresAt', 'consentGrantedAt', 'consentExpiresAt', 'consentExpiringNotifiedAt', 'consentRevokedAt', 'lastSyncAt',
    'lastSuccessAt', 'lastErrorAt', 'syncRequestedAt'] as const;
  for (const key of dates) {
    const converted = toDate(patch[key]);
    if (converted !== undefined) (values as Record<string, unknown>)[key] = converted;
  }
  return values;
}

export class DrizzleBankConnectionsRepository implements BankConnectionsRepository<DatabaseTransaction> {
  businessTimeZone(tx: DatabaseTransaction, scope: BankConnectionScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  constructor(private readonly database: DatabaseService) {}

  transaction<T>(scope: BankConnectionScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.database.withTenantScope(scope, work);
  }

  databaseTransaction(tx: DatabaseTransaction): DatabaseTransaction {
    return tx;
  }

  async insertPending(tx: DatabaseTransaction, scope: BankConnectionScope, input: NewPendingConnection): Promise<void> {
    await tx.insert(finBankConnections).values({
      id: input.id,
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      provider: input.provider,
      status: 'pendente',
      institutionId: input.institutionId,
      providerAccounts: [],
      connectNonceSha256: input.connectNonceSha256,
      connectExpiresAt: new Date(input.connectExpiresAt),
      createdBy: input.createdBy,
      updatedBy: input.createdBy,
    });
  }

  private async withLinks(tx: DatabaseTransaction, scope: BankConnectionScope, rows: readonly ConnectionRow[]): Promise<BankConnectionRecord[]> {
    if (rows.length === 0) return [];
    const links = await tx.select().from(finBankConnectionAccounts).where(and(
      eq(finBankConnectionAccounts.tenantId, scope.tenantId),
      eq(finBankConnectionAccounts.companyId, scope.companyId),
      inArray(finBankConnectionAccounts.connectionId, rows.map((row) => row.id)),
      isNull(finBankConnectionAccounts.unlinkedAt),
    )).orderBy(asc(finBankConnectionAccounts.createdAt), asc(finBankConnectionAccounts.id));
    return rows.map((row) => connectionFromRow(row, links));
  }

  async find(tx: DatabaseTransaction, scope: BankConnectionScope, id: string, options: { lock?: boolean } = {}): Promise<BankConnectionRecord | null> {
    if (!isConnectionUuid(id)) return null;
    const query = tx.select().from(finBankConnections).where(and(
      eq(finBankConnections.tenantId, scope.tenantId), eq(finBankConnections.companyId, scope.companyId), eq(finBankConnections.id, id),
    )).limit(1);
    const rows = options.lock ? await query.for('update') : await query;
    return (await this.withLinks(tx, scope, rows))[0] ?? null;
  }

  async findPendingByNonce(tx: DatabaseTransaction, scope: BankConnectionScope, nonceSha256: string): Promise<BankConnectionRecord | null> {
    const rows = await tx.select().from(finBankConnections).where(and(
      eq(finBankConnections.tenantId, scope.tenantId), eq(finBankConnections.companyId, scope.companyId),
      eq(finBankConnections.status, 'pendente'), eq(finBankConnections.connectNonceSha256, nonceSha256),
    )).limit(1).for('update');
    return (await this.withLinks(tx, scope, rows))[0] ?? null;
  }

  async list(tx: DatabaseTransaction, scope: BankConnectionScope): Promise<BankConnectionRecord[]> {
    const rows = await tx.select().from(finBankConnections).where(and(
      eq(finBankConnections.tenantId, scope.tenantId), eq(finBankConnections.companyId, scope.companyId),
    )).orderBy(asc(finBankConnections.createdAt), asc(finBankConnections.id));
    return this.withLinks(tx, scope, rows);
  }

  async update(tx: DatabaseTransaction, scope: BankConnectionScope, id: string, patch: BankConnectionPatch, actorId: string): Promise<void> {
    try {
      await tx.update(finBankConnections).set(patchValues(patch, actorId)).where(and(
        eq(finBankConnections.tenantId, scope.tenantId), eq(finBankConnections.companyId, scope.companyId), eq(finBankConnections.id, id),
      ));
    } catch (error) {
      translateUnique(error);
    }
  }

  async findBankAccount(tx: DatabaseTransaction, scope: BankConnectionScope, id: string): Promise<ConnectionBankAccount | null> {
    if (!isConnectionUuid(id)) return null;
    const rows = await tx.select({ id: finBankAccounts.id, active: finBankAccounts.active }).from(finBankAccounts).where(and(
      eq(finBankAccounts.tenantId, scope.tenantId), eq(finBankAccounts.companyId, scope.companyId), eq(finBankAccounts.id, id),
    )).limit(1);
    return rows[0] ?? null;
  }

  async createBankAccount(tx: DatabaseTransaction, scope: BankConnectionScope, input: NewConnectionBankAccount, actorId: string): Promise<void> {
    await tx.insert(finBankAccounts).values({
      id: input.id, tenantId: scope.tenantId, companyId: scope.companyId, name: input.name, kind: input.kind, bankCode: input.bankCode,
      branch: input.branch, accountNumber: input.accountNumber, openingBalanceCents: 0, openingDate: input.openingDate, createdBy: actorId, updatedBy: actorId,
    }).onConflictDoNothing();
  }

  async insertLink(tx: DatabaseTransaction, scope: BankConnectionScope, input: { connectionId: string; providerAccountId: string; bankAccountId: string }, actorId: string): Promise<void> {
    try {
      await tx.insert(finBankConnectionAccounts).values({ ...input, tenantId: scope.tenantId, companyId: scope.companyId, createdBy: actorId, updatedBy: actorId });
    } catch (error) {
      translateUnique(error);
    }
  }

  async unlinkAll(tx: DatabaseTransaction, scope: BankConnectionScope, connectionId: string, actorId: string): Promise<void> {
    await tx.update(finBankConnectionAccounts).set({ unlinkedAt: new Date(), unlinkedBy: actorId, updatedBy: actorId }).where(and(
      eq(finBankConnectionAccounts.tenantId, scope.tenantId), eq(finBankConnectionAccounts.companyId, scope.companyId),
      eq(finBankConnectionAccounts.connectionId, connectionId), isNull(finBankConnectionAccounts.unlinkedAt),
    ));
  }

  async listDue(tx: DatabaseTransaction, scope: BankConnectionScope, staleBefore: string): Promise<string[]> {
    const rows = await tx.select({ id: finBankConnections.id }).from(finBankConnections).where(and(
      eq(finBankConnections.tenantId, scope.tenantId), eq(finBankConnections.companyId, scope.companyId),
      inArray(finBankConnections.status, ['ativa', 'erro']),
      or(sql`${finBankConnections.syncRequestedAt} IS NOT NULL`, isNull(finBankConnections.lastSyncAt), lte(finBankConnections.lastSyncAt, new Date(staleBefore))),
    )).orderBy(asc(finBankConnections.lastSyncAt), asc(finBankConnections.id)).limit(100);
    return rows.map((row) => row.id);
  }

  async webhookTargets(provider: BankingProviderId, itemId: string | null, providerAccountId: string | null): Promise<WebhookTarget[]> {
    const result = await this.database.getClient().execute(sql`SELECT tenant_id, company_id, connection_id
      FROM dz23_private.f3_open_finance_webhook_targets(${provider}, ${itemId}, ${providerAccountId})`);
    return (result.rows as Array<{ tenant_id: unknown; company_id: unknown; connection_id: unknown }>).map((row) => ({
      scope: { tenantId: String(row.tenant_id), companyId: String(row.company_id) },
      connectionId: String(row.connection_id),
    }));
  }
}

type MemoryConnection = BankConnectionRecord & { scope: BankConnectionScope };
type MemoryLink = LinkedAccount & { scope: BankConnectionScope; connectionId: string; unlinkedAt: string | null };
type MemoryState = { connections: MemoryConnection[]; links: MemoryLink[]; accounts: Array<ConnectionBankAccount & { scope: BankConnectionScope } & Partial<NewConnectionBankAccount>> };

function sameScope(left: BankConnectionScope, right: BankConnectionScope): boolean {
  return left.tenantId === right.tenantId && left.companyId === right.companyId;
}

/**
 * Repositório em memória com o mesmo contrato (app de teste e testes de serviço). A transação tira uma
 * cópia do estado e a devolve se o trabalho falhar (como o ROLLBACK). Contas do cadastro: as que o
 * teste passa (as criadas por "nova" entram aqui e também em `onAccountCreated`, para o repositório do
 * extrato em memória conhecer a conta).
 */
export class InMemoryBankConnectionsRepository implements BankConnectionsRepository<unknown> {
  private state: MemoryState;
  private readonly now: () => Date;
  private readonly onAccountCreated: ((scope: BankConnectionScope, account: NewConnectionBankAccount) => void) | undefined;

  constructor(options: {
    accounts?: ReadonlyArray<ConnectionBankAccount & { scope: BankConnectionScope }>;
    now?: () => Date;
    onAccountCreated?: (scope: BankConnectionScope, account: NewConnectionBankAccount) => void;
  } = {}) {
    this.state = { connections: [], links: [], accounts: [...(options.accounts ?? [])] };
    this.now = options.now ?? (() => new Date());
    this.onAccountCreated = options.onAccountCreated;
  }

  async transaction<T>(_scope: BankConnectionScope, work: (tx: unknown) => Promise<T>): Promise<T> {
    const snapshot: MemoryState = structuredClone(this.state);
    try {
      return await work(undefined);
    } catch (error) {
      this.state = snapshot;
      throw error;
    }
  }

  databaseTransaction(): undefined {
    return undefined;
  }

  private view(connection: MemoryConnection): BankConnectionRecord {
    const { scope: _scope, ...rest } = structuredClone(connection);
    return {
      ...rest,
      accounts: this.state.links
        .filter((link) => link.connectionId === connection.id && sameScope(link.scope, connection.scope) && link.unlinkedAt === null)
        .map(({ id, providerAccountId, bankAccountId, createdAt, createdBy }) => ({ id, providerAccountId, bankAccountId, createdAt, createdBy })),
    };
  }

  async insertPending(_tx: unknown, scope: BankConnectionScope, input: NewPendingConnection): Promise<void> {
    const at = this.now().toISOString();
    this.state.connections.push({
      scope, id: input.id, provider: input.provider, providerItemId: null, status: 'pendente', institutionId: input.institutionId, institutionName: null,
      providerAccounts: [], connectNonceSha256: input.connectNonceSha256, connectExpiresAt: input.connectExpiresAt, consentGrantedAt: null,
      consentGrantedBy: null, consentExpiresAt: null, consentExpiringNotifiedAt: null, consentRevokedAt: null, consentRevokedBy: null,
      lastSyncAt: null, lastSuccessAt: null, lastErrorCode: null, lastErrorAt: null, syncRequestedAt: null, syncCursor: null,
      createdAt: at, createdBy: input.createdBy, updatedAt: at, accounts: [],
    });
  }

  async find(_tx: unknown, scope: BankConnectionScope, id: string): Promise<BankConnectionRecord | null> {
    const found = this.state.connections.find((item) => item.id === id && sameScope(item.scope, scope));
    return found ? this.view(found) : null;
  }

  async findPendingByNonce(_tx: unknown, scope: BankConnectionScope, nonceSha256: string): Promise<BankConnectionRecord | null> {
    const found = this.state.connections.find((item) => sameScope(item.scope, scope) && item.status === 'pendente' && item.connectNonceSha256 === nonceSha256);
    return found ? this.view(found) : null;
  }

  async list(_tx: unknown, scope: BankConnectionScope): Promise<BankConnectionRecord[]> {
    return this.state.connections.filter((item) => sameScope(item.scope, scope)).map((item) => this.view(item));
  }

  async update(_tx: unknown, scope: BankConnectionScope, id: string, patch: BankConnectionPatch, _actorId?: string): Promise<void> {
    const found = this.state.connections.find((item) => item.id === id && sameScope(item.scope, scope));
    if (!found) return;
    if (found.status === 'revogada') throw Object.assign(new Error('BANK_CONNECTION_REVOKED'), { code: '42501' });
    if (patch.providerItemId && this.state.connections.some((item) => item !== found && item.provider === found.provider && item.providerItemId === patch.providerItemId)) {
      throw new BankConnectionError('BANK_CONNECTION_ALREADY_LINKED');
    }
    Object.assign(found, structuredClone(patch), { updatedAt: this.now().toISOString() });
  }

  async findBankAccount(_tx: unknown, scope: BankConnectionScope, id: string): Promise<ConnectionBankAccount | null> {
    const found = this.state.accounts.find((account) => account.id === id && sameScope(account.scope, scope));
    return found ? { id: found.id, active: found.active } : null;
  }

  async createBankAccount(_tx: unknown, scope: BankConnectionScope, input: NewConnectionBankAccount): Promise<void> {
    if (this.state.accounts.some((account) => account.id === input.id)) return;
    this.state.accounts.push({ ...input, scope, active: true });
    this.onAccountCreated?.(scope, input);
  }

  async insertLink(_tx: unknown, scope: BankConnectionScope, input: { connectionId: string; providerAccountId: string; bankAccountId: string }, actorId: string): Promise<void> {
    const active = this.state.links.filter((link) => sameScope(link.scope, scope) && link.unlinkedAt === null);
    if (active.some((link) => link.bankAccountId === input.bankAccountId)
      || this.state.links.some((link) => sameScope(link.scope, scope) && link.connectionId === input.connectionId && link.bankAccountId === input.bankAccountId)) {
      throw new BankConnectionError('BANK_CONNECTION_ACCOUNT_IN_USE');
    }
    this.state.links.push({ ...input, scope, id: crypto.randomUUID(), createdAt: this.now().toISOString(), createdBy: actorId, unlinkedAt: null });
  }

  async unlinkAll(_tx: unknown, scope: BankConnectionScope, connectionId: string): Promise<void> {
    for (const link of this.state.links) {
      if (sameScope(link.scope, scope) && link.connectionId === connectionId && link.unlinkedAt === null) link.unlinkedAt = this.now().toISOString();
    }
  }

  async listDue(_tx: unknown, scope: BankConnectionScope, staleBefore: string): Promise<string[]> {
    return this.state.connections
      .filter((item) => sameScope(item.scope, scope) && (item.status === 'ativa' || item.status === 'erro')
        && (item.syncRequestedAt !== null || item.lastSyncAt === null || item.lastSyncAt <= staleBefore))
      .map((item) => item.id);
  }

  async webhookTargets(provider: BankingProviderId, itemId: string | null, providerAccountId: string | null): Promise<WebhookTarget[]> {
    return this.state.connections
      .filter((item) => item.provider === provider && ['ativa', 'expirada', 'erro'].includes(item.status)
        && ((itemId !== null && item.providerItemId === itemId)
          || (providerAccountId !== null && this.state.links.some((link) => link.connectionId === item.id && sameScope(link.scope, item.scope)
            && link.providerAccountId === providerAccountId && link.unlinkedAt === null))))
      .map((item) => ({ scope: item.scope, connectionId: item.id }));
  }
}
