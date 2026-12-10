import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BankingProviderError,
  OPEN_FINANCE_TIMEOUT_MS,
  PolpBankingAdapter,
  SimulatorBankingAdapter,
  type BankingProvider,
} from '../api/src/banking/open-finance/index.js';
import { startOpenFinanceSimulator, type OpenFinanceSimulator } from '../scripts/simuladores/open-finance-simulador.js';

/*
 * F3-D2: teste de CONTRATO do Open Finance. O adaptador que fala HTTP (SimulatorBankingAdapter) roda
 * contra o simulador local (HTTP de verdade em 127.0.0.1; nada sai da máquina). Os registros de conta e
 * de transação seguem os campos documentados da Polp v2 (https://polp.com.br/docs/celcoin, conferido em
 * 2026-12-03) e passam pelos mesmos mapeadores do adaptador da Polp (mapPolpAccount/mapPolpTransaction).
 * O envelope, o fluxo de autorização (código) e a assinatura do webhook são do contrato do simulador,
 * porque a documentação pública da Polp não os descreve (mapeamento real BLOCKED, ver polp.adapter.ts).
 * O mesmo describe roda contra o sandbox real só com OPEN_FINANCE_SANDBOX_URL; senão "aguardando credencial".
 */

const CLIENT_ID = 'cliente-teste-d2';
const CLIENT_SECRET = 'segredo-teste-d2';
const WEBHOOK_SECRET = 'segredo-webhook-teste-d2-0123456789';
const REDIRECT_URL = 'http://127.0.0.1:5173/financeiro/bancos/retorno';

async function errorOf(promise: Promise<unknown>): Promise<BankingProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BankingProviderError);
    return error as BankingProviderError;
  }
  throw new Error('esperava erro do provedor');
}

type Received = { headers: IncomingMessage['headers']; body: Buffer };

