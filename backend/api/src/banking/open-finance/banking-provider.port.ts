/**
 * F3-D2: porta de Open Finance (`BankingProvider`). Conecta a conta bancária da empresa por um
 * agregador (Polp v2, escolhido na K1; simulador local nos testes), lista contas e transações e
 * recebe o aviso do provedor. Sem lógica de negócio: a D3 guarda conexões e sincroniza; a D1 grava as
 * linhas do extrato.
 *
 * Valores em centavos inteiros (saída sempre positiva para crédito e negativa para débito); datas de
 * lançamento `AAAA-MM-DD` no dia de São Paulo; instantes ISO 8601. Nenhum método devolve segredo.
 *
 * Diferenças da interface do plano (registradas no relatório da D2):
 *  - `createConnectLink` aceita `institutionId` e `holder` opcionais: a Polp exige a instituição e o
 *    CPF (e o CNPJ, em conta PJ) para criar o consentimento; o simulador ignora os dois.
 *  - `BankingWebhookEvent.itemId` pode ser `null` e há `providerAccountId`: o aviso de transações da
 *    Polp (`accounts.transactions`) traz o id da CONTA, não o do consentimento.
 *  - Código a mais `BANKING_INVALID_REQUEST` (422): pedido que o provedor recusaria (código de
 *    autorização reusado, instituição ou CPF faltando, id fora do formato).
 */

import type { ProviderHealth } from '../../integrations/provider-health.types.js';

export type { ProviderHealth };

export type BankingProviderId = 'simulador' | 'polp';

export interface BankingAccount {
  providerAccountId: string;
  bankCode: string | null;
  bankName: string;
  branch: string | null;
  number: string | null;
  kind: 'corrente' | 'poupanca' | 'cartao_credito' | 'outro';
  balanceCents: number | null;
  balanceAt: string | null;
}

export interface BankingTransaction {
  providerTxId: string;
  postedOn: string;
  amountCents: number;
  description: string;
  counterpartyName: string | null;
  counterpartyDocument: string | null;
}

export type BankingWebhookEventType = 'item.updated' | 'item.error' | 'item.consent_expiring' | 'transactions.created';

export type BankingWebhookEvent = {
  eventId: string;
  type: BankingWebhookEventType;
  /** Id do consentimento/conexão no provedor; `null` quando o aviso só traz a conta. */
  itemId: string | null;
  /** Conta do provedor citada no aviso (aviso de transações), senão `null`. */
  providerAccountId: string | null;
  occurredAt: string;
};

export interface ConnectLinkInput {
  /** Valor opaco da D3 (amarra empresa + usuário + prazo); volta no retorno do banco. */
  state: string;
  redirectUrl: string;
  /** Instituição escolhida (obrigatória na Polp: id de GET /institutions). */
  institutionId?: string;
  /** Titular (obrigatório na Polp): CPF do titular ou do representante e CNPJ da empresa em conta PJ. */
  holder?: { cpf: string; cnpj?: string | null };
}

export interface BankingProvider {
  readonly id: BankingProviderId;
  createConnectLink(input: ConnectLinkInput): Promise<{ url: string; expiresAt: string }>;
  exchangeCallback(input: { state: string; code: string }): Promise<{ itemId: string; consentExpiresAt: string | null }>;
  listAccounts(itemId: string): Promise<BankingAccount[]>;
  listTransactions(input: { itemId: string; providerAccountId: string; from: string; to: string; cursor?: string }):
    Promise<{ transactions: BankingTransaction[]; nextCursor: string | null }>;
  revoke(itemId: string): Promise<void>;
  /** Assinatura (ou formato, quando o provedor não assina) inválida → BANKING_WEBHOOK_SIGNATURE_INVALID (400). */
  verifyWebhook(rawBody: Buffer, headers: Readonly<Record<string, string | undefined>>): BankingWebhookEvent;
  /** Nunca consulta dado de cliente nem gera custo; nunca lança. */
  healthCheck(): Promise<ProviderHealth>;
}

export const BANKING_ERROR_CODES = [
  'BANKING_NOT_CONFIGURED',
  'BANKING_AUTH',
  'BANKING_CONSENT_EXPIRED',
  'BANKING_TIMEOUT',
  'BANKING_UNAVAILABLE',
  'BANKING_INVALID_RESPONSE',
  'BANKING_WEBHOOK_SIGNATURE_INVALID',
  'BANKING_INVALID_REQUEST',
] as const;

export type BankingErrorCode = (typeof BANKING_ERROR_CODES)[number];

const DEFAULTS: Readonly<Record<BankingErrorCode, { statusCode: number; message: string }>> = Object.freeze({
  BANKING_NOT_CONFIGURED: {
    statusCode: 503,
    message: 'O Open Finance está pronto, aguardando credencial. Peça ao administrador para configurar o provedor em Configurações > Integrações.',
  },
  BANKING_AUTH: {
    statusCode: 502,
    message: 'O provedor de Open Finance recusou a credencial do DZ23 (ou o plano está inativo). Nada foi gravado; avise o administrador.',
  },
  BANKING_CONSENT_EXPIRED: {
    statusCode: 409,
    message: 'A autorização do banco venceu ou foi revogada. Reconecte a conta em Bancos para voltar a sincronizar.',
  },
  BANKING_TIMEOUT: {
    statusCode: 504,
    message: 'O banco não respondeu em 10 segundos. Nada foi gravado; tente de novo em alguns minutos.',
  },
  BANKING_UNAVAILABLE: {
    statusCode: 503,
    message: 'O provedor de Open Finance está fora do ar agora. Nada foi gravado; tente de novo mais tarde.',
  },
  BANKING_INVALID_RESPONSE: {
    statusCode: 502,
    message: 'O provedor de Open Finance devolveu dados em formato inesperado. Nada foi gravado; avise o suporte do DZ23.',
  },
  BANKING_WEBHOOK_SIGNATURE_INVALID: {
    statusCode: 400,
    message: 'Aviso do provedor recusado.',
  },
  BANKING_INVALID_REQUEST: {
    statusCode: 422,
    message: 'O pedido ao banco está incompleto ou já foi usado. Comece a conexão de novo pela tela de Bancos.',
  },
});

export class BankingProviderError extends Error {
  readonly code: BankingErrorCode;
  readonly statusCode: number;

  constructor(code: BankingErrorCode, message?: string, statusCode?: number) {
    super(message ?? DEFAULTS[code].message);
    this.name = 'BankingProviderError';
    this.code = code;
    this.statusCode = statusCode ?? DEFAULTS[code].statusCode;
  }
}

export function isBankingProviderError(value: unknown): value is BankingProviderError {
  return value instanceof BankingProviderError;
}
