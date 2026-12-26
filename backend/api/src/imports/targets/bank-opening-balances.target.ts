import { businessToday } from '../../../../shared/src/finance.js';
import { AutoAccountingEventSink } from '../../accounting-events/accounting-event.repository.js';
import { openingBalanceAccountingEvent, openingBalanceChanged } from '../../accounting-events/opening-balance.event.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { brDate, parseSheetDate, plainName } from './finance-titles.target.js';
import { RowErrors, money, text } from './target.js';

import type { EffectiveAccess } from '../../../../shared/src/access-control.js';
import type { AccountingEventSink } from '../../accounting-events/accounting-event.repository.js';
import type { FinanceBankAccount, FinanceScope, FinanceSetupRepository } from '../../finance/setup/setup.repository.js';
import type { BankAccountLedgerProbe } from '../../finance/setup/setup.service.js';
import type { ImportScope } from '../import.types.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import type { ExistingRecord, ImportContextRequest, ImportTargetDefinition, ImportTargetWriter, ImportWriteOptions, NormalizeOutcome, RowValues } from './target.js';

/**
 * F3-C7: saldo inicial das contas vindo de outro ERP (`conta`, `data`, `saldo`). Ajusta o saldo inicial
 * (`opening_balance_cents`) e a data de abertura SÓ de conta sem nenhum movimento de caixa (sem baixa,
 * transferência nem extrato conciliado): com movimento, o saldo inicial mudaria o saldo de dias já
 * fechados — a linha é recusada na prévia e a pessoa ajusta pela tela da conta (B4, com trilha).
 * A ordem certa da migração é: pessoas → saldos iniciais (data de corte) → contas a pagar e a receber.
 *
 * Desfazer volta o saldo e a abertura de ANTES da importação (guardados na linha da prévia), se a conta
 * continua sem movimento e com os valores importados; senão fica, com o motivo.
 *
 * F3-FIX8 (C): importar e desfazer emitem `finance.bank_account.opening_balance_set` na mesma transação (ADR-0003), o
 * mesmo evento da tela de contas (`accounting-events/opening-balance.event.ts`).
 */
const KEY_LABEL = 'conta';

export interface BankBalancesContext {
  kind: 'bank-opening-balances';
  today: string;
  actorId: string;
  access?: EffectiveAccess;
  accounts: ReadonlyArray<FinanceBankAccount & { hasMovement: boolean }>;
}

export interface BankBalanceRecord {
  accountId: string;
  openingDate: string;
  openingBalanceCents: number;
  previousOpeningDate: string;
  previousOpeningBalanceCents: number;
}

function canEditAccounts(context: BankBalancesContext): boolean {
  if (!context.access) return true;
  return decideAccess(context.actorId, context.access, { resource: 'bank_accounts', action: 'edit' }).allowed;
}

function inScope(context: BankBalancesContext, accountId: string): boolean {
  const access = context.access;
  if (!access || access.isOwner) return true;
  const ids = access.scopes?.bankAccountIds;
  return ids === 'all' || (Array.isArray(ids) && ids.some((id) => id.toLowerCase() === accountId.toLowerCase()));
}

