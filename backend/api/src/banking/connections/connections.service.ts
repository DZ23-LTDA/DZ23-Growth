import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { businessToday } from '../../../../shared/src/finance.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { AccessDeniedError } from '../../access-control/require-access.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { BankingProviderError } from '../open-finance/index.js';
import { CONNECT_STATE_TTL_MS, ConnectStateError, signConnectState, verifyConnectState } from './connect-state.js';
import { BankConnectionError, isConnectionUuid } from './connections.repository.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { BankAccountKind } from '../../finance/setup/setup.schema.js';
import type { BankingAccount, BankingProvider, BankingProviderId, BankingWebhookEvent, ConnectLinkInput } from '../open-finance/index.js';
import type { ProviderStatementLine, StatementImportService } from '../statements/index.js';
import type {
  BankConnectionRecord,
  BankConnectionScope,
  BankConnectionsRepository,
  ProviderAccountSnapshot,
} from './connections.repository.js';

/**
 * F3-D3: conexões de Open Finance — começar (link do banco com state assinado), concluir o retorno,
 * ligar as contas do provedor às contas do cadastro, sincronizar o extrato (incremental, sem duplicar),
 * revogar, tratar o aviso do provedor e a rotina do worker.
 *
 * Regras de segurança (risco 5 do plano):
 *   - o retorno do banco vale para a EMPRESA e o USUÁRIO do state (assinado, 10 min, nonce de uso
 *     único guardado só por hash na conexão pendente). Sessão de outra empresa ou de outra pessoa →
 *     403, nada ligado;
 *   - conta do cadastro: da empresa, ativa e no escopo de contas do perfil (senão 404); "nova" só para
 *     quem vê todas as contas e pode criar contas;
 *   - o aviso do provedor é só gatilho: nada do corpo vira dado; a sincronização é sempre consulta
 *     autenticada ao provedor (Ruling D2/K1 para a Polp).
 * Toda escrita audita na MESMA transação (falha da auditoria desfaz). Chamada ao provedor nunca fica
 * dentro de transação aberta.
 */
export const SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const SYNC_FIRST_WINDOW_DAYS = 90;
/** Volta alguns dias a cada sincronização: lançamento que o banco publica com atraso entra (a chave não duplica). */
export const SYNC_OVERLAP_DAYS = 3;
export const SYNC_MAX_PAGES = 200;
export const CONSENT_EXPIRING_NOTICE_DAYS = 7;
export const OPEN_FINANCE_SYSTEM_ACTOR = 'sistema:open-finance';

const BANK_ACCOUNT_ID_INFO = 'dz23:f3:bank-connection-new-account:v1';
const DAY_MS = 86_400_000;

export interface BankConnectionsActor<Tx = unknown> {
  actorId: string;
  audit: (event: AuditEvent, tx: Tx) => Promise<void>;
}

export interface BankConnectionsServiceOptions<Tx> {
  repository: BankConnectionsRepository<Tx>;
  statements: StatementImportService<Tx>;
  /** Provedor do ambiente; `null` → 503 BANKING_NOT_CONFIGURED. */
  provider: () => BankingProvider | null;
  stateKey: Buffer;
  /** Para onde o banco devolve (a tela que chama o retorno); `null` → 503. */
  redirectUrl: string | null;
  now?: () => Date;
  nonce?: () => string;
}

export type StartInput = Pick<ConnectLinkInput, 'institutionId' | 'holder'>;
export type AccountLink = { providerAccountId: string; bankAccountId: string | 'nova' };
export type SyncResult = { inserted: number; duplicates: number; probableDuplicates: number };

/** O que a tela recebe (sem nonce, cursor nem item do provedor). */
export interface BankConnectionView {
  id: string;
  provider: BankingProviderId;
  status: BankConnectionRecord['status'];
  institutionName: string | null;
  providerAccounts: ProviderAccountSnapshot[];
  accounts: Array<{ providerAccountId: string; bankAccountId: string }>;
  consentGrantedAt: string | null;
  consentGrantedBy: string | null;
  consentExpiresAt: string | null;
  consentRevokedAt: string | null;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  syncRequested: boolean;
  nextAction: string | null;
  createdAt: string;
}

