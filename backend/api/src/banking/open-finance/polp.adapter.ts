/**
 * F3-D2: adaptador de Open Finance da Polp, API v2 ("via Celcoin"). A v1 foi descontinuada em
 * 28/11/2026; só a v2 é usada.
 *
 * Documentação pública conferida em 2026-12-03, sem login (resumo em evidencias/F03/D2/):
 *   Base:        https://api.polp.com.br/api/v2                     (https://polp.com.br/docs/celcoin)
 *   Autenticação: cabeçalhos `x-api-client` (UUID do client_id) e `x-api-secret`
 *                 (…/docs/celcoin/authentication); 401 credencial; 402 plano inativo; 403 conta pendente
 *   Instituições: GET /institutions (pública, `page`): id, name, status, type, credentials
 *   Consentimento v3: POST /consents com `x-consent-version: 3`; corpo institution_id, cpf, cnpj,
 *                 cliente_user_id, products (ACCOUNT…), redirectUrl; resposta id, status,
 *                 url_to_authenticate (uso único, abrir em até 1 min), url_to_authenticate_expires_at;
 *                 201 cria, 200 reaproveita, 409 com `reason` (…/docs/celcoin/v3/consents/create)
 *   Revogar:     DELETE /consents/{consent} (não exclui; v3 vira REVOKED)
 *   Contas:      GET /consents/{consent}/accounts — id, number, branch_code, check_digit, type
 *                 (CONTA_DEPOSITO_A_VISTA | CONTA_POUPANCA | CONTA_PAGAMENTO_PRE_PAGA), compe_code,
 *                 currency, balance.available_amount { amount "1500.00", currency } (…/consents/accounts)
 *   Transações:  GET /accounts/{account}/transactions — cursor (500 por página), fromDate/toDate;
 *                 id, transaction_name, transaction_date_time, credit_debit_type (CREDITO | DEBITO),
 *                 transaction_amount { amount, currency }, partie_cnpj_cpf, counterparty { name, alias,
 *                 tax_id } (…/docs/celcoin/accounts/transactions)
 *   Paginação:   por cursor; `?cursor=<next_cursor da resposta>`
 *   Aviso:       { event, resource, resource_id, query_parameters? }, SEM assinatura; o integrador
 *                 consulta a API em seguida (…/docs/celcoin/webhooks). Ruling K1→D2: o aviso é só
 *                 gatilho; os dados vêm sempre por consulta autenticada.
 *
 * BLOCKED ("aguardando documentação/credencial") — a documentação pública NÃO descreve, então nada
 * aqui inventa campo (lista em POLP_UNDOCUMENTED): o envelope JSON das respostas (onde ficam os itens
 * da listagem e o `next_cursor`; e se o objeto vem na raiz), o que a Polp acrescenta ao redirectUrl
 * no retorno do banco (não há "code" para trocar), o corpo de erro e o filtro da listagem de
 * consentimentos. Por isso criar link, trocar o retorno, listar contas e listar transações falham
 * fechado com BANKING_NOT_CONFIGURED ANTES de chamar a rede (criar consentimento consome a cota do
 * CPF/CNPJ). O que é só pedido + estado HTTP funciona: revogar e o teste de saúde. Os pedidos e os
 * mapeadores de registro estão prontos e testados para quando o envelope for confirmado no sandbox.
 */
import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { MoneyError, numericToCents } from '../../../../shared/src/money.js';
import {
  BankingProviderError,
  type BankingAccount,
  type BankingProvider,
  type BankingTransaction,
  type BankingWebhookEvent,
  type ConnectLinkInput,
  type ProviderHealth,
} from './banking-provider.port.js';
import {
  MAX_WEBHOOK_BYTES,
  OPEN_FINANCE_TIMEOUT_MS,
  UUID_PATTERN,
  discardBody,
  digitsOrNull,
  isRecord,
  normalizeBaseUrl,
  normalizeInstant,
  postedOnFrom,
  sendRequest,
  textOrNull,
  withDeadline,
  type OpenFinanceNetwork,
} from './http.js';

export const POLP_DEFAULT_BASE_URL = 'https://api.polp.com.br/api/v2';
export const POLP_DOCS_URL = 'https://polp.com.br/docs/celcoin';
export const POLP_DOCS_CHECKED_AT = '2026-12-03';

