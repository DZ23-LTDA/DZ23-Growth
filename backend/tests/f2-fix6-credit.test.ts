import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadEnv } from '../api/src/config/env.js';
import {
  CreditCheckService,
  CreditProviderError,
  assessCredit,
  createCreditCheckProvider,
  creditCheckIntegrationStatus,
  inMemoryCreditChecksStore,
  isCreditReport,
} from '../api/src/credit/index.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cnpjEndingWith } from './helpers/credit-documents.js';
import { validEnv } from './helpers/env.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { CreditCheckProvider, CreditReport, CreditWriteContext } from '../api/src/credit/index.js';

/*
 * F2-FIX6 (auditoria DeepSeek da onda 3, consulta de crédito):
 *   1. (ALTO) ação judicial ou falência desconhecida (null) nunca vira "aprovar";
 *   3. (MÉDIO) CREDIT_PROVIDER=serasa sem credencial não derruba a subida: a consulta responde 503
 *      "pronta, aguardando credencial";
 *   4. (MÉDIO) relatório fora do formato não lança TypeError (vira 502 do provedor, não 500);
 *   BAIXO: a repetição da chave de uma consulta reaproveitada continua dizendo reused: true.
 */
const SCOPE = { tenantId: 'tenant_fix6', companyId: 'empresa-fix6' };
const ACTOR = 'financeiro-fix6';

function report(overrides: Partial<CreditReport> = {}): CreditReport {
  return {
    provider: 'simulador', protocol: 'protocolo-fix6', checkedAt: '2026-12-01T12:00:00.000Z', score: 820, riskBand: 'baixo',
    negativeRecords: { count: 0, totalCents: 0 }, protests: { count: 0, totalCents: 0 }, lawsuits: { count: 0 }, bankruptcy: false,
    recommendation: 'aprovar', ...overrides,
  };
}

describe('F2-FIX6 item 1: dado judicial ou de falência desconhecido não aprova', () => {
  const clean = { score: 820, negativeCount: 0, protestCount: 0 };

  it('ações judiciais desconhecidas (null) → analisar, nunca aprovar', () => {
    expect(assessCredit({ ...clean, lawsuitCount: null, bankruptcy: false }).recommendation).toBe('analisar');
  });

  it('falência desconhecida (null) → analisar, nunca aprovar', () => {
    expect(assessCredit({ ...clean, lawsuitCount: 0, bankruptcy: null }).recommendation).toBe('analisar');
  });

  it('as duas desconhecidas → analisar; com os dois blocos zerados e score bom → aprovar', () => {
    expect(assessCredit({ ...clean, lawsuitCount: null, bankruptcy: null })).toEqual({ riskBand: 'medio', recommendation: 'analisar' });
    expect(assessCredit({ ...clean, lawsuitCount: 0, bankruptcy: false })).toEqual({ riskBand: 'baixo', recommendation: 'aprovar' });
  });

  it('falência registrada continua recusando mesmo com ações desconhecidas', () => {
    expect(assessCredit({ ...clean, lawsuitCount: null, bankruptcy: true }).recommendation).toBe('recusar');
  });
});

describe('F2-FIX6 item 4: relatório estranho não lança TypeError', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['texto', 'relatorio'],
    ['objeto vazio', {}],
    ['sem negativeRecords', { ...report(), negativeRecords: undefined }],
    ['protests nulo', { ...report(), protests: null }],
    ['lawsuits texto', { ...report(), lawsuits: 'nenhuma' }],
  ])('%s → false, sem lançar', (_label, value) => {
    expect(() => isCreditReport(value)).not.toThrow();
    expect(isCreditReport(value)).toBe(false);
  });

  it('relatório bom continua aceito', () => {
    expect(isCreditReport(report())).toBe(true);
  });

  it('o serviço transforma o relatório estranho em 502 CREDIT_PROVIDER_INVALID_RESPONSE e nada grava', async () => {
    const parties = inMemoryPartiesStore();
    const party = await parties.repository.create(undefined, SCOPE, { kind: 'pj', roles: ['customer'], name: 'Cliente FIX6 Ltda', document: { kind: 'cnpj', value: cnpjEndingWith(6) } }, 'dono-fix6');
    const store = inMemoryCreditChecksStore(parties);
    const provider = { id: 'simulador' as const, check: async () => ({ provider: 'simulador' }) as unknown as CreditReport };
    const service = new CreditCheckService({ store, provider, costHintCents: null });
    const context: CreditWriteContext = { scope: SCOPE, actorId: ACTOR, audit: async () => undefined, authorize: () => undefined };
    const error = await service.request(context, party.id, { confirmCost: true, idempotencyKey: 'chave-fix6-estranho' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CreditProviderError);
    expect(error).toMatchObject({ code: 'CREDIT_PROVIDER_INVALID_RESPONSE', statusCode: 502 });
    expect(await service.history(SCOPE, party.id)).toHaveLength(0);
  });
});