const ACCOUNT_KIND: Readonly<Record<BankingAccount['kind'], BankAccountKind>> = Object.freeze({
  corrente: 'corrente', poupanca: 'poupanca', cartao_credito: 'cartao_credito', outro: 'pagamento',
});

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T12:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function snapshot(account: BankingAccount): ProviderAccountSnapshot {
  return { providerAccountId: account.providerAccountId, bankCode: account.bankCode, bankName: account.bankName, branch: account.branch, number: account.number, kind: account.kind };
}

function nextAction(connection: BankConnectionRecord, now: Date): string | null {
  switch (connection.status) {
    case 'pendente': return 'Termine a autorização no site do banco (o link vale 10 minutos) ou comece de novo.';
    case 'expirada': return 'A autorização do banco venceu: Reconecte o banco para voltar a receber o extrato.';
    case 'revogada': return null;
    case 'erro': return 'A última atualização falhou; o DZ23 tenta de novo sozinho. Se continuar, importe o OFX enquanto isso.';
    default: break;
  }
  if (connection.accounts.length === 0) return 'Escolha a conta do DZ23 de cada conta do banco para começar a receber o extrato.';
  if (connection.consentExpiresAt && Date.parse(connection.consentExpiresAt) - now.getTime() <= CONSENT_EXPIRING_NOTICE_DAYS * DAY_MS) {
    return 'A autorização do banco vence em poucos dias: reconecte para não parar o extrato.';
  }
  return null;
}

export function bankConnectionView(connection: BankConnectionRecord, now: Date): BankConnectionView {
  return {
    id: connection.id,
    provider: connection.provider,
    status: connection.status,
    institutionName: connection.institutionName,
    providerAccounts: connection.providerAccounts,
    accounts: connection.accounts.map(({ providerAccountId, bankAccountId }) => ({ providerAccountId, bankAccountId })),
    consentGrantedAt: connection.consentGrantedAt,
    consentGrantedBy: connection.consentGrantedBy,
    consentExpiresAt: connection.consentExpiresAt,
    consentRevokedAt: connection.consentRevokedAt,
    lastSyncAt: connection.lastSyncAt,
    lastSuccessAt: connection.lastSuccessAt,
    lastErrorCode: connection.lastErrorCode,
    syncRequested: connection.syncRequestedAt !== null,
    nextAction: nextAction(connection, now),
    createdAt: connection.createdAt,
  };
}

export class BankConnectionsService<Tx = unknown> {
  private readonly repository: BankConnectionsRepository<Tx>;
  private readonly now: () => Date;
  private readonly nonce: () => string;

  constructor(private readonly options: BankConnectionsServiceOptions<Tx>) {
    this.repository = options.repository;
    this.now = options.now ?? (() => new Date());
    this.nonce = options.nonce ?? (() => randomBytes(18).toString('base64url'));
  }

  private provider(): BankingProvider {
    const provider = this.options.provider();
    if (!provider) throw new BankingProviderError('BANKING_NOT_CONFIGURED');
    return provider;
  }

