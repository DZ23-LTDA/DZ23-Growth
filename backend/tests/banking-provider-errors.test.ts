import { describe, expect, it } from 'vitest';

import {
  BANKING_ERROR_CODES,
  BankingProviderError,
  OPEN_FINANCE_SIMULATOR_DEFAULT_BASE_URL,
  POLP_DEFAULT_BASE_URL,
  POLP_UNDOCUMENTED,
  PolpBankingAdapter,
  SimulatorBankingAdapter,
  buildPolpConsentRequest,
  createBankingProvider,
  mapPolpAccount,
  mapPolpTransaction,
  openFinanceIntegrationStatus,
  type BankingProvider,
} from '../api/src/banking/open-finance/index.js';

/*
 * F3-D2: erros da porta de Open Finance, escolha do provedor pelo ambiente e o adaptador da Polp v2
 * (documentação pública https://polp.com.br/docs/celcoin, conferida em 2026-12-03). Nenhum teste fala
 * com a rede: a Polp é exercitada com um fetch falso que registra o pedido e devolve só o estado HTTP.
 */

async function errorOf(promise: Promise<unknown> | (() => unknown)): Promise<BankingProviderError> {
  try {
    if (typeof promise === 'function') promise();
    else await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BankingProviderError);
    return error as BankingProviderError;
  }
  throw new Error('esperava erro do provedor');
}

type Call = { url: string; method: string; headers: Record<string, string>; body: string | null };

function fakeFetch(respond: (call: Call) => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const call: Call = { url: String(input), method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? init.body : null };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetch: impl, calls };
}

const polp = (fetchImpl: typeof fetch, options: { clientId?: string; clientSecret?: string } = {}) => new PolpBankingAdapter({
  network: 'public',
  clientId: options.clientId ?? 'polp-client-teste',
  clientSecret: options.clientSecret ?? 'polp-secret-teste',
  fetch: fetchImpl,
});

describe('BankingProviderError', () => {
  it('tem os códigos da porta, cada um com o estado HTTP padrão', () => {
    expect([...BANKING_ERROR_CODES].sort()).toEqual([
      'BANKING_AUTH',
      'BANKING_CONSENT_EXPIRED',
      'BANKING_INVALID_REQUEST',
      'BANKING_INVALID_RESPONSE',
      'BANKING_NOT_CONFIGURED',
      'BANKING_TIMEOUT',
      'BANKING_UNAVAILABLE',
      'BANKING_WEBHOOK_SIGNATURE_INVALID',
    ]);
    const expected: Record<string, number> = {
      BANKING_NOT_CONFIGURED: 503,
      BANKING_AUTH: 502,
      BANKING_CONSENT_EXPIRED: 409,
      BANKING_TIMEOUT: 504,
      BANKING_UNAVAILABLE: 503,
      BANKING_INVALID_RESPONSE: 502,
      BANKING_WEBHOOK_SIGNATURE_INVALID: 400,
      BANKING_INVALID_REQUEST: 422,
    };
    for (const code of BANKING_ERROR_CODES) {
      const error = new BankingProviderError(code);
      expect(error.statusCode).toBe(expected[code]);
      expect(error.message.length).toBeGreaterThan(20);
      expect(error.name).toBe('BankingProviderError');
    }
    expect(new BankingProviderError('BANKING_AUTH', 'texto próprio', 401)).toMatchObject({ code: 'BANKING_AUTH', message: 'texto próprio', statusCode: 401 });
  });
});

