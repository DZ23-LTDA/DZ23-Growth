/**
 * F3-D2: simulador LOCAL de Open Finance (agregador), no contrato HTTP do SimulatorBankingAdapter
 * (api/src/banking/open-finance/simulator-banking.adapter.ts). Os registros de conta e de transação
 * usam os campos documentados da Polp v2 (https://polp.com.br/docs/celcoin, conferido em 2026-12-03):
 * conta { id, consent_id, number, branch_code, check_digit, type, compe_code, subtype, currency,
 * balance { available_amount { amount, currency }, update_date_time } } e transação { id, account_id,
 * transaction_name, transaction_date_time, type, credit_debit_type, transaction_amount, partie_cnpj_cpf,
 * counterparty { name, alias, tax_id } }. Envelope, retorno do banco (code) e assinatura do aviso são
 * do contrato do simulador (a Polp não os publica).
 *
 *   GET    /v1/health                         saúde (exige credencial; sem dado de cliente)
 *   POST   /v1/connect-links                  { state, redirect_url } → { url, expires_at }
 *   GET    /__sim/authorize?state&bank&scenario[&format=json]
 *                                             "o cliente autoriza no banco": 302 para redirect_url
 *                                             ?state&code (ou JSON { redirect_to, code, item_id })
 *   POST   /v1/items/exchange                 { state, code } → { item_id, consent_expires_at }
 *   GET    /v1/items/{item}/accounts          { institution: { id, name, compe_code }, data }
 *   GET    /v1/accounts/{conta}/transactions?item_id&fromDate&toDate&cursor  { data, next_cursor }
 *   DELETE /v1/items/{item}                   revoga (leituras seguintes → 410 consent_revoked)
 *   GET    /__sim/banks                       bancos, contas e transações sintéticas
 *   POST   /__sim/items                       { bank, scenario? } → cria item direto (testes/E2E)
 *   POST   /__sim/items/{item}/transactions   { account_id, transactions: [{ posted_on, amount_cents,
 *                                             description, counterparty_name?, counterparty_document? }] }
 *                                             acrescenta linhas e dispara aviso ASSINADO com o segredo
 *                                             (OPEN_FINANCE_WEBHOOK_SECRET) para a URL configurada
 *   POST   /__sim/webhook-url                 { url } troca a URL do aviso (só loopback)
 *
 * Cenários pelo SUFIXO do item (escolhido no authorize por `scenario`): `-expira` → 409
 * consent_expired; `-lento` → atrasa 12 s (padrão; mais que o prazo de 10 s do adaptador); `-falha` →
 * 503. Dados 100% sintéticos. Escuta só em 127.0.0.1. Nunca em produção (o ambiente recusa).
 *
 * Uso: npm --prefix backend run simulador:open-finance  (porta OPEN_FINANCE_SIMULATOR_PORT ou --port,
 * padrão 4620), depois OPEN_FINANCE_PROVIDER=simulador OPEN_FINANCE_API_BASE_URL=http://127.0.0.1:4620.
 * A URL do aviso vem de --webhook-url ou OPEN_FINANCE_SIMULATOR_WEBHOOK_URL.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OPEN_FINANCE_SIGNATURE_HEADER,
  OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_ID,
  OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_SECRET,
  OPEN_FINANCE_SIMULATOR_DEFAULT_WEBHOOK_SECRET,
  signOpenFinanceWebhook,
} from '../../api/src/banking/open-finance/simulator-banking.adapter.js';

type LoopbackTarget = { port: number; path: string };

/** Decompõe uma URL de loopback em porta (número) e caminho simples; recusa o resto. */
function toLoopbackTarget(url: string): LoopbackTarget {
  const parsed = new URL(url);
  const port = Number.parseInt(parsed.port || (parsed.protocol === 'https:' ? '443' : '80'), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('OPEN_FINANCE_SIMULATOR_WEBHOOK_URL_MUST_BE_LOOPBACK');
  const path = parsed.pathname || '/';
  if (!/^\/[A-Za-z0-9._~\-/]*$/u.test(path)) throw new Error('OPEN_FINANCE_SIMULATOR_WEBHOOK_URL_MUST_BE_LOOPBACK');
  return { port, path };
}

export { OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_ID, OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_SECRET, OPEN_FINANCE_SIMULATOR_DEFAULT_WEBHOOK_SECRET };

const MAX_DELAY_MS = 30_000;
const MAX_BODY_BYTES = 256 * 1024;
const LINK_TTL_MS = 10 * 60 * 1000;
const CONSENT_TTL_DAYS = 365;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/u;

export type OpenFinanceScenario = 'expira' | 'lento' | 'falha';

export type OpenFinanceSimulatorRequest = {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
};

export type SimulatedTransactionInput = {
  postedOn: string;
  amountCents: number;
  description: string;
  counterpartyName?: string | null;
  counterpartyDocument?: string | null;
};

export interface OpenFinanceSimulator {
  url: string;
  readonly requests: readonly OpenFinanceSimulatorRequest[];
  /** Faz o papel do cliente autorizando no banco (segue o link do adaptador). */
  approve(linkUrl: string, options: { bank: string; scenario?: OpenFinanceScenario }): Promise<{ redirectTo: string; code: string; itemId: string }>;
  /** Acrescenta transações e dispara o aviso assinado. */
  addTransactions(itemId: string, accountId: string, transactions: readonly SimulatedTransactionInput[]): Promise<{ added: number; webhook: { delivered: boolean; status: number | null } }>;
  setWebhookUrl(url: string | null): void;
  close(): Promise<void>;
}

type PolpAccountRecord = Record<string, unknown> & { id: string };
type PolpTransactionRecord = Record<string, unknown> & { id: string; postedOn: string };
type SimAccount = { record: PolpAccountRecord; transactions: PolpTransactionRecord[] };
type SimItem = { id: string; bankId: string; scenario: OpenFinanceScenario | null; revoked: boolean; accounts: SimAccount[] };

type BankFixture = {
  id: string;
  name: string;
  compeCode: string;
  accounts: Array<{ suffix: string; type: 'CONTA_DEPOSITO_A_VISTA' | 'CONTA_POUPANCA'; number: string; checkDigit: string; balanceCents: number; transactions: SimulatedTransactionInput[] }>;
};

/** Bancos e movimentos SINTÉTICOS (nenhum dado real). Documento 11222333000181 é o CNPJ de exemplo. */
export const OPEN_FINANCE_SIMULATED_BANKS: readonly BankFixture[] = Object.freeze([
  {
    id: 'banco-simulado',
    name: 'Banco Simulado S.A.',
    compeCode: '999',
    accounts: [
      {
        suffix: 'cc',
        type: 'CONTA_DEPOSITO_A_VISTA',
        number: '123456',
        checkDigit: '7',
        balanceCents: 1_523_456,
        transactions: [
          { postedOn: '2026-12-28', amountCents: 20_000, description: 'DEPOSITO SINTETICO', counterpartyName: null, counterpartyDocument: null },
          { postedOn: '2027-01-05', amountCents: 123_456, description: 'PIX RECEBIDO CLIENTE SINTETICO', counterpartyName: 'CLIENTE SINTETICO LTDA', counterpartyDocument: '11222333000181' },
          { postedOn: '2027-01-10', amountCents: -4_590, description: 'Pagto TARIFA PACOTE', counterpartyName: null, counterpartyDocument: null },
          { postedOn: '2027-01-20', amountCents: -30_000, description: 'PAGAMENTO BOLETO FORNECEDOR SINTETICO', counterpartyName: 'FORNECEDOR SINTETICO ME', counterpartyDocument: '11444777000161' },
        ],
      },
      { suffix: 'pp', type: 'CONTA_POUPANCA', number: '654321', checkDigit: '0', balanceCents: 500_000, transactions: [] },
    ],
  },
  {
    id: 'banco-exemplo-pj',
    name: 'Banco Exemplo PJ S.A.',
    compeCode: '998',
    accounts: [
      {
        suffix: 'cc',
        type: 'CONTA_DEPOSITO_A_VISTA',
        number: '777000',
        checkDigit: '1',
        balanceCents: 98_765,
        transactions: [{ postedOn: '2027-01-15', amountCents: 10_000, description: 'TED RECEBIDA SINTETICA', counterpartyName: 'PAGADOR SINTETICO', counterpartyDocument: null }],
      },
    ],
  },
]);

/** Centavos → "1234.56" (texto, sem float). */
function amountText(cents: number): string {
  const abs = Math.abs(cents);
  return `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function transactionRecord(accountId: string, sequence: number, input: SimulatedTransactionInput): PolpTransactionRecord {
  const id = `${accountId}-tx-${String(sequence).padStart(4, '0')}`;
  const instant = `${input.postedOn}T15:00:00.000000Z`; // meio-dia em São Paulo: o dia não muda pelo fuso
  return {
    id,
    postedOn: input.postedOn,
    account_id: accountId,
    transaction_name: input.description,
    transaction_date_time: instant,
    type: 'OUTROS',
    credit_debit_type: input.amountCents >= 0 ? 'CREDITO' : 'DEBITO',
    transaction_amount: { amount: amountText(input.amountCents), currency: 'BRL' },
    type_additional_info: null,
    partie_cnpj_cpf: input.counterpartyDocument ?? null,
    counterparty: input.counterpartyName ? { name: input.counterpartyName, alias: null, tax_id: input.counterpartyDocument ?? null } : null,
    category_ref: null,
    created_at: instant,
    updated_at: instant,
  };
}

function buildItem(id: string, bank: BankFixture, scenario: OpenFinanceScenario | null): SimItem {
  const accounts = bank.accounts.map((fixture) => {
    const accountId = `${id}-${fixture.suffix}`;
    const record: PolpAccountRecord = {
      id: accountId,
      consent_id: id,
      number: fixture.number,
      branch_code: '0001',
      check_digit: fixture.checkDigit,
      type: fixture.type,
      compe_code: bank.compeCode,
      subtype: 'INDIVIDUAL',
      currency: 'BRL',
      balance: {
        update_date_time: '2027-01-31T15:00:00.000000Z',
        has_reserved_balance: false,
        available_amount: { amount: amountText(fixture.balanceCents), currency: 'BRL' },
        blocked_amount: { amount: '0.00', currency: 'BRL' },
        automatically_invested_amount: { amount: '0.00', currency: 'BRL' },
        updated_at: '2027-01-31T15:00:00.000000Z',
      },
      overdraft_limit: null,
      created_at: '2027-01-01T12:00:00.000000Z',
      updated_at: '2027-01-31T15:00:00.000000Z',
    };
    return { record, transactions: fixture.transactions.map((transaction, index) => transactionRecord(accountId, index + 1, transaction)) };
  });
  return { id, bankId: bank.id, scenario, revoked: false, accounts };
}

function send(response: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    response.writeHead(status).end();
    return;
  }
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  response.end(text);
}

const errorBody = (code: string, message: string) => ({ code, message });

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    request.on('end', () => {
      if (total === 0 || total > MAX_BODY_BYTES) return resolvePromise(null);
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolvePromise(null);
      }
    });
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/gu, '');
    return (url.protocol === 'http:' || url.protocol === 'https:') && (host === '127.0.0.1' || host === 'localhost' || host === '::1');
  } catch {
    return false;
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/u;

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset })).toString('base64url');
}

function decodeCursor(value: string | null): number | null {
  if (value === null) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { o?: unknown };
    return typeof parsed.o === 'number' && Number.isSafeInteger(parsed.o) && parsed.o >= 0 ? parsed.o : null;
  } catch {
    return null;
  }
}

export async function startOpenFinanceSimulator(options: {
  port?: number;
  host?: string;
  clientId?: string;
  clientSecret?: string;
  webhookSecret?: string;
  webhookUrl?: string | null;
  /** Transações por página (padrão 500, como a Polp). */
  transactionsPageSize?: number;
  /** Atraso do cenário `-lento` (padrão 12 s, acima do prazo de 10 s do adaptador). */
  slowDelayMs?: number;
  now?: () => Date;
} = {}): Promise<OpenFinanceSimulator> {
  const host = options.host ?? '127.0.0.1';
  const clientId = options.clientId ?? OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_ID;
  const clientSecret = options.clientSecret ?? OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_SECRET;
  const webhookSecret = options.webhookSecret ?? OPEN_FINANCE_SIMULATOR_DEFAULT_WEBHOOK_SECRET;
  const pageSize = Math.min(Math.max(options.transactionsPageSize ?? 500, 1), 500);
  const slowDelayMs = Math.min(Math.max(options.slowDelayMs ?? 12_000, 0), MAX_DELAY_MS);
  const now = options.now ?? (() => new Date());
  let webhookUrl: string | null = options.webhookUrl ?? null;
  if (webhookUrl !== null && !isLoopbackUrl(webhookUrl)) throw new Error('OPEN_FINANCE_SIMULATOR_WEBHOOK_URL_MUST_BE_LOOPBACK');
  let webhookTarget: LoopbackTarget | null = webhookUrl === null ? null : toLoopbackTarget(webhookUrl);

  const requests: OpenFinanceSimulatorRequest[] = [];
  const links = new Map<string, { redirectUrl: string; expiresAt: number }>();
  const codes = new Map<string, { state: string; itemId: string }>();
  const items = new Map<string, SimItem>();
  let itemCounter = 0;
  let baseUrl = '';

  const createItem = (bankId: string, scenario: OpenFinanceScenario | null): SimItem | null => {
    const bank = OPEN_FINANCE_SIMULATED_BANKS.find((candidate) => candidate.id === bankId);
    if (!bank) return null;
    itemCounter += 1;
    const id = `sim-${bank.id}-${itemCounter}${scenario ? `-${scenario}` : ''}`;
    const item = buildItem(id, bank, scenario);
    items.set(id, item);
    return item;
  };

  const deliverWebhook = async (item: SimItem, accountId: string): Promise<{ delivered: boolean; status: number | null }> => {
    if (!webhookTarget) return { delivered: false, status: null };
    const body = Buffer.from(JSON.stringify({ id: randomUUID(), type: 'transactions.created', item_id: item.id, account_id: accountId, occurred_at: now().toISOString() }));
    const timestamp = Math.floor(now().getTime() / 1000);
    try {
      // O destino é montado de partes já validadas (porta numérica e caminho simples) sobre o host
      // fixo 127.0.0.1: o simulador nunca envia o aviso para fora da própria máquina (CodeQL
      // js/request-forgery).
      const response = await fetch(`http://127.0.0.1:${webhookTarget.port}${webhookTarget.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [OPEN_FINANCE_SIGNATURE_HEADER]: signOpenFinanceWebhook(webhookSecret, body, timestamp) },
        body,
        signal: AbortSignal.timeout(5_000),
        redirect: 'error',
      });
      await response.body?.cancel().catch(() => undefined);
      return { delivered: response.ok, status: response.status };
    } catch {
      return { delivered: false, status: null };
    }
  };

  /** Item lido por rota autenticada: aplica revogação e cenários. Devolve null se já respondeu. */
  const readableItem = (response: ServerResponse, itemId: string | null, then: (item: SimItem) => void): void => {
    const item = itemId ? items.get(itemId) : undefined;
    if (!item) return send(response, 404, errorBody('not_found', 'Item não encontrado.'));
    if (item.revoked) return send(response, 410, errorBody('consent_revoked', 'Consentimento revogado.'));
    if (item.scenario === 'expira') return send(response, 409, errorBody('consent_expired', 'Consentimento expirado no banco.'));
    if (item.scenario === 'falha') return send(response, 503, errorBody('unavailable', 'Banco simulado fora do ar.'));
    if (item.scenario === 'lento' && slowDelayMs > 0) {
      const timer = setTimeout(() => then(item), slowDelayMs);
      response.on('close', () => clearTimeout(timer));
      return undefined;
    }
    return then(item);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers[name] = value;
    requests.push({ method: request.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams.entries()), headers });
    const method = request.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part));

    // ----- rotas de controle do simulador (sem credencial; só loopback) -----
    if (parts[0] === '__sim') {
      if (method === 'GET' && parts[1] === 'banks' && parts.length === 2) {
        return send(response, 200, {
          banks: OPEN_FINANCE_SIMULATED_BANKS.map((bank) => ({
            id: bank.id,
            name: bank.name,
            compe_code: bank.compeCode,
            accounts: bank.accounts.map((account) => ({ suffix: account.suffix, type: account.type, number: account.number, transactions: account.transactions.length })),
          })),
          scenarios: ['expira', 'lento', 'falha'],
        });
      }
      if (method === 'GET' && parts[1] === 'authorize' && parts.length === 2) {
        const state = url.searchParams.get('state') ?? '';
        const link = links.get(state);
        if (!link || link.expiresAt < now().getTime()) return send(response, 404, errorBody('link_not_found', 'Link de autorização inexistente ou vencido.'));
        const scenarioParam = url.searchParams.get('scenario');
        const scenario = scenarioParam === 'expira' || scenarioParam === 'lento' || scenarioParam === 'falha' ? scenarioParam : null;
        if (scenarioParam && !scenario) return send(response, 400, errorBody('invalid_scenario', 'Cenário inválido (use expira, lento ou falha).'));
        const item = createItem(url.searchParams.get('bank') ?? 'banco-simulado', scenario);
        if (!item) return send(response, 404, errorBody('bank_not_found', 'Banco simulado inexistente (veja /__sim/banks).'));
        links.delete(state);
        const code = randomBytes(16).toString('hex');
        codes.set(code, { state, itemId: item.id });
        const redirect = new URL(link.redirectUrl);
        redirect.searchParams.set('state', state);
        redirect.searchParams.set('code', code);
        if (url.searchParams.get('format') === 'json') return send(response, 200, { redirect_to: redirect.toString(), code, item_id: item.id });
        response.writeHead(302, { location: redirect.toString() }).end();
        return undefined;
      }
      if (method === 'POST' && parts[1] === 'items' && parts.length === 2) {
        const body = await readBody(request);
        const scenarioValue = isRecord(body) ? body.scenario : undefined;
        const scenario = scenarioValue === 'expira' || scenarioValue === 'lento' || scenarioValue === 'falha' ? scenarioValue : null;
        const item = isRecord(body) && typeof body.bank === 'string' ? createItem(body.bank, scenario) : null;
        if (!item) return send(response, 400, errorBody('invalid_request', 'Informe bank (veja /__sim/banks).'));
        return send(response, 201, { item_id: item.id, accounts: item.accounts.map((account) => account.record.id) });
      }
      if (method === 'POST' && parts[1] === 'items' && parts[3] === 'transactions' && parts.length === 4) {
        const item = items.get(parts[2]!);
        const body = await readBody(request);
        if (!item || !isRecord(body) || typeof body.account_id !== 'string' || !Array.isArray(body.transactions)) return send(response, 400, errorBody('invalid_request', 'Informe account_id e transactions.'));
        const account = item.accounts.find((candidate) => candidate.record.id === body.account_id);
        if (!account) return send(response, 404, errorBody('not_found', 'Conta não pertence ao item.'));
        const parsed: SimulatedTransactionInput[] = [];
        for (const raw of body.transactions) {
          if (!isRecord(raw) || typeof raw.posted_on !== 'string' || !ISO_DATE.test(raw.posted_on) || typeof raw.amount_cents !== 'number'
            || !Number.isSafeInteger(raw.amount_cents) || raw.amount_cents === 0 || typeof raw.description !== 'string' || raw.description.trim() === '') {
            return send(response, 400, errorBody('invalid_request', 'Transação inválida (posted_on AAAA-MM-DD, amount_cents inteiro ≠ 0, description).'));
          }
          parsed.push({
            postedOn: raw.posted_on,
            amountCents: raw.amount_cents,
            description: raw.description.trim(),
            counterpartyName: typeof raw.counterparty_name === 'string' ? raw.counterparty_name : null,
            counterpartyDocument: typeof raw.counterparty_document === 'string' ? raw.counterparty_document : null,
          });
        }
        for (const transaction of parsed) account.transactions.push(transactionRecord(account.record.id, account.transactions.length + 1, transaction));
        const webhook = await deliverWebhook(item, account.record.id);
        return send(response, 201, { added: parsed.length, webhook });
      }
      if (method === 'POST' && parts[1] === 'webhook-url' && parts.length === 2) {
        const body = await readBody(request);
        const next = isRecord(body) ? body.url : undefined;
        if (next !== null && (typeof next !== 'string' || !isLoopbackUrl(next))) return send(response, 400, errorBody('invalid_request', 'A URL do aviso precisa ser de loopback.'));
        webhookUrl = next ?? null;
        webhookTarget = webhookUrl === null ? null : toLoopbackTarget(webhookUrl);
        return send(response, 200, { url: webhookUrl });
      }
      return send(response, 404, errorBody('not_found', 'Rota de controle inexistente.'));
    }

    // ----- contrato do adaptador (com credencial) -----
    if (parts[0] !== 'v1') return send(response, 404, errorBody('not_found', 'Rota inexistente.'));
    if (headers['x-api-client'] !== clientId || headers['x-api-secret'] !== clientSecret) {
      request.resume();
      return send(response, 401, errorBody('unauthorized', 'Credencial inválida.'));
    }

    if (method === 'GET' && parts[1] === 'health' && parts.length === 2) return send(response, 200, { status: 'ok' });

    if (method === 'POST' && parts[1] === 'connect-links' && parts.length === 2) {
      const body = await readBody(request);
      if (!isRecord(body) || typeof body.state !== 'string' || body.state.length < 8 || body.state.length > 1024
        || typeof body.redirect_url !== 'string' || !/^https?:\/\//u.test(body.redirect_url)) {
        return send(response, 400, errorBody('invalid_request', 'Informe state (8 a 1024 caracteres) e redirect_url http(s).'));
      }
      const expiresAt = now().getTime() + LINK_TTL_MS;
      links.set(body.state, { redirectUrl: body.redirect_url, expiresAt });
      return send(response, 201, { url: `${baseUrl}/__sim/authorize?state=${encodeURIComponent(body.state)}`, expires_at: new Date(expiresAt).toISOString() });
    }

    if (method === 'POST' && parts[1] === 'items' && parts[2] === 'exchange' && parts.length === 3) {
      const body = await readBody(request);
      const grant = isRecord(body) && typeof body.code === 'string' ? codes.get(body.code) : undefined;
      if (!grant || !isRecord(body) || body.state !== grant.state) return send(response, 400, errorBody('invalid_grant', 'Código inválido, já usado ou de outro state.'));
      codes.delete(body.code as string);
      const consentExpiresAt = new Date(now().getTime() + CONSENT_TTL_DAYS * 86_400_000).toISOString();
      return send(response, 200, { item_id: grant.itemId, consent_expires_at: consentExpiresAt });
    }

    if (method === 'GET' && parts[1] === 'items' && parts[3] === 'accounts' && parts.length === 4) {
      return readableItem(response, parts[2]!, (item) => {
        const bank = OPEN_FINANCE_SIMULATED_BANKS.find((candidate) => candidate.id === item.bankId)!;
        send(response, 200, { institution: { id: bank.id, name: bank.name, compe_code: bank.compeCode }, data: item.accounts.map((account) => account.record) });
      });
    }

    if (method === 'GET' && parts[1] === 'accounts' && parts[3] === 'transactions' && parts.length === 4) {
      const accountId = parts[2]!;
      const from = url.searchParams.get('fromDate') ?? '';
      const to = url.searchParams.get('toDate') ?? '';
      const offset = decodeCursor(url.searchParams.get('cursor'));
      const itemId = url.searchParams.get('item_id');
      return readableItem(response, itemId && ID_PATTERN.test(itemId) ? itemId : null, (item) => {
        const account = item.accounts.find((candidate) => candidate.record.id === accountId);
        if (!account) return send(response, 404, errorBody('not_found', 'Conta não pertence ao item.'));
        if (!ISO_DATE.test(from) || !ISO_DATE.test(to) || from > to || offset === null) return send(response, 400, errorBody('invalid_request', 'fromDate/toDate AAAA-MM-DD e cursor válido.'));
        const matching = account.transactions.filter((transaction) => transaction.postedOn >= from && transaction.postedOn <= to);
        const page = matching.slice(offset, offset + pageSize).map(({ postedOn: _postedOn, ...record }) => record);
        const nextOffset = offset + pageSize;
        return send(response, 200, { data: page, next_cursor: nextOffset < matching.length ? encodeCursor(nextOffset) : null });
      });
    }

    if (method === 'DELETE' && parts[1] === 'items' && parts.length === 3) {
      const item = items.get(parts[2]!);
      if (!item) return send(response, 404, errorBody('not_found', 'Item não encontrado.'));
      item.revoked = true;
      return send(response, 204);
    }

    return send(response, 404, errorBody('not_found', 'Rota inexistente.'));
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, errorBody('internal', 'Erro interno do simulador.'));
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  const hostForUrl = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  baseUrl = `http://${hostForUrl}:${address.port}`;

  return {
    url: baseUrl,
    requests,
    async approve(linkUrl, approveOptions) {
      const link = new URL(linkUrl);
      link.searchParams.set('bank', approveOptions.bank);
      if (approveOptions.scenario) link.searchParams.set('scenario', approveOptions.scenario);
      link.searchParams.set('format', 'json');
      const response = await fetch(link);
      const body = await response.json() as { redirect_to?: string; code?: string; item_id?: string };
      if (!response.ok || !body.redirect_to || !body.code || !body.item_id) throw new Error(`autorização do simulador falhou (HTTP ${response.status})`);
      return { redirectTo: body.redirect_to, code: body.code, itemId: body.item_id };
    },
    async addTransactions(itemId, accountId, transactions) {
      const response = await fetch(`${baseUrl}/__sim/items/${encodeURIComponent(itemId)}/transactions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          account_id: accountId,
          transactions: transactions.map((transaction) => ({
            posted_on: transaction.postedOn,
            amount_cents: transaction.amountCents,
            description: transaction.description,
            counterparty_name: transaction.counterpartyName ?? null,
            counterparty_document: transaction.counterpartyDocument ?? null,
          })),
        }),
      });
      if (!response.ok) throw new Error(`simulador recusou as transações (HTTP ${response.status})`);
      return await response.json() as { added: number; webhook: { delivered: boolean; status: number | null } };
    },
    setWebhookUrl(next) {
      if (next !== null && !isLoopbackUrl(next)) throw new Error('OPEN_FINANCE_SIMULATOR_WEBHOOK_URL_MUST_BE_LOOPBACK');
      webhookUrl = next;
      webhookTarget = next === null ? null : toLoopbackTarget(next);
    },
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  const argument = (name: string): string | undefined => {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
  };
  const port = Number(argument('--port') ?? process.env.OPEN_FINANCE_SIMULATOR_PORT ?? '4620');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('porta do simulador inválida (use --port 4620)');
  const simulator = await startOpenFinanceSimulator({
    port,
    webhookUrl: argument('--webhook-url') ?? process.env.OPEN_FINANCE_SIMULATOR_WEBHOOK_URL ?? null,
    ...(process.env.OPEN_FINANCE_WEBHOOK_SECRET ? { webhookSecret: process.env.OPEN_FINANCE_WEBHOOK_SECRET } : {}),
  });
  process.stdout.write(`Simulador de Open Finance em ${simulator.url} — dados SINTÉTICOS; use OPEN_FINANCE_PROVIDER=simulador OPEN_FINANCE_API_BASE_URL=${simulator.url} (credencial ${OPEN_FINANCE_SIMULATOR_DEFAULT_CLIENT_ID})\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
