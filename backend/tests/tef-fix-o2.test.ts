import { createServer } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CardTerminalError,
  TefService,
  TefSimulatorAdapter,
  containsCardNumber,
  inMemoryTefBackend,
  sanitizeAuthorization,
} from '../api/src/pos/tef/index.js';
import { startTefSimulator, type TefSimulator } from '../scripts/simuladores/tef-simulador.js';

import type { CardAuthorization, CardTerminalProvider, TefActorContext } from '../api/src/pos/tef/index.js';

/*
 * FIX-F5-O2 (itens 4 e 5): maquininha/TEF.
 *  - número de cartão (13–19 dígitos, bandeira 2–6, dígito de Luhn) no NSU ou na referência do provedor → a resposta é
 *    descartada (cobrança incerta) e o valor nunca é gravado nem aparece na mensagem; id por época em ms (13 dígitos, começa
 *    com 1) continua aceito;
 *  - adaptador: sem seguir redirecionamento (`redirect: 'error'`); 408 e 429 do provedor → incerto (pode ter cobrado);
 *  - resumo do turno: cobrança com desfazimento em curso não conta como aprovada;
 *  - simulador: NSU único, corpo estrito em confirmar/desfazer, `listen` com erro tratado.
 * Número de cartão SINTÉTICO de teste (4111 1111 1111 1111, o de teste de bandeira, passa no Luhn); nada real.
 */
const TEST_CARD = '4111111111111111';
const SCOPE = { tenantId: 'tenant-fixo2', companyId: 'company-fixo2' };
const TERMINAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SHIFT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const approvedRaw = (overrides: Record<string, unknown> = {}) => ({
  status: 'aprovada', transactionRef: 'SIM-00000001', amountCents: 1_000, nsu: '000100001', authorizationCode: 'A00001', brand: 'VISA',
  cardLast4: '1111', declineReason: null, confirmed: false, ...overrides,
});

let simulator: TefSimulator;
beforeAll(async () => {
  simulator = await startTefSimulator({ slowMs: 2_000 });
});
afterAll(async () => {
  await simulator.close();
});

describe('FIX-F5-O2 (item 4): número de cartão no NSU ou na referência → incerta, sem gravar nem mostrar o valor', () => {
  it('reconhece o número de cartão pelo Luhn e pela bandeira; id por época em ms e NSU comum passam', () => {
    expect(containsCardNumber(TEST_CARD)).toBe(true);
    expect(containsCardNumber(`REF-${TEST_CARD}-X`)).toBe(true);
    expect(containsCardNumber('4111111111111112')).toBe(false); // dígito verificador errado
    expect(containsCardNumber('1765584000000')).toBe(false); // id por época em ms (13 dígitos, começa com 1)
    expect(containsCardNumber('000100001')).toBe(false);
    expect(containsCardNumber('41111111111111111111')).toBe(false); // 20 dígitos: não é tamanho de cartão
  });

  for (const field of ['nsu', 'transactionRef'] as const) {
    it(`${field} com número de cartão → CardTerminalError incerto; a mensagem não carrega o valor`, () => {
      const failure = (() => {
        try {
          sanitizeAuthorization(approvedRaw({ [field]: field === 'nsu' ? TEST_CARD : `SIM-${TEST_CARD}` }), 1_000);
        } catch (error) {
          return error;
        }
        return null;
      })();
      expect(failure).toBeInstanceOf(CardTerminalError);
      expect(failure).toMatchObject({ failure: 'incerto', code: 'TEF_PROVIDER_RESPONSE_INVALID' });
      expect((failure as Error).message).not.toMatch(/[0-9]{13,}/u);
    });
  }

  it('referência por época em ms (13 dígitos) continua aceita', () => {
    expect(sanitizeAuthorization(approvedRaw({ transactionRef: 'TX-1765584000000' }), 1_000)).toMatchObject({ transactionRef: 'TX-1765584000000', status: 'aprovada' });
  });

  it('pelo serviço: o provedor devolve um número de cartão no NSU → a cobrança fica incerta e nada do valor é gravado', async () => {
    const backend = inMemoryTefBackend();
    backend.memory.addTerminal(SCOPE, { id: TERMINAL, code: 'CAIXA-2', active: true });
    backend.memory.addShift(SCOPE, { id: SHIFT, terminalId: TERMINAL, createdBy: 'vendedor-1' });
    const leaky: CardTerminalProvider = {
      id: 'simulador', isSimulator: true,
      authorize: async (input) => sanitizeAuthorization(approvedRaw({ amountCents: input.amountCents, nsu: TEST_CARD }), input.amountCents),
      status: async () => null,
      confirm: async () => { throw new Error('não usado'); },
      cancel: async () => { throw new Error('não usado'); },
    };
    const service = new TefService({ backend, provider: leaky });
    const ctx: TefActorContext = { scope: SCOPE, actorId: 'vendedor-1', ownOnly: false, audit: async () => undefined };
    const result = await service.start(ctx, { terminalId: TERMINAL, shiftId: SHIFT, cartRef: 'carrinho-cartao-no-nsu', method: 'debito', installments: 1, amountCents: 1_000 },
      'chave-fixo2-cartao-no-nsu-0001');
    expect(result.transaction).toMatchObject({ status: 'incerta', nsu: null, authorizationCode: null });
    expect(JSON.stringify(result)).not.toContain(TEST_CARD);
  });
});