/** O que falta na documentação pública para o mapeamento real (BLOCKED até sandbox/credencial). */
export const POLP_UNDOCUMENTED = Object.freeze([
  'envelope JSON das respostas: chave dos itens da listagem e local do next_cursor; objeto na raiz ou embrulhado',
  'parâmetros que a Polp acrescenta ao redirectUrl no retorno do banco (não há código de autorização a trocar)',
  'formato do corpo de erro (só os estados HTTP e o `reason` do 409 são citados)',
  'filtro da listagem de consentimentos por cliente_user_id (para achar o consentimento pelo state)',
  'nome da instituição por consentimento (exige GET /institutions paginado, envelope não documentado)',
] as const);

const BLOCKED_MESSAGE = 'O Open Finance pela Polp está pronto, aguardando documentação/credencial: o formato das respostas da API v2 não é público. Nada foi enviado ao banco.';

const blocked = () => new BankingProviderError('BANKING_NOT_CONFIGURED', BLOCKED_MESSAGE);
const invalid = () => new BankingProviderError('BANKING_INVALID_RESPONSE');

const POLP_WEBHOOK_INFO = 'dz23.open-finance.polp.webhook.v1';

export interface PolpAdapterOptions {
  baseUrl?: string;
  network: OpenFinanceNetwork;
  clientId: string;
  clientSecret: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
}

/** Pedido de consentimento v3, exatamente como a documentação descreve (só monta; não envia). */
export function buildPolpConsentRequest(baseUrl: string, input: ConnectLinkInput): {
  method: 'POST';
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const institutionId = input.institutionId?.trim();
  const cpf = input.holder ? input.holder.cpf.replace(/\D/gu, '') : '';
  const cnpj = input.holder?.cnpj ? input.holder.cnpj.replace(/\D/gu, '') : null;
  if (!institutionId || cpf.length !== 11 || (cnpj !== null && cnpj.length !== 14)) {
    throw new BankingProviderError('BANKING_INVALID_REQUEST', 'A Polp exige a instituição e o CPF do titular (e o CNPJ, em conta de empresa). Escolha o banco e confira os documentos.');
  }
  if (input.state.length < 8 || input.state.length > 1024) throw new BankingProviderError('BANKING_INVALID_REQUEST');
  const body: Record<string, unknown> = { institution_id: institutionId, cpf };
  if (cnpj) body.cnpj = cnpj;
  body.cliente_user_id = input.state;
  body.products = ['ACCOUNT'];
  body.redirectUrl = input.redirectUrl;
  return {
    method: 'POST',
    url: `${baseUrl}/consents`,
    headers: { 'x-consent-version': '3', 'content-type': 'application/json', accept: 'application/json' },
    body,
  };
}

const ACCOUNT_KINDS: Readonly<Record<string, BankingAccount['kind']>> = Object.freeze({
  CONTA_DEPOSITO_A_VISTA: 'corrente',
  CONTA_POUPANCA: 'poupanca',
  CONTA_PAGAMENTO_PRE_PAGA: 'outro',
});

function centsOf(amount: unknown, options: { allowNegative: boolean }): number {
  if (!isRecord(amount) || typeof amount.amount !== 'string' || amount.currency !== 'BRL') throw invalid();
  if (!/^-?\d{1,15}(\.\d{1,2})?$/u.test(amount.amount)) throw invalid();
  let cents: number | null;
  try {
    cents = numericToCents(amount.amount);
  } catch (error) {
    if (error instanceof MoneyError) throw invalid();
    throw error;
  }
  if (cents === null || (!options.allowNegative && cents < 0)) throw invalid();
  return cents;
}

/** Conta da Polp (campos da raiz; `identification` é legado) → `BankingAccount`. */
export function mapPolpAccount(record: unknown, institutionName: string): BankingAccount {
  if (!isRecord(record)) throw invalid();
  const id = textOrNull(record.id, 100);
  const type = typeof record.type === 'string' ? ACCOUNT_KINDS[record.type] : undefined;
  if (!id || !type) throw invalid();
  const number = textOrNull(record.number, 40);
  const checkDigit = textOrNull(record.check_digit, 5);
  const balance = isRecord(record.balance) ? record.balance : null;
  return {
    providerAccountId: id,
    bankCode: textOrNull(record.compe_code, 10),
    bankName: institutionName,
    branch: textOrNull(record.branch_code, 20),
    number: number ? (checkDigit ? `${number}-${checkDigit}` : number) : null,
    kind: type,
    balanceCents: balance ? centsOf(balance.available_amount, { allowNegative: true }) : null,
    balanceAt: balance ? textOrNull(balance.update_date_time, 40) ?? textOrNull(balance.updated_at, 40) : null,
  };
}

