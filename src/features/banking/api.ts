/**
 * F3-I2 — contas bancárias, saldos, transferências e conexão do banco (Open Finance).
 *
 * Consome (servidor):
 *   GET|POST /api/finance/bank-accounts, PATCH /api/finance/bank-accounts/:id          (F3-B4)
 *   GET /api/finance/balances                                                         (F3-B6)
 *   POST /api/finance/transfers                                                        (F3-B5)
 *   GET|POST /api/finance/bank-connections, /callback, /:id/accounts, /:id/sync, DELETE /:id (F3-D3)
 *   GET /api/finance/titles?bankAccountId=… (movimentos da conta, com a tarifa do provedor)   (F3-B5)
 *
 * Só leitura e escrita HTTP: quem decide o acesso é o servidor. Dinheiro sempre em centavos
 * inteiros (`*Cents`) e datas `AAAA-MM-DD`, como a API devolve.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { formatCents, formatDateBR, type BankAccountKind } from "./format";

export type { BankAccountKind } from "./format";

export interface BankAccount {
  id: string;
  name: string;
  kind: BankAccountKind;
  bankCode: string | null;
  branch: string | null;
  accountNumber: string | null;
  openingBalanceCents: number;
  /** AAAA-MM-DD. */
  openingDate: string;
  isDefault: boolean;
  active: boolean;
}

/** Corpo do cadastro (a chave de idempotência vai separada). */
export interface BankAccountCreateBody {
  name: string;
  kind: BankAccountKind;
  bankCode?: string | null;
  branch?: string | null;
  accountNumber?: string | null;
  openingBalanceCents?: number;
  openingDate?: string;
  isDefault?: boolean;
}

/** Alteração: só o que mudou (o servidor recusa corpo vazio). */
export type BankAccountPatchBody = Partial<BankAccountCreateBody> & { active?: boolean };

export interface BalanceRow {
  bankAccountId: string;
  name: string;
  kind: BankAccountKind;
  balanceCents: number;
  /** AAAA-MM-DD: o "hoje" da empresa quando a data não foi pedida. */
  asOf: string;
  lastEntryAt: string | null;
}

export interface BalancesResult {
  accounts: BalanceRow[];
  totalCents: number;
  /** O perfil vê só parte das contas: o total soma só o visível. */
  partial: boolean;
}

export type BankConnectionStatus = "pendente" | "ativa" | "expirada" | "erro" | "revogada";

export interface ProviderAccount {
  providerAccountId: string;
  bankCode: string | null;
  bankName: string;
  branch: string | null;
  number: string | null;
  kind: "corrente" | "poupanca" | "cartao_credito" | "outro";
}

export interface BankConnection {
  id: string;
  provider: string;
  status: BankConnectionStatus;
  institutionName: string | null;
  providerAccounts: ProviderAccount[];
  accounts: Array<{ providerAccountId: string; bankAccountId: string }>;
  consentGrantedAt: string | null;
  consentGrantedBy: string | null;
  consentExpiresAt: string | null;
  consentRevokedAt: string | null;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastErrorCode: string | null;
  syncRequested: boolean;
  /** Próxima ação em português, escrita pelo servidor. */
  nextAction: string | null;
  createdAt: string;
}

export interface ConnectionStart {
  connectionId: string;
  url: string;
  expiresAt: string;
}

export interface ConnectionCallbackResult {
  connectionId: string;
  accounts: ProviderAccount[];
  redirectTo: string;
}

export interface AccountLink {
  providerAccountId: string;
  /** Id de uma conta do DZ23 ou "nova" (cria a conta a partir da do banco). */
  bankAccountId: string;
}

export interface SyncResult {
  inserted: number;
  duplicates: number;
  probableDuplicates: number;
}

export interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  transferDate: string;
  description: string;
}

/** Linha de movimento da conta (título pago ou recebido nela). */
export interface AccountMovement {
  installmentId: string;
  documentId: string;
  direction: "receber" | "pagar";
  description: string;
  partyName: string | null;
  dueDate: string;
  paidCents: number;
  amountCents: number;
  status: string;
  origin: string;
  originLabel: string;
}