describe('createBankingProvider (ambiente)', () => {
  it('none (padrão) → sem provedor; estado "sem_credencial"', () => {
    expect(createBankingProvider({ NODE_ENV: 'development' })).toBeNull();
    expect(createBankingProvider({ NODE_ENV: 'development', OPEN_FINANCE_PROVIDER: 'none' })).toBeNull();
    expect(openFinanceIntegrationStatus({ NODE_ENV: 'development' })).toEqual({ id: 'open-finance', provider: 'none', mode: 'sem_credencial' });
  });

  it('simulador fora de produção → adaptador do simulador em loopback (padrão 127.0.0.1:4620)', () => {
    const provider = createBankingProvider({ NODE_ENV: 'development', OPEN_FINANCE_PROVIDER: 'simulador' });
    expect(provider).toBeInstanceOf(SimulatorBankingAdapter);
    expect(provider!.id).toBe('simulador');
    expect(OPEN_FINANCE_SIMULATOR_DEFAULT_BASE_URL).toBe('http://127.0.0.1:4620');
    expect(openFinanceIntegrationStatus({ NODE_ENV: 'development', OPEN_FINANCE_PROVIDER: 'simulador' }).mode).toBe('simulador');
  });

  it('simulador em produção é recusado', () => {
    expect(() => createBankingProvider({ NODE_ENV: 'production', OPEN_FINANCE_PROVIDER: 'simulador' })).toThrow(/OPEN_FINANCE_SIMULATOR_FORBIDDEN_IN_PRODUCTION/u);
  });

  it('simulador com URL que não é loopback é recusado', () => {
    expect(() => createBankingProvider({ NODE_ENV: 'development', OPEN_FINANCE_PROVIDER: 'simulador', OPEN_FINANCE_API_BASE_URL: 'https://api.polp.com.br/api/v2' })).toThrow(/OPEN_FINANCE_SIMULATOR_REQUIRES_LOOPBACK/u);
  });

  it('provedor desconhecido é recusado', () => {
    expect(() => createBankingProvider({ NODE_ENV: 'development', OPEN_FINANCE_PROVIDER: 'pluggy' })).toThrow(/OPEN_FINANCE_PROVIDER_INVALID/u);
  });

  it('polp sem as chaves → toda chamada 503 BANKING_NOT_CONFIGURED e saúde "nao_configurado" sem rede', async () => {
    const provider = createBankingProvider({ NODE_ENV: 'production', OPEN_FINANCE_PROVIDER: 'polp', OPEN_FINANCE_CLIENT_SECRET: 'replace-with-open-finance-client-secret' }) as BankingProvider;
    expect(provider.id).toBe('polp');
    for (const call of [
      () => provider.createConnectLink({ state: 's'.repeat(32), redirectUrl: 'https://app.exemplo/retorno' }),
      () => provider.exchangeCallback({ state: 's'.repeat(32), code: 'c' }),
      () => provider.listAccounts('item'),
      () => provider.listTransactions({ itemId: 'item', providerAccountId: 'conta', from: '2027-01-01', to: '2027-01-31' }),
      () => provider.revoke('item'),
    ]) {
      const error = await errorOf(call());
      expect(error.code).toBe('BANKING_NOT_CONFIGURED');
      expect(error.statusCode).toBe(503);
    }
    const signature = await errorOf(() => provider.verifyWebhook(Buffer.from('{}'), {}));
    expect(signature.code).toBe('BANKING_NOT_CONFIGURED');
    const health = await provider.healthCheck();
    expect(health).toMatchObject({ status: 'nao_configurado', latencyMs: null });
    expect(openFinanceIntegrationStatus({ NODE_ENV: 'production', OPEN_FINANCE_PROVIDER: 'polp' }).mode).toBe('sem_credencial');
  });

  it('polp com as chaves → adaptador da Polp em https (padrão a base v2)', () => {
    const env = { NODE_ENV: 'production', OPEN_FINANCE_PROVIDER: 'polp', OPEN_FINANCE_CLIENT_ID: '9b0f8c1e-1111-4222-8333-444455556666', OPEN_FINANCE_CLIENT_SECRET: 'segredo-real-de-teste' };
    expect(createBankingProvider(env)).toBeInstanceOf(PolpBankingAdapter);
    expect(POLP_DEFAULT_BASE_URL).toBe('https://api.polp.com.br/api/v2');
    expect(openFinanceIntegrationStatus(env).mode).toBe('real');
    expect(() => createBankingProvider({ ...env, OPEN_FINANCE_API_BASE_URL: 'http://api.polp.com.br/api/v2' })).toThrow(/OPEN_FINANCE_BASE_URL_MUST_USE_HTTPS/u);
  });
});