export const bankOpeningBalancesTarget: ImportTargetDefinition = {
  target: 'bank-opening-balances',
  writer: 'bankBalances',
  normalize(values: RowValues, rawContext?: unknown): NormalizeOutcome {
    const errors = new RowErrors();
    const context = rawContext as BankBalancesContext | undefined;
    const accountCell = values.get('account');
    const fail = (key: string | null = null): NormalizeOutcome => ({ normalized: null, errors: errors.list, key, keyLabel: KEY_LABEL, keyColumn: accountCell?.column ?? null });
    if (!context || context.kind !== 'bank-opening-balances') {
      errors.add(undefined, 'account', 'Não deu para ler as contas da empresa agora. Envie a planilha de novo em instantes.');
      return fail();
    }
    if (!canEditAccounts(context)) errors.add(undefined, 'account', 'Seu perfil não pode alterar contas bancárias. Peça a quem administra o financeiro.', 'access_denied');

    const raw = text(values, 'account');
    let account: (typeof context.accounts)[number] | undefined;
    if (raw === undefined) {
      errors.add(accountCell, 'account', 'informe a conta (o nome como está no financeiro).', 'required');
    } else {
      const same = context.accounts.filter((item) => plainName(item.name) === plainName(raw));
      const active = same.filter((item) => item.active);
      if (active.length !== 1) {
        errors.add(accountCell, 'account', active.length > 1 ? `Há mais de uma conta "${raw}". Renomeie uma delas no financeiro.`
          : same.length > 0 ? `Conta "${raw}" está desativada. Reative no financeiro antes.`
            : `Conta "${raw}" não encontrada no financeiro. Cadastre a conta antes (Financeiro > Contas) ou corrija o nome.`, 'reference_unknown');
      } else {
        account = active[0]!;
        if (!inScope(context, account.id)) {
          errors.add(accountCell, 'account', `Conta "${account.name}" está fora do seu acesso. Peça a quem administra o financeiro.`, 'access_denied');
        } else if (account.hasMovement) {
          errors.add(accountCell, 'account', `Conta "${account.name}" já tem movimento: o saldo inicial não muda por planilha. Ajuste pela tela da conta.`);
        }
      }
    }
    const dateRaw = text(values, 'date');
    const openingDate = dateRaw === undefined ? undefined : parseSheetDate(dateRaw) ?? undefined;
    if (dateRaw === undefined) errors.add(values.get('date'), 'date', 'informe a data do saldo (dd/mm/aaaa).', 'required');
    else if (!openingDate) errors.add(values.get('date'), 'date', `data inválida ("${dateRaw}"). Use dd/mm/aaaa.`);
    else if (openingDate > context.today) errors.add(values.get('date'), 'date', `data no futuro (${brDate(openingDate)}). Use a data de corte (o último dia no outro sistema).`);
    const balance = money(values, 'balance', errors, { allowNegative: true });
    if (balance === undefined && text(values, 'balance') === undefined) errors.add(values.get('balance'), 'balance', 'informe o saldo (pode ser negativo).', 'required');

    const key = account ? `conta:${account.id}` : null;
    if (errors.list.length > 0 || !account || !openingDate || balance === undefined) return fail(key);
    const record: BankBalanceRecord = {
      accountId: account.id, openingDate, openingBalanceCents: balance,
      previousOpeningDate: account.openingDate, previousOpeningBalanceCents: account.openingBalanceCents,
    };
    return { normalized: record as unknown as Record<string, unknown>, errors: [], key, keyLabel: KEY_LABEL, keyColumn: accountCell?.column ?? null };
  },
};

export interface BankBalancesImportDeps<Tx, FTx> {
  read<T>(scope: ImportScope, work: (tx: FTx) => Promise<T>): Promise<T>;
  pick(tx: Tx): FTx;
  setup: FinanceSetupRepository<FTx>;
  probe: BankAccountLedgerProbe<FTx>;
  now?: () => Date;
  /**
   * F3-FIX8 (C): log de eventos contábeis. Padrão: o destino automático (transação do Postgres → accounting_events, na
   * MESMA transação do saldo; memória no app de teste), como a tela de contas.
   */
  events?: AccountingEventSink<FTx>;
}

/** Erro de bloco com código (o lote fica `parcial`/`falhou` com ele; nada do bloco fica gravado). */
class BankBalanceImportError extends Error {
  constructor(readonly code: 'BANK_ACCOUNT_HAS_MOVEMENT' | 'IMPORT_PREVIEW_STALE' | 'IMPORT_FINANCE_AUDIT_REQUIRED', message: string) {
    super(message);
    this.name = 'BankBalanceImportError';
  }
}

