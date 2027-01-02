import { describe, expect, it, vi } from 'vitest';

import { loadEnv } from '../api/src/config/env.js';
import {
  CreditApiError,
  CreditCheckService,
  CreditProviderError,
  SerasaAdapter,
  assessCredit,
  createCreditCheckProvider,
  creditCheckIntegrationStatus,
  creditStatusFor,
  idempotentCreditCheckId,
  inMemoryCreditChecksStore,
} from '../api/src/credit/index.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import { cnpjEndingWith, cpfEndingWith } from './helpers/credit-documents.js';
import { validEnv } from './helpers/env.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { CreditCheckProvider, CreditReport, CreditWriteContext } from '../api/src/credit/index.js';

/*
 * F2-B5: regras da consulta de crédito sem HTTP e sem banco (repositórios em memória; o Postgres real
 * está em credit-checks.integration.test.ts):
 *   - nada é cobrado sem confirmCost (400 com o custo estimado);
 *   - consulta de menos de 30 dias é reaproveitada (nada cobrado), salvo force;
 *   - mesma idempotencyKey devolve a mesma consulta, inclusive em pedidos simultâneos;
 *   - provedor desligado → 503 "pronta, aguardando credencial"; prazo → 504; nada gravado;
 *   - a situação de crédito da pessoa segue a recomendação; auditoria sem o resultado detalhado.
 * E o ambiente: CREDIT_PROVIDER=none|simulador|serasa; produção recusa o simulador.
 */
const SCOPE = { tenantId: 'tenant_b5', companyId: 'empresa-a' };
const ACTOR = 'financeiro-b5';
const DAY = 24 * 60 * 60 * 1000;

function report(overrides: Partial<CreditReport> = {}): CreditReport {
  return {
    provider: 'simulador',
    protocol: 'protocolo-1',
    checkedAt: '2026-12-01T12:00:00.000Z',
    score: 820,
    riskBand: 'baixo',
    negativeRecords: { count: 0, totalCents: 0 },
    protests: { count: 0, totalCents: 0 },
    lawsuits: { count: 0 },
    bankruptcy: false,
    recommendation: 'aprovar',
    ...overrides,
  };
}

function fakeProvider(result: () => Promise<CreditReport> = async () => report()): CreditCheckProvider & { calls: number } {
  const provider = {
    id: 'simulador' as const,
    calls: 0,
    async check() {
      provider.calls += 1;
      return result();
    },
  };
  return provider;
}

async function setup(options: { provider?: CreditCheckProvider | null; costHintCents?: number | null; now?: () => Date; document?: string | null } = {}) {
  const parties = inMemoryPartiesStore();
  const party = await parties.repository.create(undefined, SCOPE, {
    kind: 'pj',
    roles: ['customer'],
    name: 'Cliente Sintético Ltda',
    ...(options.document === null ? {} : { document: { kind: 'cnpj', value: options.document ?? cnpjEndingWith(0) } }),
  }, 'dono-b5');
  const store = inMemoryCreditChecksStore(parties);
  const events: AuditEvent[] = [];
  const service = new CreditCheckService({
    store,
    provider: options.provider === undefined ? fakeProvider() : options.provider,
    costHintCents: options.costHintCents === undefined ? 1_290 : options.costHintCents,
    ...(options.now ? { now: options.now } : {}),
  });
  const context = (overrides: Partial<CreditWriteContext> = {}): CreditWriteContext => ({
    scope: SCOPE,
    actorId: ACTOR,
    audit: async (event) => { events.push(event); },
    authorize: () => undefined,
    ...overrides,
  });
  return { parties, party, store, service, events, context };
}

async function apiError(promise: Promise<unknown>): Promise<CreditApiError | CreditProviderError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CreditApiError || error instanceof CreditProviderError) return error;
    throw error;
  }
  throw new Error('esperava erro');
}

