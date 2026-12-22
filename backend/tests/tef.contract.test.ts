import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CardTerminalError,
  TefSimulatorAdapter,
  createCardTerminalProvider,
  sanitizeAuthorization,
} from '../api/src/pos/tef/index.js';
import { startTefSimulator, type TefSimulator } from '../scripts/simuladores/tef-simulador.js';

import type { CardAuthorizeInput } from '../api/src/pos/tef/index.js';

/*
 * F5-D4: teste de CONTRATO da maquininha/TEF pela porta `CardTerminalProvider`. Roda SEMPRE contra o simulador local (HTTP de
 * verdade em 127.0.0.1; nada sai da máquina), que fala o protocolo neutro "TEF DZ23 v1" (não é protocolo de fabricante):
 *   POST /v1/authorizations · GET /v1/authorizations?idempotencyKey= · GET /v1/authorizations/{ref}
 *   POST /v1/authorizations/{ref}/confirm · POST /v1/authorizations/{ref}/cancel · GET /v1/health
 * O que se prova é o que o DZ23 exige de QUALQUER provedor: autorização idempotente pela chave (nunca duas cobranças), consulta
 * pela chave do DZ23 (reconcilia o "aprovou e o DZ23 não soube"), confirmação, desfazimento idempotente, nenhum dado de
 * cartão, e a classificação da falha (nao_enviado / incerto / recusado). Valores e chaves SINTÉTICOS.
 * O bloco "homologação real" só roda com TEF_SANDBOX_URL; sem ela, `skip` ("aguardando credencial", PEND-82).
 */

let simulator: TefSimulator;
let sequence = 0;

beforeAll(async () => {
  simulator = await startTefSimulator({ slowMs: 2_000 });
});

afterAll(async () => {
  await simulator.close();
});

function adapter(options: { timeoutMs?: number; credential?: string; baseUrl?: string } = {}): TefSimulatorAdapter {
  return new TefSimulatorAdapter({ baseUrl: options.baseUrl ?? simulator.url, timeoutMs: options.timeoutMs ?? 1_500, ...(options.credential ? { credential: options.credential } : {}) });
}

function input(amountCents: number, overrides: Partial<CardAuthorizeInput> = {}): CardAuthorizeInput {
  sequence += 1;
  return { terminalRef: 'CAIXA-2', amountCents, method: 'credito', installments: 3, idempotencyKey: `dz23-tef:contrato-${sequence}-${Date.now()}`, ...overrides };
}

async function failureOf(promise: Promise<unknown>): Promise<CardTerminalError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CardTerminalError) return error;
    throw error;
  }
  throw new Error('esperava CardTerminalError');
}

const PAN_LIKE = /[0-9]{13,}/u;