export function bankBalancesImportWriter<Tx, FTx>(deps: BankBalancesImportDeps<Tx, FTx>): ImportTargetWriter<Tx> {
  const events: AccountingEventSink<FTx> = deps.events ?? (new AutoAccountingEventSink(deps.now) as AccountingEventSink<FTx>);

  /**
   * F3-FIX8 (C, ADR-0003): saldo/abertura da conta mudou → `finance.bank_account.opening_balance_set` na MESMA transação,
   * com o builder único da tela de contas (id do fato pela conta, antes/depois e a versão `updated_at` de antes — sem
   * relógio). Sem mudança, nada.
   */
  async function openingBalanceEvent(tx: FTx, scope: FinanceScope, before: FinanceBankAccount, after: { openingBalanceCents: number; openingDate: string },
    actorId: string, auditAction: string): Promise<void> {
    if (!openingBalanceChanged(before, after)) return;
    await events.record(tx, openingBalanceAccountingEvent(scope, { before, after: { id: before.id, ...after }, actorId, auditAction,
      timeZone: await businessTimeZoneOf(deps.setup, tx, scope) }));
  }

  async function accountOf(tx: FTx, scope: FinanceScope, id: string): Promise<FinanceBankAccount | undefined> {
    return (await deps.setup.listBankAccounts(tx, scope)).find((account) => account.id === id.toLowerCase() || account.id === id);
  }

  /**
   * F3-FIX4 (3.1): trava a conta ANTES de ler saldo/abertura. Duas importações (ou importação × desfazer) da mesma
   * conta ficam em fila: a segunda só lê depois do commit da primeira e sai `IMPORT_PREVIEW_STALE` (ou "mudou
   * depois da importação") em vez de sobrescrever — o saldo, a trilha e o desfazer ficam coerentes.
   */
  async function lockAccount(tx: FTx, scope: FinanceScope, id: string): Promise<void> {
    await deps.setup.lockBankAccount(tx, scope, id, 'update');
  }

  /** FIX-F6-RISCO: várias contas, sempre na ordem do id (duas planilhas com as contas em ordem trocada se cruzavam). */
  async function lockAccounts(tx: FTx, scope: FinanceScope, ids: readonly string[]): Promise<void> {
    for (const id of [...new Set(ids.map((value) => value.toLowerCase()))].sort()) await lockAccount(tx, scope, id);
  }

  async function changedSinceImport(tx: FTx, scope: FinanceScope, id: string, record: BankBalanceRecord | undefined): Promise<boolean> {
    const summary = await deps.probe.cashSummary(tx, scope, id);
    if (summary.firstEntryDate !== null) return true;
    if (!record) return false;
    const account = await accountOf(tx, scope, id);
    return !account || account.openingBalanceCents !== record.openingBalanceCents || account.openingDate !== record.openingDate;
  }

  return {
    inUseMessage: 'A conta já tem movimento ou o saldo inicial mudou depois da importação: ficou como está. Ajuste pela tela da conta.',

    async context(scope, _rows, request: ImportContextRequest) {
      const accounts = await deps.read(scope, async (tx) => {
        const list = await deps.setup.listBankAccounts(tx, scope);
        return Promise.all(list.map(async (account) => ({ ...account, hasMovement: (await deps.probe.cashSummary(tx, scope, account.id)).firstEntryDate !== null })));
      });
      // F4-H5 (F3 B1): "hoje" da EMPRESA (fuso dela), não o de Brasília.
      const today = await deps.read(scope, async (tx) => businessToday(deps.now?.(), await businessTimeZoneOf(deps.setup, tx, scope)));
      const context: BankBalancesContext = {
        kind: 'bank-opening-balances', today, actorId: request.actorId, ...(request.access ? { access: request.access } : {}), accounts,
      };
      return context;
    },

    async findExisting() {
      // O saldo inicial não é cadastro novo: a conta sempre existe e a linha só ajusta o saldo dela.
      return new Map();
    },

    async createMany(tx, scope, records, actorId, _batchId, options) {
      if (!options?.audit) throw new BankBalanceImportError('IMPORT_FINANCE_AUDIT_REQUIRED', 'trilha de auditoria ausente');
      const ftx = deps.pick(tx);
      const ids: string[] = [];
      await lockAccounts(ftx, scope, records.map((raw) => (raw as unknown as BankBalanceRecord).accountId));
      for (const raw of records) {
        const record = raw as unknown as BankBalanceRecord;
        if ((await deps.probe.cashSummary(ftx, scope, record.accountId)).firstEntryDate !== null) {
          throw new BankBalanceImportError('BANK_ACCOUNT_HAS_MOVEMENT', 'A conta ganhou movimento depois da prévia.');
        }
        const before = await accountOf(ftx, scope, record.accountId);
        if (!before || before.openingBalanceCents !== record.previousOpeningBalanceCents || before.openingDate !== record.previousOpeningDate) {
          throw new BankBalanceImportError('IMPORT_PREVIEW_STALE', 'O saldo inicial da conta mudou depois da prévia. Envie a planilha de novo.');
        }
        await deps.setup.saveBankAccount(ftx, scope, { id: record.accountId, openingBalanceCents: record.openingBalanceCents, openingDate: record.openingDate }, actorId);
        await openingBalanceEvent(ftx, scope, before, { openingBalanceCents: record.openingBalanceCents, openingDate: record.openingDate }, actorId,
          'finance.bank_account.opening_import');
        await options.audit({
          action: 'finance.bank_account.opening_import', resource: 'fin_bank_accounts', recordId: record.accountId,
          summary: `Saldo inicial da conta "${before.name}" importado: ${brDate(record.openingDate)}.`,
          before: { openingBalanceCents: before.openingBalanceCents, openingDate: before.openingDate },
          after: { openingBalanceCents: record.openingBalanceCents, openingDate: record.openingDate },
          scope: { tenantId: scope.tenantId, companyId: scope.companyId },
        });
        ids.push(record.accountId);
      }
      return ids;
    },

    async update() {
      throw new Error('IMPORT_BANK_BALANCE_NO_UPDATE');
    },

    async getMany(scope, ids) {
      const wanted = new Set(ids.map((id) => id.toLowerCase()));
      const accounts = await deps.read(scope, (tx) => deps.setup.listBankAccounts(tx, scope));
      return new Map<string, ExistingRecord>(accounts.filter((account) => account.active && wanted.has(account.id.toLowerCase()))
        .map((account) => [account.id, { id: account.id, ownerId: account.createdBy }]));
    },

    async isReferenced(scope, id, tx, record) {
      const typed = record as unknown as BankBalanceRecord | undefined;
      if (tx === undefined) return deps.read(scope, (inner) => changedSinceImport(inner, scope, id, typed));
      const ftx = deps.pick(tx);
      await lockAccount(ftx, scope, id);
      return changedSinceImport(ftx, scope, id, typed);
    },

    async lockForRemoval(tx, scope, ids) {
      await lockAccounts(deps.pick(tx), scope, ids);
    },

    async remove(tx, scope, id, actorId, options?: ImportWriteOptions) {
      const record = options?.record as unknown as BankBalanceRecord | undefined;
      if (!record || !options?.audit) throw new BankBalanceImportError('IMPORT_FINANCE_AUDIT_REQUIRED', 'trilha ou registro da linha ausente');
      const ftx = deps.pick(tx);
      await lockAccount(ftx, scope, id);
      const before = await accountOf(ftx, scope, id);
      if (!before) return;
      // Trava tomada: se outra gravação mudou o saldo depois da conferência, não desfaz por cima dela.
      if (before.openingBalanceCents !== record.openingBalanceCents || before.openingDate !== record.openingDate) {
        throw new BankBalanceImportError('IMPORT_PREVIEW_STALE', 'O saldo inicial da conta mudou depois da importação. Ajuste pela tela da conta.');
      }
      await deps.setup.saveBankAccount(ftx, scope, { id: before.id, openingBalanceCents: record.previousOpeningBalanceCents, openingDate: record.previousOpeningDate }, actorId);
      await openingBalanceEvent(ftx, scope, before, { openingBalanceCents: record.previousOpeningBalanceCents, openingDate: record.previousOpeningDate }, actorId,
        'finance.bank_account.opening_import_undo');
      await options.audit({
        action: 'finance.bank_account.opening_import_undo', resource: 'fin_bank_accounts', recordId: before.id,
        summary: `Importação do saldo inicial da conta "${before.name}" desfeita.`,
        before: { openingBalanceCents: before.openingBalanceCents, openingDate: before.openingDate },
        after: { openingBalanceCents: record.previousOpeningBalanceCents, openingDate: record.previousOpeningDate },
        scope: { tenantId: scope.tenantId, companyId: scope.companyId },
      });
    },
  };
}