  /** Cria o link do banco e a conexão pendente (o provedor é chamado antes de gravar: falha → nada fica). */
  async start(actor: BankConnectionsActor<Tx>, scope: BankConnectionScope, input: StartInput): Promise<{ connectionId: string; url: string; expiresAt: string }> {
    const provider = this.provider();
    if (!this.options.redirectUrl) throw new BankConnectionError('BANK_CONNECTION_REDIRECT_NOT_CONFIGURED');
    const now = this.now();
    const nonce = this.nonce();
    const expiresAt = now.getTime() + CONNECT_STATE_TTL_MS;
    const state = signConnectState({ ...scope, userId: actor.actorId, nonce, expiresAt }, this.options.stateKey);
    const link = await provider.createConnectLink({
      state,
      redirectUrl: this.options.redirectUrl,
      ...(input.institutionId ? { institutionId: input.institutionId } : {}),
      ...(input.holder ? { holder: input.holder } : {}),
    });
    const connectionId = randomUUID();
    await this.repository.transaction(scope, async (tx) => {
      await this.repository.insertPending(tx, scope, {
        id: connectionId,
        provider: provider.id,
        institutionId: input.institutionId?.trim() || null,
        connectNonceSha256: sha256(nonce),
        connectExpiresAt: new Date(expiresAt).toISOString(),
        createdBy: actor.actorId,
      });
      await actor.audit({
        action: 'bank.connection_started',
        resource: 'bank_accounts',
        recordId: connectionId,
        summary: 'Conexão de Open Finance iniciada (aguardando a autorização no banco).',
        after: { provider: provider.id, institutionId: input.institutionId ?? null, expiresAt: new Date(expiresAt).toISOString() },
        scope,
      }, tx);
    });
    return { connectionId, url: link.url, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * Retorno do banco. A empresa e o usuário vêm do STATE; a sessão precisa ser a mesma pessoa na mesma
   * empresa (senão 403). O nonce precisa casar com uma conexão PENDENTE (uso único).
   */
  async complete(actor: BankConnectionsActor<Tx>, session: BankConnectionScope, input: { state: string; code: string }): Promise<{ connectionId: string; accounts: BankingAccount[] }> {
    const claims = verifyConnectState(input.state, this.options.stateKey, this.now().getTime());
    if (claims.tenantId !== session.tenantId || claims.companyId !== session.companyId || claims.userId !== actor.actorId) {
      throw new BankConnectionError('BANK_CONNECTION_SESSION_MISMATCH');
    }
    const scope = { tenantId: claims.tenantId, companyId: claims.companyId };
    const nonceSha = sha256(claims.nonce);
    const pending = await this.repository.transaction(scope, (tx) => this.repository.findPendingByNonce(tx, scope, nonceSha));
    if (!pending) throw new ConnectStateError();
    const provider = this.provider();
    if (provider.id !== pending.provider) throw new ConnectStateError();
    const exchanged = await provider.exchangeCallback({ state: input.state, code: input.code });
    const accounts = await provider.listAccounts(exchanged.itemId);
    const now = this.now().toISOString();
    await this.repository.transaction(scope, async (tx) => {
      // De novo, travado: duas abas com o mesmo retorno → só uma conclui.
      const locked = await this.repository.findPendingByNonce(tx, scope, nonceSha);
      if (!locked || locked.id !== pending.id) throw new ConnectStateError();
      await this.repository.update(tx, scope, pending.id, {
        status: 'ativa',
        providerItemId: exchanged.itemId,
        institutionName: accounts[0]?.bankName.slice(0, 200) ?? null,
        providerAccounts: accounts.slice(0, 50).map(snapshot),
        connectNonceSha256: null,
        consentGrantedAt: now,
        consentGrantedBy: actor.actorId,
        consentExpiresAt: exchanged.consentExpiresAt,
        syncRequestedAt: now,
      }, actor.actorId);
      await actor.audit({
        action: 'bank.connection_authorized',
        resource: 'bank_accounts',
        recordId: pending.id,
        summary: `Banco autorizado pelo Open Finance: ${accounts.length} conta(s) disponível(is).`,
        after: { provider: provider.id, consentGrantedBy: actor.actorId, consentExpiresAt: exchanged.consentExpiresAt, accounts: accounts.length },
        scope,
      }, tx);
    });
    return { connectionId: pending.id, accounts };
  }

  async linkAccounts(actor: BankConnectionsActor<Tx>, scope: BankConnectionScope, input: {
    connectionId: string;
    links: readonly AccountLink[];
    visibleAccounts: 'all' | readonly string[];
    canCreateAccounts: boolean;
  }): Promise<BankConnectionView> {
    await this.repository.transaction(scope, async (tx) => {
      const connection = await this.requireConnection(tx, scope, input.connectionId, true);
      if (connection.status !== 'ativa' && connection.status !== 'erro') throw new BankConnectionError('BANK_CONNECTION_NOT_ACTIVE');
      const linked: Array<{ providerAccountId: string; bankAccountId: string; created: boolean }> = [];
      for (const link of input.links) {
        const offered = connection.providerAccounts.find((account) => account.providerAccountId === link.providerAccountId);
        if (!offered) throw new BankConnectionError('BANK_CONNECTION_ACCOUNT_UNKNOWN');
        const existing = connection.accounts.find((account) => account.providerAccountId === link.providerAccountId);
        let bankAccountId: string;
        let created = false;
        if (link.bankAccountId === 'nova') {
          if (!input.canCreateAccounts) throw new AccessDeniedError('ACCESS_ACTION_DENIED', 'Você não tem permissão para criar contas bancárias.');
          if (input.visibleAccounts !== 'all') throw new BankConnectionError('BANK_CONNECTION_NEW_ACCOUNT_SCOPE');
          if (existing) continue; // já ligada: "nova" de novo não cria outra
          bankAccountId = deterministicUuid(BANK_ACCOUNT_ID_INFO, [scope.tenantId, scope.companyId, connection.id, link.providerAccountId]);
          const number = [offered.branch, offered.number].filter(Boolean).join(' / ');
          await this.repository.createBankAccount(tx, scope, {
            id: bankAccountId,
            name: `${offered.bankName}${number ? ` ${number}` : ''}`.slice(0, 120),
            kind: ACCOUNT_KIND[offered.kind],
            bankCode: offered.bankCode && /^[0-9]{3}$/u.test(offered.bankCode) ? offered.bankCode : null,
            branch: offered.branch?.slice(0, 20) ?? null,
            accountNumber: offered.number?.slice(0, 30) ?? null,
            openingDate: businessToday(this.now(), await businessTimeZoneOf(this.repository, tx, scope)),
          }, actor.actorId);
          created = true;
        } else {
          const visible = input.visibleAccounts === 'all' || input.visibleAccounts.includes(link.bankAccountId);
          const account = visible && isConnectionUuid(link.bankAccountId) ? await this.repository.findBankAccount(tx, scope, link.bankAccountId) : null;
          if (!account) throw new BankConnectionError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
          if (!account.active) throw new BankConnectionError('BANK_ACCOUNT_INACTIVE');
          bankAccountId = account.id;
          if (existing?.bankAccountId === bankAccountId) continue; // a mesma ligação: nada muda
          if (existing) throw new BankConnectionError('BANK_CONNECTION_ACCOUNT_IN_USE');
        }
        await this.repository.insertLink(tx, scope, { connectionId: connection.id, providerAccountId: link.providerAccountId, bankAccountId }, actor.actorId);
        linked.push({ providerAccountId: link.providerAccountId, bankAccountId, created });
      }
      if (linked.length === 0) return;
      await this.repository.update(tx, scope, connection.id, { syncRequestedAt: this.now().toISOString() }, actor.actorId);
      await actor.audit({
        action: 'bank.connection_accounts_linked',
        resource: 'bank_accounts',
        recordId: connection.id,
        summary: `${linked.length} conta(s) do banco ligada(s) às contas do DZ23.`,
        after: { links: linked },
        scope,
      }, tx);
    });
    const after = await this.repository.transaction(scope, (tx) => this.requireConnection(tx, scope, input.connectionId));
    return bankConnectionView(after, this.now());
  }

  /** Sincroniza as contas ligadas (incremental). Falha do provedor fica gravada na conexão e é relançada. */
  async sync(scope: BankConnectionScope, connectionId: string, options: { actor: BankConnectionsActor<Tx>; from?: string }): Promise<SyncResult> {
    const actor = options.actor;
    const { connection, timeZone } = await this.repository.transaction(scope, async (tx) => ({
      connection: await this.requireConnection(tx, scope, connectionId),
      timeZone: await businessTimeZoneOf(this.repository, tx, scope),
    }));
    if (connection.status === 'expirada') throw new BankingProviderError('BANKING_CONSENT_EXPIRED');
    if ((connection.status !== 'ativa' && connection.status !== 'erro') || !connection.providerItemId) throw new BankConnectionError('BANK_CONNECTION_NOT_ACTIVE');
    if (options.from !== undefined && !isValidIsoDate(options.from)) throw new BankConnectionError('BANK_CONNECTION_ACCOUNT_UNKNOWN', 'Data inicial inválida (use AAAA-MM-DD).');
    const provider = this.provider();
    const now = this.now();
    // F3-FUSO: o dia (saldo, até onde o extrato veio) é o da empresa.
    const today = businessToday(now, timeZone);
    // F3-FIX2: `reached` = dia até onde o extrato veio inteiro. Com o teto de páginas e ainda mais por trazer, NÃO é hoje.
    const fetched: Array<{ bankAccountId: string; providerAccountId: string; lines: ProviderStatementLine[]; reached: string | null; more: boolean }> = [];
    try {
      for (const link of connection.accounts) {
        const cursorDate = connection.syncCursor?.[link.providerAccountId];
        const from = options.from ?? (cursorDate && isValidIsoDate(cursorDate) ? addDays(cursorDate, -SYNC_OVERLAP_DAYS) : addDays(today, -SYNC_FIRST_WINDOW_DAYS));
        const lines: ProviderStatementLine[] = [];
        let cursor: string | undefined;
        let more = false;
        for (let page = 0; page < SYNC_MAX_PAGES; page += 1) {
          const result = await provider.listTransactions({ itemId: connection.providerItemId, providerAccountId: link.providerAccountId, from: from > today ? today : from, to: today, ...(cursor ? { cursor } : {}) });
          for (const transaction of result.transactions) {
            lines.push({
              providerTxId: transaction.providerTxId,
              postedOn: transaction.postedOn,
              amountCents: transaction.amountCents,
              description: transaction.description,
              counterpartyName: transaction.counterpartyName,
              counterpartyDocument: transaction.counterpartyDocument,
              fitid: null,
              checkNumber: null,
            });
          }
          more = Boolean(result.nextCursor);
          if (!result.nextCursor) break;
          cursor = result.nextCursor;
        }
        fetched.push({ bankAccountId: link.bankAccountId, providerAccountId: link.providerAccountId, lines, more, reached: more ? reachedDay(lines, today) : today });
      }
    } catch (error) {
      if (error instanceof BankingProviderError) await this.recordFailure(scope, connection, error, actor);
      throw error;
    }
    // F3-FIX4 (D5): o saldo das contas que o provedor informa (antes lido e descartado). Falha aqui não derruba a
    // sincronização do extrato: o resumo da conciliação só fica sem o saldo do Open Finance desta vez.
    const balances = new Map<string, { cents: number; on: string; at: string }>();
    try {
      for (const account of await provider.listAccounts(connection.providerItemId)) {
        if (account.balanceCents === null || !Number.isSafeInteger(account.balanceCents)) continue;
        const at = account.balanceAt !== null && !Number.isNaN(Date.parse(account.balanceAt)) ? new Date(account.balanceAt) : now;
        balances.set(account.providerAccountId, { cents: account.balanceCents, on: businessToday(at, timeZone) > today ? today : businessToday(at, timeZone), at: at.toISOString() });
      }
    } catch (error) {
      if (!(error instanceof BankingProviderError)) throw error;
    }
    return this.repository.transaction(scope, async (tx) => {
      const current = await this.requireConnection(tx, scope, connectionId, true);
      if (current.status !== 'ativa' && current.status !== 'erro') throw new BankConnectionError('BANK_CONNECTION_NOT_ACTIVE');
      const total: SyncResult = { inserted: 0, duplicates: 0, probableDuplicates: 0 };
      const cursor: Record<string, string> = { ...(current.syncCursor ?? {}) };
      for (const item of fetched) {
        if (!current.accounts.some((link) => link.providerAccountId === item.providerAccountId && link.bankAccountId === item.bankAccountId)) continue;
        const result = await this.options.statements.insertProviderLines(tx, scope, { bankAccountId: item.bankAccountId, connectionId, lines: item.lines });
        total.inserted += result.inserted;
        total.duplicates += result.duplicates;
        total.probableDuplicates += result.probableDuplicates;
        const balance = balances.get(item.providerAccountId);
        if (balance) {
          await this.options.statements.recordProviderBalance(tx, scope, { bankAccountId: item.bankAccountId, connectionId, balanceCents: balance.cents,
            balanceOn: balance.on, at: balance.at });
        }
        // Parou no teto com mais por trazer: o cursor vai ao dia até onde chegou (sem avanço se não dá para saber).
        if (item.reached !== null) cursor[item.providerAccountId] = item.reached;
      }
      const more = fetched.some((item) => item.more);
      const at = now.toISOString();
      await this.repository.update(tx, scope, connectionId, {
        // Ainda há mais: fica pedida (a rotina de 5 min continua de onde parou).
        status: 'ativa', lastSyncAt: at, lastSuccessAt: at, lastErrorCode: null, lastErrorAt: null, syncRequestedAt: more ? at : null, syncCursor: cursor,
      }, actor.actorId);
      await actor.audit({
        action: 'bank.connection_synced',
        resource: 'reconciliation',
        recordId: connectionId,
        summary: `Extrato do Open Finance atualizado: ${total.inserted} lançamento(s) novo(s), ${total.duplicates} repetido(s).${more ? ' Ainda há lançamentos a trazer: a próxima rodada continua de onde parou.' : ''}`,
        after: { ...total, accounts: fetched.length, ...(more ? { more: true } : {}) },
        scope,
      }, tx);
      return total;
    });
  }

  private async recordFailure(scope: BankConnectionScope, connection: BankConnectionRecord, error: BankingProviderError, actor: BankConnectionsActor<Tx>): Promise<void> {
    const at = this.now().toISOString();
    const status = error.code === 'BANKING_CONSENT_EXPIRED' ? 'expirada' : 'erro';
    await this.repository.transaction(scope, async (tx) => {
      const current = await this.requireConnection(tx, scope, connection.id, true);
      if (current.status === 'revogada') return;
      await this.repository.update(tx, scope, connection.id, { status, lastSyncAt: at, lastErrorCode: error.code, lastErrorAt: at }, actor.actorId);
      await actor.audit({
        action: 'bank.connection_sync_failed',
        resource: 'reconciliation',
        recordId: connection.id,
        summary: status === 'expirada' ? 'A autorização do banco venceu: reconecte o banco.' : `A atualização do extrato falhou (${error.code}).`,
        after: { status, code: error.code },
        scope,
      }, tx);
    });
  }

  /** Revoga no provedor e guarda quem e quando; desliga as contas. Provedor que falha → nada muda aqui. */
  async revoke(actor: BankConnectionsActor<Tx>, scope: BankConnectionScope, connectionId: string): Promise<void> {
    const connection = await this.repository.transaction(scope, (tx) => this.requireConnection(tx, scope, connectionId));
    if (connection.status === 'revogada') return;
    if (connection.providerItemId) {
      try {
        await this.provider().revoke(connection.providerItemId);
      } catch (error) {
        // Já vencido/revogado do lado do banco: para o DZ23 é revogado. Outras falhas: nada muda.
        if (!(error instanceof BankingProviderError && error.code === 'BANKING_CONSENT_EXPIRED')) throw error;
      }
    }
    await this.repository.transaction(scope, async (tx) => {
      const current = await this.requireConnection(tx, scope, connectionId, true);
      if (current.status === 'revogada') return;
      await this.repository.unlinkAll(tx, scope, connectionId, actor.actorId);
      const at = this.now().toISOString();
      await this.repository.update(tx, scope, connectionId, { status: 'revogada', consentRevokedAt: at, consentRevokedBy: actor.actorId, connectNonceSha256: null, syncRequestedAt: null }, actor.actorId);
      await actor.audit({
        action: 'bank.connection_revoked',
        resource: 'bank_accounts',
        recordId: connectionId,
        summary: 'Conexão de Open Finance revogada; o extrato automático parou.',
        before: { status: current.status, accounts: current.accounts.length },
        after: { status: 'revogada', consentRevokedBy: actor.actorId },
        scope,
      }, tx);
    });
  }

  async list(scope: BankConnectionScope): Promise<BankConnectionView[]> {
    const now = this.now();
    const rows = await this.repository.transaction(scope, (tx) => this.repository.list(tx, scope));
    return rows.map((row) => bankConnectionView(row, now));
  }

  async get(scope: BankConnectionScope, connectionId: string): Promise<BankConnectionRecord> {
    return this.repository.transaction(scope, (tx) => this.requireConnection(tx, scope, connectionId));
  }

  /**
   * Aviso do provedor (já conferido). Só marca a conexão: `transactions.created`/`item.updated` pedem
   * sincronização (a rotina faz a consulta autenticada); `item.error` marca erro e pede sincronização;
   * `item.consent_expiring` guarda o aviso. `finish` fecha o evento na mesma transação, quando há UMA
   * conexão alvo.
   */
  async processWebhook(providerId: BankingProviderId, event: BankingWebhookEvent, hooks: {
    audit: (event: AuditEvent, tx: Tx, scope: BankConnectionScope) => Promise<void>;
    finish: (tx: Tx, scope: BankConnectionScope) => Promise<void>;
  }): Promise<{ targets: number }> {
    const targets = await this.repository.webhookTargets(providerId, event.itemId, event.providerAccountId);
    const at = this.now().toISOString();
    for (const target of targets) {
      await this.repository.transaction(target.scope, async (tx) => {
        const connection = await this.repository.find(tx, target.scope, target.connectionId, { lock: true });
        if (!connection || connection.status === 'revogada' || connection.status === 'pendente') {
          if (targets.length === 1) await hooks.finish(tx, target.scope);
          return;
        }
        let action: string;
        let summary: string;
        if (event.type === 'item.consent_expiring') {
          await this.repository.update(tx, target.scope, connection.id, { consentExpiringNotifiedAt: at }, OPEN_FINANCE_SYSTEM_ACTOR);
          action = 'bank.connection_consent_expiring';
          summary = 'O banco avisou que a autorização do Open Finance vai vencer: reconecte o banco.';
        } else if (event.type === 'item.error') {
          await this.repository.update(tx, target.scope, connection.id, {
            ...(connection.status === 'ativa' ? { status: 'erro' as const } : {}), lastErrorCode: 'BANKING_PROVIDER_ITEM_ERROR', lastErrorAt: at, syncRequestedAt: at,
          }, OPEN_FINANCE_SYSTEM_ACTOR);
          action = 'bank.connection_provider_error';
          summary = 'O provedor avisou um erro na conexão; o DZ23 vai consultar de novo.';
        } else {
          await this.repository.update(tx, target.scope, connection.id, { syncRequestedAt: at }, OPEN_FINANCE_SYSTEM_ACTOR);
          action = 'bank.connection_sync_requested';
          summary = 'O provedor avisou movimento novo; a atualização do extrato foi agendada.';
        }
        await hooks.audit({ action, resource: 'bank_accounts', recordId: connection.id, summary, after: { type: event.type }, actorKind: 'system', actorId: OPEN_FINANCE_SYSTEM_ACTOR, scope: target.scope }, tx, target.scope);
        if (targets.length === 1) await hooks.finish(tx, target.scope);
      });
    }
    return { targets: targets.length };
  }

  /** Rotina do worker: sincroniza as conexões vencidas/pedidas e guarda o aviso de consentimento perto de vencer. */
  async runDue(scope: BankConnectionScope, actor: BankConnectionsActor<Tx>, checkpoint?: () => Promise<void>): Promise<{ processed: number; failed: number }> {
    const now = this.now();
    const notice = await this.repository.transaction(scope, (tx) => this.repository.list(tx, scope));
    for (const connection of notice) {
      if (connection.status !== 'ativa' || !connection.consentExpiresAt || connection.consentExpiringNotifiedAt !== null) continue;
      if (Date.parse(connection.consentExpiresAt) - now.getTime() > CONSENT_EXPIRING_NOTICE_DAYS * DAY_MS) continue;
      await this.repository.transaction(scope, async (tx) => {
        await this.repository.update(tx, scope, connection.id, { consentExpiringNotifiedAt: now.toISOString() }, actor.actorId);
        await actor.audit({ action: 'bank.connection_consent_expiring', resource: 'bank_accounts', recordId: connection.id,
          summary: 'A autorização do Open Finance vence em poucos dias: reconecte o banco.', after: { consentExpiresAt: connection.consentExpiresAt }, scope }, tx);
      });
    }
    const due = await this.repository.transaction(scope, (tx) => this.repository.listDue(tx, scope, new Date(now.getTime() - SYNC_INTERVAL_MS).toISOString()));
    let processed = 0;
    let failed = 0;
    for (const id of due) {
      await checkpoint?.();
      try {
        await this.sync(scope, id, { actor });
        processed += 1;
      } catch {
        failed += 1;
      }
    }
    return { processed, failed };
  }

  private async requireConnection(tx: Tx, scope: BankConnectionScope, id: string, lock = false): Promise<BankConnectionRecord> {
    const found = isConnectionUuid(id) ? await this.repository.find(tx, scope, id, { lock }) : null;
    if (!found) throw new BankConnectionError('BANK_CONNECTION_NOT_FOUND');
    return found;
  }
}

/**
 * F3-FIX2: dia até onde o extrato veio inteiro quando a sincronização parou no teto de páginas. As páginas
 * em ordem de data crescente → o dia do último lançamento lido (a sobreposição de 3 dias da próxima rodada
 * cobre o resto daquele dia). Em ordem decrescente ou sem lançamento não dá para saber → `null` (o cursor
 * não anda; a conexão fica pedida e a próxima rodada começa do mesmo ponto).
 */
function reachedDay(lines: readonly ProviderStatementLine[], today: string): string | null {
  const first = lines[0]?.postedOn;
  const last = lines.at(-1)?.postedOn;
  if (!first || !last || !isValidIsoDate(last) || last < first) return null;
  return last > today ? today : last;
}