describe('contrato TEF DZ23 v1 (simulador local)', () => {
  it('aprovada traz NSU, autorização, bandeira e só os 4 últimos dígitos; nada que pareça número de cartão', async () => {
    const result = await adapter().authorize(input(12_345));
    expect(result).toMatchObject({ status: 'aprovada', amountCents: 12_345, confirmed: false, declineReason: null });
    expect(result.nsu).toMatch(/^[0-9]{9}$/u);
    expect(result.authorizationCode).toMatch(/^[A-Z0-9]{6}$/u);
    expect(result.brand).toMatch(/^(VISA|MASTERCARD|ELO)$/u);
    expect(result.cardLast4).toMatch(/^[0-9]{4}$/u);
    expect(JSON.stringify(result)).not.toMatch(PAN_LIKE);
  });

  it('a mesma chave devolve a mesma transação e nunca cobra duas vezes; a mesma chave com outro valor é recusada', async () => {
    const provider = adapter();
    const request = input(20_000);
    const before = simulator.approvedCount();
    const first = await provider.authorize(request);
    const again = await provider.authorize(request);
    expect(again).toEqual(first);
    expect(simulator.approvedCount() - before).toBe(1);
    expect(simulator.transactionsFor(request.idempotencyKey)).toBe(1);
    const conflict = await failureOf(provider.authorize({ ...request, amountCents: 20_100 }));
    expect([conflict.failure, conflict.code]).toEqual(['recusado', 'TEF_PROVIDER_IDEMPOTENCY_CONFLICT']);
  });

  it('final 01: negada com o motivo em português; sem bandeira nem dígitos', async () => {
    const result = await adapter().authorize(input(5_001));
    expect(result).toMatchObject({ status: 'negada', nsu: null, authorizationCode: null, brand: null, cardLast4: null });
    expect(result.declineReason).toBe('Cartão recusado pelo emissor: saldo insuficiente.');
  });

  it('final 02: fica pendente e aprova na 2ª consulta (pela referência ou pela chave do DZ23)', async () => {
    const provider = adapter();
    const request = input(7_002);
    const pending = await provider.authorize(request);
    expect(pending.status).toBe('pendente');
    expect((await provider.status({ idempotencyKey: request.idempotencyKey, transactionRef: null }))?.status).toBe('pendente');
    const approved = await provider.status({ idempotencyKey: request.idempotencyKey, transactionRef: pending.transactionRef });
    expect(approved).toMatchObject({ status: 'aprovada', transactionRef: pending.transactionRef, amountCents: 7_002 });
  });

  it('final 03: aprova e derruba a conexão → incerto; a consulta PELA CHAVE do DZ23 acha a aprovada (uma cobrança só)', async () => {
    const provider = adapter();
    const request = input(9_903);
    const before = simulator.approvedCount();
    const failure = await failureOf(provider.authorize(request));
    expect([failure.failure, failure.code]).toEqual(['incerto', 'TEF_PROVIDER_CONNECTION_LOST']);
    const found = await provider.status({ idempotencyKey: request.idempotencyKey, transactionRef: null });
    expect(found).toMatchObject({ status: 'aprovada', amountCents: 9_903 });
    expect(simulator.approvedCount() - before).toBe(1);
  });

  it('final 04: aprova e demora além do prazo → incerto (prazo esgotado); a consulta acha a aprovada', async () => {
    const provider = adapter({ timeoutMs: 300 });
    const request = input(1_204);
    const failure = await failureOf(provider.authorize(request));
    expect([failure.failure, failure.code]).toEqual(['incerto', 'TEF_PROVIDER_TIMEOUT']);
    expect((await provider.status({ idempotencyKey: request.idempotencyKey, transactionRef: null }))?.status).toBe('aprovada');
  });

  it('consulta de chave que o provedor não conhece → null (nada foi cobrado)', async () => {
    expect(await adapter().status({ idempotencyKey: 'dz23-tef:chave-que-nunca-existiu', transactionRef: null })).toBeNull();
  });

  it('confirmação: só da aprovada, idempotente', async () => {
    const provider = adapter();
    const approved = await provider.authorize(input(3_000));
    const confirmed = await provider.confirm({ transactionRef: approved.transactionRef, idempotencyKey: 'dz23-tef:confirma-1' });
    expect(confirmed.confirmed).toBe(true);
    expect((await provider.confirm({ transactionRef: approved.transactionRef, idempotencyKey: 'dz23-tef:confirma-1' })).confirmed).toBe(true);
    const declined = await provider.authorize(input(3_001));
    expect((await failureOf(provider.confirm({ transactionRef: declined.transactionRef, idempotencyKey: 'dz23-tef:confirma-2' }))).failure).toBe('recusado');
  });

  it('desfazimento idempotente: a mesma chave não estorna duas vezes; outra chave numa já desfeita é recusada; final 05 recusa', async () => {
    const provider = adapter();
    const approved = await provider.authorize(input(4_400));
    const before = simulator.cancellationCount();
    const cancel = { transactionRef: approved.transactionRef, amountCents: 4_400, idempotencyKey: 'dz23-tef-cancel:um' };
    expect((await provider.cancel(cancel)).status).toBe('cancelada');
    expect((await provider.cancel(cancel)).status).toBe('cancelada');
    expect(simulator.cancellationCount() - before).toBe(1);
    expect((await failureOf(provider.cancel({ ...cancel, idempotencyKey: 'dz23-tef-cancel:dois' }))).failure).toBe('recusado');
    const refusing = await provider.authorize(input(8_805));
    const refused = await failureOf(provider.cancel({ transactionRef: refusing.transactionRef, amountCents: 8_805, idempotencyKey: 'dz23-tef-cancel:tres' }));
    expect([refused.failure, refused.code]).toEqual(['recusado', 'TEF_PROVIDER_REJECTED']);
    // A pendente (cliente ainda com o cartão) também pode ser abortada.
    const pending = await provider.authorize(input(6_602));
    expect((await provider.cancel({ transactionRef: pending.transactionRef, amountCents: 6_602, idempotencyKey: 'dz23-tef-cancel:quatro' })).status).toBe('cancelada');
  });

  it('conexão recusada → nao_enviado (com certeza nada foi cobrado)', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', () => resolve()));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const failure = await failureOf(adapter({ baseUrl: `http://127.0.0.1:${port}` }).authorize(input(1_000)));
    expect([failure.failure, failure.code]).toEqual(['nao_enviado', 'TEF_PROVIDER_UNREACHABLE']);
  });

  it('erro 5xx → incerto; credencial errada → recusado, sem a credencial em mensagem nenhuma', async () => {
    simulator.failNext(503);
    const server = await failureOf(adapter().authorize(input(1_100)));
    expect([server.failure, server.code]).toEqual(['incerto', 'TEF_PROVIDER_ERROR']);

    const guarded = await startTefSimulator({ token: 'tok_sintetico_tef_valido' });
    try {
      const secret = 'tok_sintetico_tef_ERRADO_nao_vazar';
      const auth = await failureOf(new TefSimulatorAdapter({ baseUrl: guarded.url, credential: secret }).authorize(input(1_200)));
      expect([auth.failure, auth.code]).toEqual(['recusado', 'TEF_PROVIDER_AUTH']);
      expect(`${auth.message} ${auth.stack ?? ''}`).not.toContain(secret);
      const okResult = await new TefSimulatorAdapter({ baseUrl: guarded.url, credential: 'tok_sintetico_tef_valido' }).authorize(input(1_300));
      expect(okResult.status).toBe('aprovada');
      expect(guarded.requests.at(-1)?.authorization).toBe('Bearer tok_sintetico_tef_valido');
    } finally {
      await guarded.close();
    }
  });

  it('o DZ23 nunca manda dado de cartão: o simulador recusa corpo com campo a mais (400) e o adaptador só manda os 5 campos', async () => {
    const response = await fetch(`${simulator.url}/v1/authorizations`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...input(1_000), cardNumber: '4111111111111111' }),
    });
    expect(response.status).toBe(400);
    await adapter().authorize(input(1_500));
    const sent = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v1/authorizations').at(-1);
    expect(Object.keys(sent?.body as object).sort()).toEqual(['amountCents', 'idempotencyKey', 'installments', 'method', 'terminalRef']);
  });

  it('resposta fora do formato: número de cartão no lugar dos 4 dígitos é descartado; valor diferente → incerto', () => {
    const base = { status: 'aprovada', transactionRef: 'X-1', amountCents: 1000, nsu: '123', authorizationCode: 'A1', confirmed: false };
    const sanitized = sanitizeAuthorization({ ...base, cardLast4: '4111111111111111', brand: 'VISA 4111111111111111', pan: '4111111111111111' }, 1000);
    expect(sanitized.cardLast4).toBeNull();
    expect(sanitized.brand).toBeNull();
    expect(JSON.stringify(sanitized)).not.toMatch(PAN_LIKE);
    let mismatch: unknown;
    try {
      sanitizeAuthorization(base, 999);
    } catch (error) {
      mismatch = error;
    }
    expect(mismatch).toMatchObject({ failure: 'incerto', code: 'TEF_PROVIDER_AMOUNT_MISMATCH' });
  });

  it('saúde sem custo: GET /v1/health', async () => {
    expect((await adapter().healthCheck()).ok).toBe(true);
  });

  it('fábrica pelo ambiente: nenhum → null; simulador só em loopback e nunca em produção', () => {
    expect(createCardTerminalProvider({ TEF_PROVIDER: 'nenhum' })).toBeNull();
    expect(createCardTerminalProvider({ NODE_ENV: 'development', TEF_PROVIDER: 'simulador', TEF_SIMULATOR_URL: simulator.url })?.id).toBe('simulador');
    expect(() => createCardTerminalProvider({ NODE_ENV: 'production', TEF_PROVIDER: 'simulador', TEF_SIMULATOR_URL: simulator.url }))
      .toThrow('TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    expect(() => createCardTerminalProvider({ NODE_ENV: 'development', TEF_PROVIDER: 'simulador', TEF_SIMULATOR_URL: 'http://10.0.0.5:4690' }))
      .toThrow('TEF_SIMULATOR_REQUIRES_LOOPBACK_URL');
    expect(() => new TefSimulatorAdapter({ baseUrl: 'https://tef.exemplo.test' })).toThrow('TEF_SIMULATOR_REQUIRES_LOOPBACK_URL');
  });
});

describe.skipIf(!process.env.TEF_SANDBOX_URL)('contrato contra a homologação real do provedor de TEF (aguardando credencial, PEND-82)', () => {
  it('o adaptador do provedor real precisa existir antes desta prova', () => {
    // Sem provedor escolhido não há adaptador real: ligar TEF_SANDBOX_URL sem ele falha alto (nunca vira PASS de simulador).
    throw new Error('PEND-82: nenhum adaptador de provedor real de TEF existe ainda; a prova real fica BLOCKED_BY_EXTERNAL_DEPENDENCY.');
  });
});