/** Transação da conta na Polp → `BankingTransaction` (crédito positivo, débito negativo). */
export function mapPolpTransaction(record: unknown): BankingTransaction {
  if (!isRecord(record)) throw invalid();
  const id = textOrNull(record.id, 200);
  const description = textOrNull(record.transaction_name, 500);
  const postedOn = typeof record.transaction_date_time === 'string' ? postedOnFrom(record.transaction_date_time) : null;
  const direction = record.credit_debit_type === 'CREDITO' ? 1 : record.credit_debit_type === 'DEBITO' ? -1 : 0;
  if (!id || !description || !postedOn || direction === 0) throw invalid();
  const cents = centsOf(record.transaction_amount, { allowNegative: false });
  const counterparty = isRecord(record.counterparty) ? record.counterparty : null;
  return {
    providerTxId: id,
    postedOn,
    amountCents: direction * cents,
    description,
    counterpartyName: counterparty ? textOrNull(counterparty.name) ?? textOrNull(counterparty.alias) : null,
    counterpartyDocument: digitsOrNull(record.partie_cnpj_cpf) ?? (counterparty ? digitsOrNull(counterparty.tax_id) : null),
  };
}

function webhookRejected(): BankingProviderError {
  return new BankingProviderError('BANKING_WEBHOOK_SIGNATURE_INVALID');
}

/** Aviso da Polp (sem assinatura): confere o formato documentado e devolve o evento da porta. */
export function parsePolpWebhook(rawBody: Buffer, now: () => Date): BankingWebhookEvent {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || rawBody.length > MAX_WEBHOOK_BYTES) throw webhookRejected();
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw webhookRejected();
  }
  if (!isRecord(payload)) throw webhookRejected();
  const { event, resource } = payload;
  const resourceId = payload.resource_id;
  const query = payload.query_parameters;
  if (typeof event !== 'string' || !/^[a-z_]{1,40}(\.[a-z_]{1,40})?$/u.test(event)) throw webhookRejected();
  if (typeof resource !== 'string' || !/^[a-z_-]{1,40}$/u.test(resource)) throw webhookRejected();
  if (typeof resourceId !== 'string' || !UUID_PATTERN.test(resourceId)) throw webhookRejected();
  if (query !== undefined && query !== null && (typeof query !== 'string' || query.length > 1000)) throw webhookRejected();

  let occurredAt: string | null = null;
  if (typeof query === 'string') {
    const params = new URLSearchParams(query);
    const until = params.get('toUpdatedAt') ?? params.get('toCreatedAt');
    occurredAt = until ? normalizeInstant(until) : null;
  }
  const digest = createHash('sha256').update(rawBody).digest('hex');
  const isTransactions = event === 'accounts.transactions';
  return {
    eventId: deterministicUuid(POLP_WEBHOOK_INFO, [digest]),
    type: isTransactions ? 'transactions.created' : 'item.updated',
    itemId: !isTransactions && resource === 'consents' ? resourceId.toLowerCase() : null,
    providerAccountId: resource === 'accounts' ? resourceId.toLowerCase() : null,
    occurredAt: occurredAt ?? now().toISOString(),
  };
}

function polpStatusError(status: number): BankingProviderError {
  if (status === 401 || status === 403) return new BankingProviderError('BANKING_AUTH');
  if (status === 402) return new BankingProviderError('BANKING_AUTH', 'O plano do DZ23 na Polp está inativo ou com fatura em atraso. Nada foi gravado; avise o administrador.');
  if (status === 410) return new BankingProviderError('BANKING_CONSENT_EXPIRED');
  if (status === 429 || status >= 500) return new BankingProviderError('BANKING_UNAVAILABLE');
  return invalid();
}

export class PolpBankingAdapter implements BankingProvider {
  readonly id = 'polp' as const;
  private readonly baseUrl: string;
  private readonly network: OpenFinanceNetwork;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly now: () => Date;