/** O servidor responde `{ success, data }`; aqui sai só o `data`. */
export function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

const QUIET = { skipGlobalErrorHandler: true } as const;

function enc(value: string): string {
  return encodeURIComponent(value);
}

function asList<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/* ------------------------------------------------------------------------------------------------
 * Contas
 * ---------------------------------------------------------------------------------------------- */

/** Todas as contas da empresa (ativas e desativadas) que o perfil enxerga. */
export async function listBankAccounts(): Promise<BankAccount[]> {
  const data = unwrap<{ items?: unknown }>(await api.get("/api/finance/bank-accounts", { ...QUIET }));
  return asList<BankAccount>(data?.items);
}

export async function createBankAccount(body: BankAccountCreateBody, idempotencyKey: string): Promise<BankAccount> {
  const data = unwrap<{ bankAccount: BankAccount }>(await api.post("/api/finance/bank-accounts", { idempotencyKey, ...body }, { ...QUIET }));
  return data.bankAccount;
}

export async function updateBankAccount(id: string, patch: BankAccountPatchBody): Promise<BankAccount> {
  const data = unwrap<{ bankAccount: BankAccount }>(await api.patch(`/api/finance/bank-accounts/${enc(id)}`, patch, { ...QUIET }));
  return data.bankAccount;
}

/** Desativa a conta (o servidor recusa com 409 se ainda houver saldo). Pede `bank_accounts.delete`. */
export async function deactivateBankAccount(id: string): Promise<BankAccount> {
  const data = unwrap<{ bankAccount: BankAccount }>(await api.post(`/api/finance/bank-accounts/${enc(id)}/deactivate`, {}, { ...QUIET }));
  return data.bankAccount;
}

/* ------------------------------------------------------------------------------------------------
 * Saldos
 * ---------------------------------------------------------------------------------------------- */