describe('F2-FIX6 item 3: serasa sem credencial sobe e responde 503', () => {
  it('o ambiente aceita serasa sem credencial (ou com placeholder) e o provedor fica desligado', () => {
    const env = loadEnv(validEnv({ CREDIT_PROVIDER: 'serasa' }));
    expect(() => createCreditCheckProvider(env)).not.toThrow();
    expect(createCreditCheckProvider(env)).toBeNull();
    expect(creditCheckIntegrationStatus(env)).toEqual({ id: 'consulta-credito', provider: 'serasa', mode: 'sem_credencial' });
    const placeholder = loadEnv(validEnv({ CREDIT_PROVIDER: 'serasa', SERASA_CLIENT_ID: 'id', SERASA_CLIENT_SECRET: 'replace-with-serasa-client-secret' }));
    expect(createCreditCheckProvider(placeholder)).toBeNull();
    expect(creditCheckIntegrationStatus(placeholder).mode).toBe('sem_credencial');
  });

  it('https continua obrigatório para a Serasa', () => {
    expect(() => loadEnv(validEnv({ CREDIT_PROVIDER: 'serasa', SERASA_BASE_URL: 'http://api.serasaexperian.com.br' }))).toThrow('SERASA_BASE_URL_MUST_USE_HTTPS');
  });

  const contexts: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (contexts.length) await contexts.pop()!.close();
  });

  it('a API sobe com CREDIT_PROVIDER=serasa sem credencial e a consulta responde 503 CREDIT_PROVIDER_NOT_CONFIGURED', async () => {
    const partiesStore = inMemoryPartiesStore();
    const store = inMemoryCreditChecksStore(partiesStore);
    // Sem `provider`: o plugin usa o do ambiente (CREDIT_PROVIDER=serasa, sem credencial).
    const context = await buildTestApp({ CREDIT_PROVIDER: 'serasa' }, { ...accessTestMemberData(), parties: { store: partiesStore }, creditChecks: { store, costHintCents: null } });
    contexts.push(context);
    await context.app.ready();
    const owner: EffectiveAccess = {
      profileId: 'custom', profileName: 'Financeiro', isOwner: false,
      grants: [{ resource: 'credit_checks', actions: ['view', 'create'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: false }],
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    };
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => owner);
    const customer = await partiesStore.repository.create(undefined, { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }, {
      kind: 'pj', roles: ['customer'], name: 'Cliente Sem Credencial Ltda', document: { kind: 'cnpj', value: cnpjEndingWith(7) },
    }, 'dono-1');
    const response = await sendAs(context.app, 'financeiro-1', { method: 'POST', url: `/api/parties/${customer.id}/credit-checks`, payload: { confirmCost: true, idempotencyKey: 'chave-fix6-sem-credencial' } });
    expect(response.statusCode).toBe(503);
    expect(JSON.parse(response.body).error.code).toBe('CREDIT_PROVIDER_NOT_CONFIGURED');
  });
});

describe('F2-FIX6 BAIXO: repetir a chave de uma consulta reaproveitada continua reused: true', () => {
  it('nova consulta (reused false) e, em seguida, chave nova reaproveitada (reused true); repetir cada chave mantém o mesmo reused', async () => {
    const parties = inMemoryPartiesStore();
    const party = await parties.repository.create(undefined, SCOPE, { kind: 'pj', roles: ['customer'], name: 'Cliente Replay Ltda', document: { kind: 'cnpj', value: cnpjEndingWith(8) } }, 'dono-fix6');
    const store = inMemoryCreditChecksStore(parties);
    let calls = 0;
    const provider: CreditCheckProvider = { id: 'simulador', check: async () => { calls += 1; return report(); } };
    const service = new CreditCheckService({ store, provider, costHintCents: null });
    const context: CreditWriteContext = { scope: SCOPE, actorId: ACTOR, audit: async () => undefined, authorize: () => undefined };
    const first = await service.request(context, party.id, { confirmCost: true, idempotencyKey: 'chave-fix6-nova' });
    const reused = await service.request(context, party.id, { confirmCost: true, idempotencyKey: 'chave-fix6-reaproveitada' });
    expect(first.reused).toBe(false);
    expect(reused).toMatchObject({ reused: true, check: { id: first.check.id } });
    expect(await service.request(context, party.id, { confirmCost: true, idempotencyKey: 'chave-fix6-reaproveitada' })).toMatchObject({ reused: true, check: { id: first.check.id } });
    expect(await service.request(context, party.id, { confirmCost: true, idempotencyKey: 'chave-fix6-nova' })).toMatchObject({ reused: false, check: { id: first.check.id } });
    expect(calls).toBe(1);
  });
});