describe('Polp v2 — o que a documentação pública descreve', () => {
  it('pedido de consentimento v3: rota, cabeçalhos e corpo documentados (sem chamar a rede)', () => {
    const request = buildPolpConsentRequest(POLP_DEFAULT_BASE_URL, {
      state: 'estado-0123456789-abcdef',
      redirectUrl: 'https://app.dz23.local/retorno',
      institutionId: '550e8400-e29b-41d4-a716-446655440000',
      holder: { cpf: '123.456.789-09', cnpj: '11.222.333/0001-81' },
    });
    expect(request).toEqual({
      method: 'POST',
      url: 'https://api.polp.com.br/api/v2/consents',
      headers: { 'x-consent-version': '3', 'content-type': 'application/json', accept: 'application/json' },
      body: {
        institution_id: '550e8400-e29b-41d4-a716-446655440000',
        cpf: '12345678909',
        cnpj: '11222333000181',
        cliente_user_id: 'estado-0123456789-abcdef',
        products: ['ACCOUNT'],
        redirectUrl: 'https://app.dz23.local/retorno',
      },
    });
  });

  it('consentimento sem instituição ou sem CPF → BANKING_INVALID_REQUEST (a Polp exige os dois)', async () => {
    const error = await errorOf(() => buildPolpConsentRequest(POLP_DEFAULT_BASE_URL, { state: 'estado-0123456789', redirectUrl: 'https://app/retorno' }));
    expect(error.code).toBe('BANKING_INVALID_REQUEST');
    expect(error.statusCode).toBe(422);
  });

  it('conta: campos da raiz (compe_code, branch_code, number, check_digit, type, balance.available_amount)', () => {
    expect(mapPolpAccount({
      id: '550e8400-e29b-41d4-a716-446655440000',
      consent_id: 'bb0e8400-e29b-41d4-a716-446655440006',
      number: '12345',
      branch_code: '0001',
      check_digit: '6',
      type: 'CONTA_DEPOSITO_A_VISTA',
      compe_code: '341',
      subtype: 'INDIVIDUAL',
      currency: 'BRL',
      balance: {
        update_date_time: '2024-04-15T10:00:00.000000Z',
        has_reserved_balance: false,
        available_amount: { amount: '1500.00', currency: 'BRL' },
        blocked_amount: { amount: '0.00', currency: 'BRL' },
        automatically_invested_amount: { amount: '200.00', currency: 'BRL' },
        updated_at: '2024-04-15T10:00:00.000000Z',
      },
      overdraft_limit: null,
    }, 'Itaú Unibanco')).toEqual({
      providerAccountId: '550e8400-e29b-41d4-a716-446655440000',
      bankCode: '341',
      bankName: 'Itaú Unibanco',
      branch: '0001',
      number: '12345-6',
      kind: 'corrente',
      balanceCents: 150_000,
      balanceAt: '2024-04-15T10:00:00.000000Z',
    });
    expect(mapPolpAccount({ id: 'a', number: '9', type: 'CONTA_POUPANCA', compe_code: '001', balance: null }, 'Banco do Brasil')).toMatchObject({ kind: 'poupanca', balanceCents: null, balanceAt: null, branch: null, number: '9' });
    expect(mapPolpAccount({ id: 'b', number: '9', type: 'CONTA_PAGAMENTO_PRE_PAGA', compe_code: '260' }, 'Nu').kind).toBe('outro');
  });

  it('conta com saldo em outra moeda ou campo obrigatório faltando → BANKING_INVALID_RESPONSE', async () => {
    expect((await errorOf(() => mapPolpAccount({ id: 'a', number: '1', type: 'CONTA_DEPOSITO_A_VISTA', balance: { available_amount: { amount: '1.00', currency: 'USD' } } }, 'X'))).code).toBe('BANKING_INVALID_RESPONSE');
    expect((await errorOf(() => mapPolpAccount({ number: '1', type: 'CONTA_DEPOSITO_A_VISTA' }, 'X'))).code).toBe('BANKING_INVALID_RESPONSE');
    expect((await errorOf(() => mapPolpAccount({ id: 'a', number: '1', type: 'CONTA_INVENTADA' }, 'X'))).code).toBe('BANKING_INVALID_RESPONSE');
  });

  it('transação: CREDITO positivo, DEBITO negativo, data no fuso de São Paulo, contraparte', () => {
    const base = {
      id: 'tx-1',
      account_id: 'conta-1',
      transaction_name: 'Pagto TARIFA PACOTE',
      transaction_date_time: '2027-03-01T01:30:00.000Z', // 28/02 22h30 em São Paulo
      type: 'PACOTE_TARIFA_SERVICOS',
      credit_debit_type: 'DEBITO',
      transaction_amount: { amount: '45.90', currency: 'BRL' },
      partie_cnpj_cpf: null,
      counterparty: null,
    };
    expect(mapPolpTransaction(base)).toEqual({
      providerTxId: 'tx-1',
      postedOn: '2027-02-28',
      amountCents: -4_590,
      description: 'Pagto TARIFA PACOTE',
      counterpartyName: null,
      counterpartyDocument: null,
    });
    expect(mapPolpTransaction({
      ...base,
      id: 'tx-2',
      transaction_name: 'PIX RECEBIDO',
      credit_debit_type: 'CREDITO',
      transaction_amount: { amount: '1234.56', currency: 'BRL' },
      partie_cnpj_cpf: '11.222.333/0001-81',
      counterparty: { name: 'NETFLIX ENTRETENIMENTO BRASIL LTDA.', alias: 'Netflix', tax_id: '13487809000140' },
    })).toMatchObject({ amountCents: 123_456, counterpartyName: 'NETFLIX ENTRETENIMENTO BRASIL LTDA.', counterpartyDocument: '11222333000181' });
    expect(mapPolpTransaction({ ...base, id: 'tx-3', counterparty: { name: null, alias: 'Loja', tax_id: '13487809000140' } })).toMatchObject({ counterpartyName: 'Loja', counterpartyDocument: '13487809000140' });
  });

  it('transação com valor inválido, sinal desconhecido ou moeda estrangeira → BANKING_INVALID_RESPONSE', async () => {
    const base = { id: 't', transaction_name: 'x', transaction_date_time: '2027-01-01T12:00:00Z', credit_debit_type: 'CREDITO', transaction_amount: { amount: '1.00', currency: 'BRL' } };
    for (const broken of [
      { ...base, transaction_amount: { amount: '1,00', currency: 'BRL' } },
      { ...base, transaction_amount: { amount: '-1.00', currency: 'BRL' } },
      { ...base, transaction_amount: { amount: '1.00', currency: 'USD' } },
      { ...base, credit_debit_type: 'ESTORNO' },
      { ...base, transaction_date_time: 'ontem' },
      { ...base, id: '' },
    ]) {
      expect((await errorOf(() => mapPolpTransaction(broken))).code).toBe('BANKING_INVALID_RESPONSE');
    }
  });

  it('revogar: DELETE /consents/{id} com x-api-client e x-api-secret; 404 (já excluído) conta como revogado', async () => {
    const ok = fakeFetch(() => new Response(null, { status: 204 }));
    await polp(ok.fetch).revoke('bb0e8400-e29b-41d4-a716-446655440006');
    expect(ok.calls).toEqual([{
      url: 'https://api.polp.com.br/api/v2/consents/bb0e8400-e29b-41d4-a716-446655440006',
      method: 'DELETE',
      headers: { 'x-api-client': 'polp-client-teste', 'x-api-secret': 'polp-secret-teste', accept: 'application/json' },
      body: null,
    }]);
    const gone = fakeFetch(() => new Response(null, { status: 404 }));
    await expect(polp(gone.fetch).revoke('bb0e8400-e29b-41d4-a716-446655440006')).resolves.toBeUndefined();
  });

  it('estados HTTP documentados viram os erros da porta (401/402/403 → AUTH; 429 e 5xx → UNAVAILABLE)', async () => {
    for (const [status, code] of [[401, 'BANKING_AUTH'], [402, 'BANKING_AUTH'], [403, 'BANKING_AUTH'], [429, 'BANKING_UNAVAILABLE'], [500, 'BANKING_UNAVAILABLE'], [503, 'BANKING_UNAVAILABLE'], [422, 'BANKING_INVALID_RESPONSE']] as const) {
      const server = fakeFetch(() => new Response('{"message":"x"}', { status }));
      const error = await errorOf(polp(server.fetch).revoke('bb0e8400-e29b-41d4-a716-446655440006'));
      expect(error.code).toBe(code);
      expect(error.message).not.toContain('polp-secret-teste');
    }
  });

  it('id do consentimento que não é uuid nem chega à rede', async () => {
    const server = fakeFetch(() => new Response(null, { status: 204 }));
    const error = await errorOf(polp(server.fetch).revoke('../institutions'));
    expect(error.code).toBe('BANKING_INVALID_REQUEST');
    expect(server.calls).toHaveLength(0);
  });

  it('rede que não responde no prazo → BANKING_TIMEOUT', async () => {
    const hanging = fakeFetch((call) => new Promise<Response>(() => {
      void call;
    }));
    const adapter = new PolpBankingAdapter({ network: 'public', clientId: 'c', clientSecret: 's', fetch: ((input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_, reject) => {
      void hanging.fetch(input, init);
      init?.signal?.addEventListener('abort', () => reject(new DOMException('abortado', 'AbortError')));
    })) as typeof fetch, timeoutMs: 30 });
    const error = await errorOf(adapter.revoke('bb0e8400-e29b-41d4-a716-446655440006'));
    expect(error.code).toBe('BANKING_TIMEOUT');
  });

  it('saúde: só GET /institutions (rota pública), sem credencial e sem dado de cliente', async () => {
    const server = fakeFetch(() => new Response('[]', { status: 200 }));
    const health = await polp(server.fetch).healthCheck();
    expect(server.calls.map((call) => `${call.method} ${call.url}`)).toEqual(['GET https://api.polp.com.br/api/v2/institutions']);
    expect(server.calls[0]!.headers['x-api-secret']).toBeUndefined();
    // A API respondeu, mas o mapeamento das leituras segue BLOCKED: a saúde diz isso, não "ok".
    expect(health.status).toBe('degradado');
    expect(health.message).toMatch(/aguardando documentação/u);

    const down = fakeFetch(() => new Response(null, { status: 503 }));
    expect((await polp(down.fetch).healthCheck()).status).toBe('falha');
  });

  it('webhook da Polp (só aviso, sem assinatura documentada): consents e accounts.transactions', () => {
    const adapter = polp(fakeFetch(() => new Response(null, { status: 500 })).fetch);
    const consent = Buffer.from(JSON.stringify({ event: 'consents', resource: 'consents', resource_id: 'bb0e8400-e29b-41d4-a716-446655440006' }));
    const first = adapter.verifyWebhook(consent, {});
    expect(first).toMatchObject({ type: 'item.updated', itemId: 'bb0e8400-e29b-41d4-a716-446655440006', providerAccountId: null });
    // Sem id de evento no payload: o id é derivado do corpo (o mesmo aviso repetido tem o mesmo id).
    expect(adapter.verifyWebhook(Buffer.from(consent), {}).eventId).toBe(first.eventId);

    const transactions = adapter.verifyWebhook(Buffer.from(JSON.stringify({
      event: 'accounts.transactions',
      resource: 'accounts',
      resource_id: '550e8400-e29b-41d4-a716-446655440000',
      query_parameters: 'fromCreatedAt=2026-07-17T13:00:00.000000&toCreatedAt=2026-07-17T13:00:05.000000&fromUpdatedAt=2026-07-17T13:00:00.000000&toUpdatedAt=2026-07-17T13:00:05.000000',
    })), {});
    expect(transactions).toMatchObject({ type: 'transactions.created', itemId: null, providerAccountId: '550e8400-e29b-41d4-a716-446655440000', occurredAt: '2026-07-17T13:00:05.000Z' });
  });

  it('webhook da Polp fora do formato documentado → recusado sem detalhe', async () => {
    const adapter = polp(fakeFetch(() => new Response(null, { status: 500 })).fetch);
    for (const body of ['nada', '[]', JSON.stringify({ event: 'consents' }), JSON.stringify({ event: 'consents', resource: 'consents', resource_id: 'não-é-uuid' }), 'x'.repeat(300 * 1024)]) {
      const error = await errorOf(() => adapter.verifyWebhook(Buffer.from(body), {}));
      expect(error.code).toBe('BANKING_WEBHOOK_SIGNATURE_INVALID');
      expect(error.statusCode).toBe(400);
    }
  });

  it('o que a documentação pública NÃO descreve fica BLOCKED: falha fechado ANTES de chamar a rede', async () => {
    expect(POLP_UNDOCUMENTED.length).toBeGreaterThanOrEqual(3);
    const server = fakeFetch(() => new Response('{}', { status: 200 }));
    const adapter = polp(server.fetch);
    for (const call of [
      () => adapter.createConnectLink({ state: 'estado-0123456789', redirectUrl: 'https://app/retorno', institutionId: '550e8400-e29b-41d4-a716-446655440000', holder: { cpf: '12345678909' } }),
      () => adapter.exchangeCallback({ state: 'estado-0123456789', code: 'c' }),
      () => adapter.listAccounts('bb0e8400-e29b-41d4-a716-446655440006'),
      () => adapter.listTransactions({ itemId: 'bb0e8400-e29b-41d4-a716-446655440006', providerAccountId: '550e8400-e29b-41d4-a716-446655440000', from: '2027-01-01', to: '2027-01-31' }),
    ]) {
      const error = await errorOf(call());
      expect(error.code).toBe('BANKING_NOT_CONFIGURED');
      expect(error.message).toMatch(/aguardando documentação/u);
    }
    // Nada saiu: criar consentimento na Polp consome a cota do CPF/CNPJ e não pode ficar sem leitura.
    expect(server.calls).toHaveLength(0);
  });
});