  constructor(options: PolpAdapterOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? POLP_DEFAULT_BASE_URL, options.network, 'POLP');
    if (!options.clientId || !options.clientSecret) throw new Error('POLP_CREDENTIALS_REQUIRED');
    this.network = options.network;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.timeoutMs = options.timeoutMs ?? OPEN_FINANCE_TIMEOUT_MS;
    this.fetchImpl = options.fetch;
    this.now = options.now ?? (() => new Date());
  }

  // BLOCKED: o pedido está pronto (buildPolpConsentRequest), mas a resposta (envelope) não é pública
  // e criar consentimento consome a cota do titular. Falha antes de sair qualquer pedido.
  async createConnectLink(input: ConnectLinkInput): Promise<{ url: string; expiresAt: string }> {
    buildPolpConsentRequest(this.baseUrl, input);
    throw blocked();
  }

  // BLOCKED: a Polp não devolve código para trocar; o retorno do banco não está documentado.
  async exchangeCallback(_input: { state: string; code: string }): Promise<{ itemId: string; consentExpiresAt: string | null }> {
    throw blocked();
  }

  // BLOCKED: envelope da listagem e nome da instituição (mapeador pronto: mapPolpAccount).
  async listAccounts(_itemId: string): Promise<BankingAccount[]> {
    throw blocked();
  }

  // BLOCKED: envelope e next_cursor (mapeador pronto: mapPolpTransaction).
  async listTransactions(_input: { itemId: string; providerAccountId: string; from: string; to: string; cursor?: string }): Promise<{ transactions: BankingTransaction[]; nextCursor: string | null }> {
    throw blocked();
  }

  async revoke(itemId: string): Promise<void> {
    if (!UUID_PATTERN.test(itemId)) throw new BankingProviderError('BANKING_INVALID_REQUEST');
    await withDeadline(this.timeoutMs, async (deadline) => {
      const response = await sendRequest({
        network: this.network,
        fetchImpl: this.fetchImpl,
        url: new URL(`${this.baseUrl}/consents/${encodeURIComponent(itemId)}`),
        init: { method: 'DELETE', headers: this.authHeaders() },
        deadline,
      });
      await discardBody(response);
      // 404: consentimento já excluído pela retenção da Polp — para o DZ23 é "revogado".
      if (response.ok || response.status === 404) return;
      throw polpStatusError(response.status);
    });
  }

  verifyWebhook(rawBody: Buffer, _headers: Readonly<Record<string, string | undefined>>): BankingWebhookEvent {
    // A Polp não assina o aviso (documentação de webhooks). Quem recebe (D3) exige o token secreto no
    // caminho e trata o evento só como gatilho de consulta autenticada.
    return parsePolpWebhook(rawBody, this.now);
  }

  async healthCheck(): Promise<ProviderHealth> {
    const started = Date.now();
    const checkedAt = this.now().toISOString();
    try {
      const status = await withDeadline(this.timeoutMs, async (deadline) => {
        const response = await sendRequest({
          network: this.network,
          fetchImpl: this.fetchImpl,
          url: new URL(`${this.baseUrl}/institutions`),
          // Rota pública da documentação: não leva credencial nem toca em dado de cliente.
          init: { method: 'GET', headers: { accept: 'application/json' } },
          deadline,
        });
        await discardBody(response);
        return response.status;
      });
      const latencyMs = Date.now() - started;
      if (status >= 200 && status < 300) {
        return { status: 'degradado', checkedAt, latencyMs, message: 'A API da Polp respondeu, mas a leitura de contas e extratos está aguardando documentação/credencial.' };
      }
      return { status: 'falha', checkedAt, latencyMs, message: `A API da Polp respondeu com erro (HTTP ${status}).` };
    } catch (error) {
      const message = error instanceof BankingProviderError && error.code === 'BANKING_TIMEOUT'
        ? 'A API da Polp não respondeu no prazo.'
        : 'Não foi possível falar com a API da Polp.';
      return { status: 'falha', checkedAt, latencyMs: Date.now() - started, message };
    }
  }

  private authHeaders(): Record<string, string> {
    return { 'x-api-client': this.clientId, 'x-api-secret': this.clientSecret, accept: 'application/json' };
  }
}