describe('FIX-F5-O2 (item 5): adaptador, resumo do turno e simulador', () => {
  it('adaptador não segue redirecionamento (redirect: "error") e trata 408/429 como incerto', async () => {
    const seen: RequestInit[] = [];
    const statuses = [408, 429];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response(JSON.stringify({ error: { code: 'x', message: 'x' } }), { status: statuses.shift() ?? 500 });
    }) as typeof fetch;
    const adapter = new TefSimulatorAdapter({ baseUrl: 'http://127.0.0.1:4690', fetch: fetcher });
    const input = { terminalRef: 'CAIXA-2', amountCents: 1_000, method: 'debito' as const, installments: 1, idempotencyKey: 'dz23-tef:chave-fixo2-0001' };
    for (const code of ['TEF_PROVIDER_TIMEOUT', 'TEF_PROVIDER_THROTTLED']) {
      await expect(adapter.authorize(input)).rejects.toMatchObject({ failure: 'incerto', code });
    }
    expect(seen.map((init) => init.redirect)).toEqual(['error', 'error']);
  });

  it('resumo do turno: aprovada com desfazimento em curso não conta como aprovada (fica em "desfazendo")', async () => {
    const backend = inMemoryTefBackend();
    backend.memory.addTerminal(SCOPE, { id: TERMINAL, code: 'CAIXA-2', active: true });
    backend.memory.addShift(SCOPE, { id: SHIFT, terminalId: TERMINAL, createdBy: 'vendedor-1' });
    let release: (value: CardAuthorization) => void = () => undefined;
    const hanging = new Promise<CardAuthorization>((resolve) => { release = resolve; });
    const approved = (amountCents: number, status: CardAuthorization['status'] = 'aprovada'): CardAuthorization => ({
      status, transactionRef: `SIM-${amountCents}`, amountCents, nsu: `${amountCents}`, authorizationCode: 'A00001', brand: 'VISA', cardLast4: '1111',
      declineReason: null, confirmed: false,
    });
    const provider: CardTerminalProvider = {
      id: 'simulador', isSimulator: true,
      authorize: async (input) => approved(input.amountCents),
      status: async () => null,
      confirm: async () => { throw new Error('não usado'); },
      cancel: () => hanging,
    };
    const service = new TefService({ backend, provider });
    const ctx: TefActorContext = { scope: SCOPE, actorId: 'vendedor-1', ownOnly: false, audit: async () => undefined };
    const keep = await service.start(ctx, { terminalId: TERMINAL, shiftId: SHIFT, cartRef: 'carrinho-fica-0001', method: 'debito', installments: 1, amountCents: 1_000 }, 'chave-fixo2-fica-00001');
    const undo = await service.start(ctx, { terminalId: TERMINAL, shiftId: SHIFT, cartRef: 'carrinho-desfaz-0001', method: 'debito', installments: 1, amountCents: 2_000 }, 'chave-fixo2-desfaz-0001');
    const cancelling = service.cancel(ctx, undo.transaction.id, { reason: 'Cliente desistiu da compra', idempotencyKey: 'chave-fixo2-cancela-0001' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const during = await service.shiftSummary(undefined, SCOPE, SHIFT);
    expect(during.approved.debito).toEqual({ count: 1, amountCents: 1_000, feeCents: keep.transaction.feeCents ?? 0 });
    expect(during.open).toEqual({ pendente: 0, incerta: 0, desfazendo: 1 });
    release({ ...approved(2_000), status: 'cancelada' });
    await cancelling;
    const after = await service.shiftSummary(undefined, SCOPE, SHIFT);
    expect([after.approved.debito.count, after.open.desfazendo]).toEqual([1, 0]);
  });

  it('simulador: NSU único (a pendente aprovada depois não repete o NSU de outra)', async () => {
    const adapter = new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 1_500 });
    const auth = (amountCents: number, label: string) => adapter.authorize({ terminalRef: 'CAIXA-2', amountCents, method: 'debito', installments: 1, idempotencyKey: `dz23-tef:fixo2-nsu-${label}` });
    const pending = await auth(1_002, 'pendente');
    expect(pending.status).toBe('pendente');
    const others = [await auth(1_000, 'a'), await auth(1_100, 'b')];
    // 2ª leitura aprova a pendente: o NSU dela é novo, não o de quem foi aprovada no meio.
    await adapter.status({ idempotencyKey: 'dz23-tef:fixo2-nsu-pendente', transactionRef: pending.transactionRef });
    const resolved = await adapter.status({ idempotencyKey: 'dz23-tef:fixo2-nsu-pendente', transactionRef: pending.transactionRef });
    const nsus = [resolved!.nsu, ...others.map((item) => item.nsu)];
    expect(resolved!.status).toBe('aprovada');
    expect(new Set(nsus).size).toBe(3);
  });

  it('simulador: confirmar e desfazer com corpo estrito (campo a mais → 400)', async () => {
    const created = await fetch(`${simulator.url}/v1/authorizations`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ terminalRef: 'CAIXA-2', amountCents: 1_200, method: 'debito', installments: 1, idempotencyKey: 'dz23-tef:fixo2-estrito-0001' }),
    });
    const ref = (await created.json() as { transaction: { transactionRef: string } }).transaction.transactionRef;
    const post = (path: string, body: unknown) => fetch(`${simulator.url}/v1/authorizations/${ref}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await post('confirm', { idempotencyKey: 'dz23-tef:fixo2-confirma-01', cardNumber: TEST_CARD })).status).toBe(400);
    expect((await post('cancel', { amountCents: 1_200, idempotencyKey: 'dz23-tef:fixo2-cancela-01', extra: true })).status).toBe(400);
    expect((await post('confirm', { idempotencyKey: 'dz23-tef:fixo2-confirma-01' })).status).toBe(200);
    expect((await post('cancel', { amountCents: 1_200, idempotencyKey: 'dz23-tef:fixo2-cancela-01' })).status).toBe(200);
  });

  it('simulador: porta ocupada → o start falha com erro (não fica pendurado)', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const port = (blocker.address() as { port: number }).port;
    try {
      await expect(startTefSimulator({ port })).rejects.toThrow(/EADDRINUSE|em uso/u);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