async function startWebhookReceiver(): Promise<{ url: string; received: Received[]; close: () => Promise<void> }> {
  const received: Received[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({ headers: request.headers, body: Buffer.concat(chunks) });
      response.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/webhooks/open-finance`,
    received,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

describe('contrato Open Finance contra o simulador local', () => {
  let simulator: OpenFinanceSimulator;
  let receiver: Awaited<ReturnType<typeof startWebhookReceiver>>;

  beforeAll(async () => {
    receiver = await startWebhookReceiver();
    simulator = await startOpenFinanceSimulator({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      webhookSecret: WEBHOOK_SECRET,
      webhookUrl: receiver.url,
      transactionsPageSize: 2,
      slowDelayMs: 1_500,
    });
  });

  afterAll(async () => {
    await simulator.close();
    await receiver.close();
  });

  const adapter = (options: { timeoutMs?: number; clientSecret?: string } = {}): SimulatorBankingAdapter => new SimulatorBankingAdapter({
    baseUrl: simulator.url,
    clientId: CLIENT_ID,
    clientSecret: options.clientSecret ?? CLIENT_SECRET,
    webhookSecret: WEBHOOK_SECRET,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  async function connect(provider: BankingProvider, scenario?: 'expira' | 'lento' | 'falha'): Promise<string> {
    const state = `estado-${Math.random().toString(36).slice(2)}-0123456789`;
    const link = await provider.createConnectLink({ state, redirectUrl: REDIRECT_URL });
    const approval = await simulator.approve(link.url, { bank: 'banco-simulado', ...(scenario ? { scenario } : {}) });
    expect(approval.redirectTo.startsWith(`${REDIRECT_URL}?`)).toBe(true);
    const back = new URL(approval.redirectTo);
    expect(back.searchParams.get('state')).toBe(state);
    const exchanged = await provider.exchangeCallback({ state, code: back.searchParams.get('code')! });
    return exchanged.itemId;
  }

  it('o prazo padrão de cada chamada é 10 segundos', () => {
    expect(OPEN_FINANCE_TIMEOUT_MS).toBe(10_000);
  });

  it('link de conexão, troca do código, contas: credencial nos cabeçalhos e campos mapeados', async () => {
    const provider = adapter();
    const before = simulator.requests.length;
    const state = 'estado-contrato-d2-0123456789';
    const link = await provider.createConnectLink({ state, redirectUrl: REDIRECT_URL });
    expect(link.url.startsWith(`${simulator.url}/__sim/authorize?`)).toBe(true);
    expect(Number.isNaN(Date.parse(link.expiresAt))).toBe(false);

    const approval = await simulator.approve(link.url, { bank: 'banco-simulado' });
    const code = new URL(approval.redirectTo).searchParams.get('code')!;
    const exchanged = await provider.exchangeCallback({ state, code });
    expect(exchanged.itemId).toMatch(/^sim-banco-simulado-\d+$/u);
    expect(exchanged.consentExpiresAt === null || !Number.isNaN(Date.parse(exchanged.consentExpiresAt))).toBe(true);

    const accounts = await provider.listAccounts(exchanged.itemId);
    expect(accounts.length).toBeGreaterThanOrEqual(2);
    expect(accounts[0]).toMatchObject({
      bankCode: '999',
      bankName: 'Banco Simulado S.A.',
      branch: '0001',
      kind: 'corrente',
    });
    expect(Number.isSafeInteger(accounts[0]!.balanceCents)).toBe(true);
    expect(accounts.some((account) => account.kind === 'poupanca')).toBe(true);

    const calls = simulator.requests.slice(before).filter((request) => !request.path.startsWith('/__sim'));
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const call of calls) {
      expect(call.headers['x-api-client']).toBe(CLIENT_ID);
      expect(call.headers['x-api-secret']).toBe(CLIENT_SECRET);
    }
  });

  it('código usado duas vezes (ou com outro state) é recusado', async () => {
    const provider = adapter();
    const state = 'estado-reuso-d2-0123456789';
    const link = await provider.createConnectLink({ state, redirectUrl: REDIRECT_URL });
    const approval = await simulator.approve(link.url, { bank: 'banco-simulado' });
    const code = new URL(approval.redirectTo).searchParams.get('code')!;
    const wrongState = await errorOf(provider.exchangeCallback({ state: 'outro-estado-0123456789', code }));
    expect(wrongState.code).toBe('BANKING_INVALID_REQUEST');
    await provider.exchangeCallback({ state, code });
    const reused = await errorOf(provider.exchangeCallback({ state, code }));
    expect(reused.code).toBe('BANKING_INVALID_REQUEST');
  });

  it('transações paginadas em 2 páginas pelo cursor, com sinal e data certos', async () => {
    const provider = adapter();
    const itemId = await connect(provider);
    const [account] = await provider.listAccounts(itemId);
    const first = await provider.listTransactions({ itemId, providerAccountId: account!.providerAccountId, from: '2027-01-01', to: '2027-01-31' });
    expect(first.transactions).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await provider.listTransactions({ itemId, providerAccountId: account!.providerAccountId, from: '2027-01-01', to: '2027-01-31', cursor: first.nextCursor! });
    expect(second.transactions.length).toBeGreaterThanOrEqual(1);
    expect(second.nextCursor).toBeNull();

    const all = [...first.transactions, ...second.transactions];
    expect(new Set(all.map((transaction) => transaction.providerTxId)).size).toBe(all.length);
    expect(all.every((transaction) => transaction.postedOn >= '2027-01-01' && transaction.postedOn <= '2027-01-31')).toBe(true);
    expect(all.some((transaction) => transaction.amountCents > 0)).toBe(true);
    expect(all.some((transaction) => transaction.amountCents < 0)).toBe(true);
    const fee = all.find((transaction) => transaction.description === 'Pagto TARIFA PACOTE')!;
    expect(fee.amountCents).toBe(-4_590);
    const pix = all.find((transaction) => transaction.amountCents === 123_456)!;
    expect(pix).toMatchObject({ counterpartyName: 'CLIENTE SINTETICO LTDA', counterpartyDocument: '11222333000181' });
  });

  it('consentimento expirado → BANKING_CONSENT_EXPIRED', async () => {
    const provider = adapter();
    const itemId = await connect(provider, 'expira');
    expect(itemId.endsWith('-expira')).toBe(true);
    const error = await errorOf(provider.listAccounts(itemId));
    expect(error.code).toBe('BANKING_CONSENT_EXPIRED');
    expect(error.statusCode).toBe(409);
  });

  it('banco lento → BANKING_TIMEOUT dentro do prazo do adaptador', async () => {
    const provider = adapter({ timeoutMs: 300 });
    const itemId = await connect(adapter(), 'lento');
    const started = Date.now();
    const error = await errorOf(provider.listAccounts(itemId));
    expect(error.code).toBe('BANKING_TIMEOUT');
    expect(error.statusCode).toBe(504);
    expect(Date.now() - started).toBeLessThan(1_400);
  });

  it('provedor fora do ar (503) → BANKING_UNAVAILABLE', async () => {
    const provider = adapter();
    const itemId = await connect(provider, 'falha');
    const error = await errorOf(provider.listTransactions({ itemId, providerAccountId: 'qualquer', from: '2027-01-01', to: '2027-01-31' }));
    expect(error.code).toBe('BANKING_UNAVAILABLE');
    expect(error.statusCode).toBe(503);
  });

  it('credencial errada → BANKING_AUTH', async () => {
    const error = await errorOf(adapter({ clientSecret: 'segredo-errado' }).createConnectLink({ state: 'estado-auth-0123456789', redirectUrl: REDIRECT_URL }));
    expect(error.code).toBe('BANKING_AUTH');
  });

  it('revogar encerra o consentimento: leitura seguinte → BANKING_CONSENT_EXPIRED', async () => {
    const provider = adapter();
    const itemId = await connect(provider);
    await provider.revoke(itemId);
    const error = await errorOf(provider.listAccounts(itemId));
    expect(error.code).toBe('BANKING_CONSENT_EXPIRED');
  });

  it('webhook do simulador: assinatura certa aceita; um byte trocado recusado', async () => {
    const provider = adapter();
    const itemId = await connect(provider);
    const [account] = await provider.listAccounts(itemId);
    const already = receiver.received.length;
    const added = await simulator.addTransactions(itemId, account!.providerAccountId, [
      { postedOn: '2027-02-03', amountCents: 50_000, description: 'PIX RECEBIDO SINTETICO', counterpartyName: 'PAGADOR SINTETICO', counterpartyDocument: null },
    ]);
    expect(added.webhook).toMatchObject({ delivered: true, status: 200 });
    expect(receiver.received.length).toBe(already + 1);
    const delivered = receiver.received.at(-1)!;
    const headers = Object.fromEntries(Object.entries(delivered.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(',') : value]));

    const event = provider.verifyWebhook(delivered.body, headers);
    expect(event).toMatchObject({ type: 'transactions.created', itemId, providerAccountId: account!.providerAccountId });
    expect(event.eventId).toMatch(/^[0-9a-f-]{36}$/u);

    const tampered = Buffer.from(delivered.body);
    tampered[tampered.length - 2] = tampered[tampered.length - 2]! ^ 0x01;
    expect(() => provider.verifyWebhook(tampered, headers)).toThrow(BankingProviderError);
    try {
      provider.verifyWebhook(tampered, headers);
    } catch (error) {
      expect((error as BankingProviderError).code).toBe('BANKING_WEBHOOK_SIGNATURE_INVALID');
      expect((error as BankingProviderError).statusCode).toBe(400);
    }

    const page = await provider.listTransactions({ itemId, providerAccountId: account!.providerAccountId, from: '2027-02-01', to: '2027-02-28' });
    expect(page.transactions.map((transaction) => transaction.description)).toContain('PIX RECEBIDO SINTETICO');
  });

  it('webhook com carimbo de tempo fora da tolerância de 5 minutos é recusado', () => {
    const body = Buffer.from(JSON.stringify({ id: 'evt-velho', type: 'item.updated', item_id: 'sim-x-1', occurred_at: '2027-01-01T00:00:00.000Z' }));
    const stale = Math.floor(Date.now() / 1000) - 10 * 60;
    const signature = createHmac('sha256', WEBHOOK_SECRET).update(`${stale}.`).update(body).digest('hex');
    expect(() => adapter().verifyWebhook(body, { 'x-dz23-signature': `t=${stale},v1=${signature}` })).toThrow(/assinatura|Assinatura|webhook/u);
  });

  it('healthCheck usa só a rota de saúde (nenhuma rota de dado de cliente)', async () => {
    const before = simulator.requests.length;
    const health = await adapter().healthCheck();
    expect(health.status).toBe('ok');
    expect(health.latencyMs).not.toBeNull();
    const calls = simulator.requests.slice(before);
    expect(calls.map((call) => call.path)).toEqual(['/v1/health']);
  });

  it('healthCheck com credencial errada → falha, sem lançar', async () => {
    const health = await adapter({ clientSecret: 'segredo-errado' }).healthCheck();
    expect(health.status).toBe('falha');
    expect(health.message).not.toContain('segredo-errado');
  });

  it('/__sim/banks lista bancos e contas sintéticas', async () => {
    const response = await fetch(`${simulator.url}/__sim/banks`);
    const body = await response.json() as { banks: Array<{ id: string; name: string; accounts: unknown[] }> };
    expect(body.banks.map((bank) => bank.id)).toContain('banco-simulado');
    expect(body.banks.every((bank) => bank.accounts.length > 0)).toBe(true);
  });
});

const sandboxUrl = process.env.OPEN_FINANCE_SANDBOX_URL;

describe.skipIf(!sandboxUrl)('contrato Open Finance contra o sandbox real (aguardando credencial)', () => {
  it('healthCheck do sandbox responde sem consultar dado de cliente', async () => {
    // A Polp é o provedor escolhido (K1); só o teste de saúde roda enquanto o mapeamento for BLOCKED.
    const provider = new PolpBankingAdapter({
      baseUrl: sandboxUrl!,
      network: 'public',
      clientId: process.env.OPEN_FINANCE_CLIENT_ID ?? '',
      clientSecret: process.env.OPEN_FINANCE_CLIENT_SECRET ?? '',
    });
    const health = await provider.healthCheck();
    expect(['ok', 'degradado']).toContain(health.status);
  });
});