export async function getBalances(date?: string): Promise<BalancesResult> {
  const data = unwrap<Partial<BalancesResult>>(await api.get("/api/finance/balances", { query: date ? { date } : {}, ...QUIET }));
  const accounts = asList<BalanceRow>(data?.accounts);
  return {
    accounts,
    totalCents: typeof data?.totalCents === "number" ? data.totalCents : accounts.reduce((sum, row) => sum + row.balanceCents, 0),
    partial: data?.partial === true,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Transferências
 * ---------------------------------------------------------------------------------------------- */

export async function createTransfer(input: TransferInput, idempotencyKey: string): Promise<{ transferId: string | null }> {
  const data = unwrap<{ transfer?: { id?: string } }>(
    await api.post("/api/finance/transfers", { ...input, idempotencyKey }, { ...QUIET }),
  );
  return { transferId: data?.transfer?.id ?? null };
}

/* ------------------------------------------------------------------------------------------------
 * Conexões do banco (Open Finance)
 * ---------------------------------------------------------------------------------------------- */

export async function listBankConnections(): Promise<BankConnection[]> {
  const data = unwrap<{ items?: unknown }>(await api.get("/api/finance/bank-connections", { ...QUIET }));
  return asList<BankConnection>(data?.items);
}

export interface ConnectionHolder {
  cpf: string;
  cnpj?: string | null;
}

export async function startBankConnection(input: { institutionId?: string; holder?: ConnectionHolder } = {}): Promise<ConnectionStart> {
  return unwrap<ConnectionStart>(await api.post("/api/finance/bank-connections", input, { ...QUIET }));
}

export async function completeBankConnection(input: { state: string; code: string }): Promise<ConnectionCallbackResult> {
  return unwrap<ConnectionCallbackResult>(await api.post("/api/finance/bank-connections/callback", input, { ...QUIET }));
}

export async function linkConnectionAccounts(connectionId: string, links: AccountLink[]): Promise<BankConnection> {
  return unwrap<BankConnection>(await api.post(`/api/finance/bank-connections/${enc(connectionId)}/accounts`, { links }, { ...QUIET }));
}

export async function syncBankConnection(connectionId: string): Promise<SyncResult> {
  return unwrap<SyncResult>(await api.post(`/api/finance/bank-connections/${enc(connectionId)}/sync`, {}, { ...QUIET }));
}

export async function revokeBankConnection(connectionId: string): Promise<void> {
  await api.delete(`/api/finance/bank-connections/${enc(connectionId)}`, { ...QUIET });
}

/* ------------------------------------------------------------------------------------------------
 * Movimentos da conta
 * ---------------------------------------------------------------------------------------------- */

/**
 * Títulos já pagos ou recebidos na conta (inclui a tarifa do provedor de cobrança, origem `cobranca`).
 * O servidor ainda não tem extrato do razão por conta: esta é a leitura que existe hoje.
 */
export async function listAccountMovements(bankAccountId: string): Promise<AccountMovement[]> {
  const data = unwrap<{ items?: unknown }>(
    await api.get("/api/finance/titles", { query: { bankAccountId, status: "paga", pageSize: 30 }, ...QUIET }),
  );
  return asList<AccountMovement>(data?.items);
}

/* ------------------------------------------------------------------------------------------------
 * Erros em português, com a próxima ação
 * ---------------------------------------------------------------------------------------------- */

export interface BankingErrorInfo {
  message: string;
  serverCode?: string;
  /** Provedor do Open Finance sem credencial: "Pronto, aguardando credencial". */
  waitingCredential: boolean;
  /** Autorização do banco vencida: reconectar. */
  consentExpired: boolean;
  /** Campo do formulário a que o erro se refere. */
  field?: "openingDate";
}

export const WAITING_CREDENTIAL = "Pronto, aguardando credencial";

const GENERIC = "Não foi possível concluir. Tente de novo.";
const OFFLINE = "Sem conexão com o servidor. Confira a internet e tente de novo.";

export function serverCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const code = error.details?.serverCode;
  return typeof code === "string" ? code : undefined;
}

export function bankingErrorInfo(error: unknown): BankingErrorInfo {
  if (!(error instanceof ApiError)) return { message: GENERIC, waitingCredential: false, consentExpired: false };
  const serverCode = serverCodeOf(error);
  const base = { ...(serverCode ? { serverCode } : {}), waitingCredential: false, consentExpired: false };
  switch (serverCode) {
    case "BANKING_NOT_CONFIGURED":
      return {
        ...base,
        waitingCredential: true,
        message: `${WAITING_CREDENTIAL}. A conexão automática com o banco está pronta e espera a credencial do provedor; quem administra a empresa configura em Configurações › Integrações.`,
      };
    case "BANK_ACCOUNT_OPENING_AFTER_ENTRIES": {
      const first = error.details?.firstEntryDate;
      const when = typeof first === "string" ? formatDateBR(first) : null;
      return {
        ...base,
        field: "openingDate",
        message: when
          ? `A abertura não pode ser depois do primeiro lançamento. O primeiro lançamento desta conta é de ${when}: escolha essa data ou uma anterior.`
          : "A abertura não pode ser depois do primeiro lançamento da conta. Escolha uma data anterior.",
      };
    }
    case "BANK_ACCOUNT_HAS_BALANCE": {
      const cents = error.details?.balanceCents;
      const left = typeof cents === "number" ? ` (${formatCents(cents)})` : "";
      return { ...base, message: `Esta conta ainda tem saldo${left}. Transfira o saldo para outra conta antes de desativar.` };
    }
    case "BANKING_CONSENT_EXPIRED":
      return { ...base, consentExpired: true, message: "A autorização do banco venceu. Reconecte o banco para voltar a receber o extrato." };
    default:
      break;
  }
  if (error.code === "forbidden" && !serverCode) return { ...base, message: "O seu perfil não permite esta ação. Peça a quem administra a empresa." };
  if (error.code === "network" || error.code === "timeout") return { ...base, message: OFFLINE };
  return { ...base, message: error.message || GENERIC };
}