describe('consulta já paga com o banco ocupado', () => {
  const ocupado = () => Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
  const falhando = async (vezes: number) => {
    const provider = fakeProvider();
    const montagem = await setup({ provider });
    const gravar = montagem.store.insert.bind(montagem.store);
    let faltam = vezes;
    montagem.store.insert = async (...args) => { if (faltam > 0) { faltam -= 1; throw ocupado(); } return gravar(...args); };
    return { ...montagem, provider };
  };

  it('insiste em gravar sem consultar de novo', async () => {
    const { service, context, party, provider, events } = await falhando(2);
    expect(await service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-paga-insiste' })).toMatchObject({ reused: false });
    expect([provider.calls, events.length]).toEqual([1, 1]);
  });

  it('se não der, diz que foi cobrada e pede para não repetir', async () => {
    const { service, context, party, provider } = await falhando(9);
    const erro = await apiError(service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-paga-desiste' }));
    expect(erro).toMatchObject({ statusCode: 503, code: 'CREDIT_CHECK_NOT_RECORDED', message: expect.stringContaining('Não consulte de novo') });
    expect(provider.calls).toBe(1);
  });
});

describe('regra de recomendação (DZ23, sem provedor)', () => {
  it('aprovar só sem restrição e com score de 500 para cima; dado que falta nunca aprova', () => {
    expect(assessCredit({ score: 820, negativeCount: 0, protestCount: 0, lawsuitCount: 0, bankruptcy: false })).toEqual({ riskBand: 'baixo', recommendation: 'aprovar' });
    expect(assessCredit({ score: null, negativeCount: 0, protestCount: 0, lawsuitCount: null, bankruptcy: null })).toEqual({ riskBand: 'indisponivel', recommendation: 'analisar' });
    expect(assessCredit({ score: 450, negativeCount: 0, protestCount: 0, lawsuitCount: 0, bankruptcy: false })).toEqual({ riskBand: 'medio', recommendation: 'analisar' });
    expect(assessCredit({ score: 700, negativeCount: 1, protestCount: 0, lawsuitCount: 0, bankruptcy: false })).toEqual({ riskBand: 'medio', recommendation: 'analisar' });
    expect(assessCredit({ score: 420, negativeCount: 0, protestCount: 1, lawsuitCount: 0, bankruptcy: false })).toEqual({ riskBand: 'alto', recommendation: 'analisar' });
    expect(assessCredit({ score: 900, negativeCount: 0, protestCount: 0, lawsuitCount: 0, bankruptcy: true })).toEqual({ riskBand: 'alto', recommendation: 'recusar' });
    expect(assessCredit({ score: 120, negativeCount: 0, protestCount: 0, lawsuitCount: 0, bankruptcy: false })).toEqual({ riskBand: 'alto', recommendation: 'recusar' });
  });

  it('situação da pessoa pela recomendação: ok, atencao, bloqueado', () => {
    expect(creditStatusFor('aprovar')).toBe('ok');
    expect(creditStatusFor('analisar')).toBe('atencao');
    expect(creditStatusFor('recusar')).toBe('bloqueado');
  });
});

describe('CreditCheckService.request', () => {
  it('sem confirmCost → 400 CREDIT_COST_CONFIRMATION_REQUIRED com o custo estimado; nada chamado, nada gravado', async () => {
    const provider = fakeProvider();
    const { service, party, store, context } = await setup({ provider });
    for (const confirmCost of [undefined, false]) {
      const error = await apiError(service.request(context(), party.id, { ...(confirmCost === undefined ? {} : { confirmCost }), idempotencyKey: 'chave-b5-0001' }));
      expect(error).toBeInstanceOf(CreditApiError);
      expect(error).toMatchObject({ statusCode: 400, code: 'CREDIT_COST_CONFIRMATION_REQUIRED', details: { costHintCents: 1_290 } });
      expect(error.message).toMatch(/confirm/iu);
    }
    expect(provider.calls).toBe(0);
    expect(store.checks()).toHaveLength(0);
  });

  it('custo desconhecido sai como costHintCents null (a tela avisa "custo do contrato com o provedor")', async () => {
    const { service, party, context } = await setup({ costHintCents: null });
    const error = await apiError(service.request(context(), party.id, { idempotencyKey: 'chave-b5-0002' }));
    expect(error).toMatchObject({ code: 'CREDIT_COST_CONFIRMATION_REQUIRED', details: { costHintCents: null } });
  });

  it('consulta confirmada: chama o provedor uma vez, grava, atualiza a situação da pessoa e audita sem o resultado', async () => {
    const provider = fakeProvider(async () => report({ score: 410, riskBand: 'alto', recommendation: 'analisar', protests: { count: 1, totalCents: 82_000 } }));
    const { service, party, parties, store, events, context } = await setup({ provider });
    const { check, reused } = await service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0003' });
    expect(reused).toBe(false);
    expect(provider.calls).toBe(1);
    expect(check).toMatchObject({
      partyId: party.id,
      provider: 'simulador',
      protocol: 'protocolo-1',
      score: 410,
      riskBand: 'alto',
      recommendation: 'analisar',
      protests: { count: 1, totalCents: 82_000 },
      legalBasis: 'protecao_credito_lgpd_art7_x',
      requestedBy: ACTOR,
    });
    expect(check.id).toBe(idempotentCreditCheckId(SCOPE, ACTOR, party.id, 'chave-b5-0003'));
    expect(store.checks()).toHaveLength(1);
    expect((await parties.repository.get(SCOPE, party.id))?.creditStatus).toBe('atencao');

    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({ action: 'credit.check', resource: 'parties', recordId: party.id });
    expect(event!.after).toEqual({ creditCheckId: check.id, provider: 'simulador', legalBasis: 'protecao_credito_lgpd_art7_x' });
    expect(event!.before).toBeUndefined();
    for (const secret of ['410', 'analisar', 'alto', '820', 'protocolo-1']) expect(event!.summary).not.toContain(secret);
  });

  it('consulta de menos de 30 dias é reaproveitada (reused: true, nada cobrado); com force, nova consulta paga', async () => {
    let now = new Date('2026-12-01T12:00:00.000Z');
    const provider = fakeProvider();
    const { service, party, store, events, context } = await setup({ provider, now: () => now });
    const first = await service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0004' });

    now = new Date(now.getTime() + 29 * DAY);
    const again = await service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0005' });
    expect(again).toEqual({ check: first.check, reused: true });
    expect(provider.calls).toBe(1);
    expect(store.checks()).toHaveLength(1);
    expect(events).toHaveLength(1);

    const forced = await service.request(context(), party.id, { confirmCost: true, force: true, idempotencyKey: 'chave-b5-0006' });
    expect(forced.reused).toBe(false);
    expect(forced.check.id).not.toBe(first.check.id);
    expect(provider.calls).toBe(2);
    expect(store.checks()).toHaveLength(2);
  });

  it('depois de 30 dias a consulta antiga não vale mais: chama o provedor de novo', async () => {
    let now = new Date('2026-12-01T12:00:00.000Z');
    const provider = fakeProvider();
    const { service, party, context } = await setup({ provider, now: () => now });
    await service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0007' });
    now = new Date(now.getTime() + 30 * DAY + 1_000);
    const later = await service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0008' });
    expect(later.reused).toBe(false);
    expect(provider.calls).toBe(2);
  });

  it('mesma idempotencyKey devolve a mesma consulta, inclusive em pedidos simultâneos (um pagamento só)', async () => {
    const provider = fakeProvider(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return report();
    });
    const { service, party, store, context } = await setup({ provider });
    const command = { confirmCost: true, force: true, idempotencyKey: 'chave-b5-0009' };
    const [a, b] = await Promise.all([service.request(context(), party.id, command), service.request(context(), party.id, command)]);
    expect(a.check).toEqual(b.check);
    expect(provider.calls).toBe(1);
    expect(store.checks()).toHaveLength(1);
    const repeated = await service.request(context(), party.id, command);
    expect(repeated.check).toEqual(a.check);
    expect(provider.calls).toBe(1);
  });

  it('provedor desligado (none) → 503 CREDIT_PROVIDER_NOT_CONFIGURED "pronta, aguardando credencial"', async () => {
    const { service, party, store, context } = await setup({ provider: null });
    const error = await apiError(service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0010' }));
    expect(error).toMatchObject({ statusCode: 503, code: 'CREDIT_PROVIDER_NOT_CONFIGURED' });
    expect(error.message).toContain('A consulta de crédito está pronta e aguarda a credencial do provedor.');
    expect(store.checks()).toHaveLength(0);
  });

  it('prazo estourado → 504 CREDIT_PROVIDER_TIMEOUT; nada gravado, situação da pessoa intacta', async () => {
    const provider = fakeProvider(async () => {
      throw new CreditProviderError('CREDIT_PROVIDER_TIMEOUT', 'A Serasa não respondeu em 10 segundos.', 504);
    });
    const { service, party, parties, store, events, context } = await setup({ provider });
    const error = await apiError(service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0011' }));
    expect(error).toMatchObject({ statusCode: 504, code: 'CREDIT_PROVIDER_TIMEOUT' });
    expect(store.checks()).toHaveLength(0);
    expect(events).toHaveLength(0);
    expect((await parties.repository.get(SCOPE, party.id))?.creditStatus).toBe('sem_consulta');
  });

  it('auditoria falhou → nada gravado (nem a consulta nem a situação da pessoa)', async () => {
    const { service, party, parties, store, context } = await setup();
    const error = await service.request(context({ audit: async () => { throw new Error('trilha fora'); } }), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0012' })
      .then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(store.checks()).toHaveLength(0);
    expect((await parties.repository.get(SCOPE, party.id))?.creditStatus).toBe('sem_consulta');
  });

  it('a permissão é reconferida com a pessoa travada, antes de chamar o provedor', async () => {
    const provider = fakeProvider();
    const { service, party, context } = await setup({ provider });
    const authorize = vi.fn(() => { throw new CreditApiError(403, 'ACCESS_ACTION_DENIED', 'Sem acesso.'); });
    const error = await apiError(service.request(context({ authorize }), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0013' }));
    expect(error).toMatchObject({ statusCode: 403 });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ id: party.id, roles: ['customer'], ownerId: 'dono-b5' }));
    expect(provider.calls).toBe(0);
  });

  it('pessoa sem CPF/CNPJ → 422 CREDIT_PARTY_DOCUMENT_REQUIRED; pessoa inexistente → 404', async () => {
    const { service, party, context } = await setup({ document: null });
    expect(await apiError(service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0014' })))
      .toMatchObject({ statusCode: 422, code: 'CREDIT_PARTY_DOCUMENT_REQUIRED' });
    expect(await apiError(service.request(context(), '00000000-0000-4000-8000-000000000000', { confirmCost: true, idempotencyKey: 'chave-b5-0015' })))
      .toMatchObject({ statusCode: 404, code: 'PARTY_NOT_FOUND' });
  });

  it('o provedor recebe o documento da pessoa e a finalidade "concessao_credito"', async () => {
    const document = cpfEndingWith(0);
    const check = vi.fn(async () => report());
    const parties = inMemoryPartiesStore();
    const person = await parties.repository.create(undefined, SCOPE, { kind: 'pf', roles: ['customer'], name: 'Pessoa Sintética', document: { kind: 'cpf', value: document } }, 'dono-b5');
    const service = new CreditCheckService({ store: inMemoryCreditChecksStore(parties), provider: { id: 'simulador', check }, costHintCents: 0 });
    await service.request({ scope: SCOPE, actorId: ACTOR, audit: async () => undefined, authorize: () => undefined }, person.id, { confirmCost: true, idempotencyKey: 'chave-b5-0016' });
    expect(check).toHaveBeenCalledWith({ document: { kind: 'cpf', value: document }, purpose: 'concessao_credito' });
  });
});

describe('CreditCheckService.history', () => {
  it('lista as consultas da pessoa, da mais nova para a mais antiga', async () => {
    let now = new Date('2026-10-01T12:00:00.000Z');
    const { service, party, context } = await setup({ now: () => now });
    await service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0101' });
    now = new Date('2026-12-01T12:00:00.000Z');
    await service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-b5-0102' });
    const history = await service.history(SCOPE, party.id);
    expect(history).toHaveLength(2);
    expect(Date.parse(history[0]!.createdAt)).toBeGreaterThan(Date.parse(history[1]!.createdAt));
  });
});

describe('ambiente da consulta de crédito', () => {
  it('padrão: none (sem provedor) → serviço pronto, aguardando credencial', () => {
    const env = loadEnv(validEnv());
    expect(env.CREDIT_PROVIDER).toBe('none');
    expect(env.SERASA_BASE_URL).toBe('https://api.serasaexperian.com.br');
    expect(createCreditCheckProvider(env)).toBeNull();
    expect(creditCheckIntegrationStatus(env)).toEqual({ id: 'consulta-credito', provider: 'none', mode: 'sem_credencial' });
  });

  it('produção recusa o simulador', () => {
    expect(() => loadEnv(validEnv({ NODE_ENV: 'production', CREDIT_PROVIDER: 'simulador', SERASA_BASE_URL: 'http://127.0.0.1:4610' })))
      .toThrow('CREDIT_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  });

  it('simulador só com URL de loopback; vira o adaptador em loopback', () => {
    expect(() => loadEnv(validEnv({ CREDIT_PROVIDER: 'simulador', SERASA_BASE_URL: 'https://api.serasaexperian.com.br' })))
      .toThrow('CREDIT_SIMULATOR_REQUIRES_LOOPBACK_URL');
    const env = loadEnv(validEnv({ CREDIT_PROVIDER: 'simulador', SERASA_BASE_URL: 'http://127.0.0.1:4610' }));
    const provider = createCreditCheckProvider(env);
    expect(provider).toBeInstanceOf(SerasaAdapter);
    expect(provider?.id).toBe('simulador');
    expect(creditCheckIntegrationStatus(env)).toEqual({ id: 'consulta-credito', provider: 'simulador', mode: 'simulador' });
  });

  it('serasa só vira provedor com id e segredo de verdade (nada de placeholder) e https', () => {
    // F2-FIX6: sem credencial (ou com placeholder) a API sobe sem provedor (503 "aguardando credencial").
    expect(createCreditCheckProvider(loadEnv(validEnv({ CREDIT_PROVIDER: 'serasa' })))).toBeNull();
    expect(createCreditCheckProvider(loadEnv(validEnv({ CREDIT_PROVIDER: 'serasa', SERASA_CLIENT_ID: 'id', SERASA_CLIENT_SECRET: 'replace-with-serasa-client-secret' })))).toBeNull();
    expect(() => loadEnv(validEnv({ CREDIT_PROVIDER: 'serasa', SERASA_CLIENT_ID: 'id', SERASA_CLIENT_SECRET: 'segredo', SERASA_BASE_URL: 'http://api.serasaexperian.com.br' })))
      .toThrow('SERASA_BASE_URL_MUST_USE_HTTPS');
    const env = loadEnv(validEnv({ CREDIT_PROVIDER: 'serasa', SERASA_CLIENT_ID: 'id', SERASA_CLIENT_SECRET: 'segredo' }));
    expect(createCreditCheckProvider(env)?.id).toBe('serasa');
    expect(creditCheckIntegrationStatus(env)).toEqual({ id: 'consulta-credito', provider: 'serasa', mode: 'real' });
  });

  it('custo estimado: inteiro em centavos, opcional; texto vazio vale "não informado"', () => {
    expect(loadEnv(validEnv({ CREDIT_CHECK_COST_HINT_CENTS: '1290' })).CREDIT_CHECK_COST_HINT_CENTS).toBe(1290);
    expect(loadEnv(validEnv({ CREDIT_CHECK_COST_HINT_CENTS: '' })).CREDIT_CHECK_COST_HINT_CENTS).toBeUndefined();
    expect(() => loadEnv(validEnv({ CREDIT_CHECK_COST_HINT_CENTS: '12.90' }))).toThrow();
    expect(() => loadEnv(validEnv({ CREDIT_PROVIDER: 'equifax' }))).toThrow();
  });
});

/*
 * F2-FIX3 (achado 4 da revisão da onda 3): chave de envio reutilizada para OUTRA pessoa consultada é
 * recusada (409) ANTES de chamar o provedor pago — em série e em pedidos simultâneos. O contador de
 * chamadas do provedor prova que nada foi cobrado. (A correção entrou na F2-FIX1, acb5978d; este é o
 * teste de regressão no serviço, sem HTTP.)
 */
describe('F2-FIX3: chave reutilizada para outra pessoa não chama o provedor', () => {
  it('em série: 2ª pessoa com a mesma chave → 409 CREDIT_IDEMPOTENCY_KEY_REUSED e o provedor foi chamado 1 vez', async () => {
    const provider = fakeProvider();
    const { service, parties, party, store, context } = await setup({ provider });
    const other = await parties.repository.create(undefined, SCOPE, { kind: 'pj', roles: ['customer'], name: 'Outra Pessoa Ltda', document: { kind: 'cnpj', value: cnpjEndingWith(7) } }, 'dono-b5');
    await service.request(context(), party.id, { confirmCost: true, idempotencyKey: 'chave-fix3-0001' });
    expect(provider.calls).toBe(1);
    for (const force of [false, true]) {
      const error = await apiError(service.request(context(), other.id, { confirmCost: true, force, idempotencyKey: 'chave-fix3-0001' }));
      expect(error).toMatchObject({ statusCode: 409, code: 'CREDIT_IDEMPOTENCY_KEY_REUSED' });
    }
    expect(provider.calls).toBe(1);
    expect(store.checks().map((check) => check.partyId)).toEqual([party.id]);
  });

  it('simultâneos: mesma chave para 2 pessoas → uma consulta, um 409, uma cobrança só', async () => {
    const provider = fakeProvider(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return report();
    });
    const { service, parties, party, store, context } = await setup({ provider });
    const other = await parties.repository.create(undefined, SCOPE, { kind: 'pj', roles: ['customer'], name: 'Outra Pessoa Ltda', document: { kind: 'cnpj', value: cnpjEndingWith(8) } }, 'dono-b5');
    const command = { confirmCost: true, force: true, idempotencyKey: 'chave-fix3-0002' };
    const results = await Promise.allSettled([service.request(context(), party.id, command), service.request(context(), other.id, command)]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ statusCode: 409, code: 'CREDIT_IDEMPOTENCY_KEY_REUSED' });
    expect(provider.calls).toBe(1);
    expect(store.checks()).toHaveLength(1);
  });
});
