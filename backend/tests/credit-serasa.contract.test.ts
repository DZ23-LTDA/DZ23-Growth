import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CreditProviderError,
  SERASA_DEFAULT_BASE_URL,
  SERASA_TIMEOUT_MS,
  SerasaAdapter,
} from '../api/src/credit/index.js';
import { startSerasaSimulator, type SerasaSimulator } from '../scripts/simuladores/serasa-simulador.js';
import { cnpjEndingWith, cpfEndingWith } from './helpers/credit-documents.js';

/*
 * F2-B5: teste de CONTRATO da consulta de crédito. O adaptador REAL (serasa.adapter.ts) roda contra o
 * simulador local, que responde nos mesmos caminhos e formato da API REST da Serasa Experian
 * (documentação pública "Relatório Avançado PF/PJ", conferida em 2026-12-01 —
 * evidencias/F02/B5/00-contrato-serasa-publico.txt). Fixtures sintéticas pelo FINAL do documento:
 *   0 sem restrição · 1 com restrição e protesto · 2 → 401 · 3 → atraso > prazo · 4 → 503
 *   5 → 404 (documento não encontrado) · 6 → falência
 * O mesmo contrato roda contra o sandbox real só quando SERASA_SANDBOX_URL existe (nunca no CI).
 * Nenhum teste chama a rede real.
 */
const CLIENT_ID = 'cliente-teste-b5';
const CLIENT_SECRET = 'segredo-teste-b5';

async function errorOf(promise: Promise<unknown>): Promise<CreditProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CreditProviderError);
    return error as CreditProviderError;
  }
  throw new Error('esperava erro do provedor');
}

const cnpj = (last: number) => ({ kind: 'cnpj' as const, value: cnpjEndingWith(last) });
const cpf = (last: number) => ({ kind: 'cpf' as const, value: cpfEndingWith(last) });
const ask = (document: { kind: 'cpf' | 'cnpj'; value: string }) => ({ document, purpose: 'concessao_credito' as const });

describe('contrato Serasa contra o simulador local', () => {
  let simulator: SerasaSimulator;

  beforeAll(async () => {
    simulator = await startSerasaSimulator({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, slowDelayMs: 1_000 });
  });

  afterAll(async () => {
    await simulator.close();
  });

  const adapter = (options: { timeoutMs?: number; clientSecret?: string } = {}) => new SerasaAdapter({
    baseUrl: simulator.url,
    network: 'loopback',
    clientId: CLIENT_ID,
    clientSecret: options.clientSecret ?? CLIENT_SECRET,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  it('final 0 (CNPJ) → sem restrição → aprovar; token pelo login com Basic e relatório PJ com Bearer e X-Document-Id', async () => {
    const before = simulator.requests.length;
    const document = cnpj(0);
    const report = await adapter().check(ask(document));
    expect(report).toMatchObject({
      provider: 'simulador',
      score: 850,
      riskBand: 'baixo',
      recommendation: 'aprovar',
      negativeRecords: { count: 0, totalCents: 0 },
      protests: { count: 0, totalCents: 0 },
      lawsuits: { count: 0 },
      bankruptcy: false,
    });
    expect(report.protocol).toMatch(/^.{1,200}$/u);
    expect(Number.isNaN(Date.parse(report.checkedAt))).toBe(false);

    const [login, query] = simulator.requests.slice(before);
    expect(login).toMatchObject({ method: 'POST', path: '/security/iam/v1/client-identities/login' });
    expect(login!.headers.authorization).toBe(`Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`);
    expect(login!.headers['content-type']).toBe('application/json');
    expect(query).toMatchObject({ method: 'GET', path: '/credit-services/business-information-report/v1/reports' });
    expect(query!.query.reportName).toBe('RELATORIO_AVANCADO_TOP_SCORE_PJ');
    expect(query!.headers.authorization).toMatch(/^Bearer \S+$/u);
    expect(query!.headers['x-document-id']).toBe(document.value);
  });

  it('final 0 (CPF) → relatório PF no caminho do contrato (person-information-report/v1/creditreport)', async () => {
    const before = simulator.requests.length;
    const document = cpf(0);
    const report = await adapter().check(ask(document));
    expect(report.recommendation).toBe('aprovar');
    const query = simulator.requests.slice(before).find((request) => request.method === 'GET')!;
    expect(query.path).toBe('/credit-services/person-information-report/v1/creditreport');
    expect(query.query.reportName).toBe('RELATORIO_AVANCADO_TOP_SCORE_PF');
    expect(query.headers['x-document-id']).toBe(document.value);
  });

  it('final 1 → com restrição e protesto → analisar, com as contagens e os totais em centavos', async () => {
    const report = await adapter().check(ask(cnpj(1)));
    expect(report).toMatchObject({
      score: 420,
      riskBand: 'alto',
      recommendation: 'analisar',
      // PEFIN 2 (1.500,50) + REFIN 1 (300,00) + dívida vencida 0 + cheque sem fundo 0
      negativeRecords: { count: 3, totalCents: 180_050 },
      protests: { count: 1, totalCents: 82_000 },
      lawsuits: { count: 1 },
      bankruptcy: false,
    });
  });

  it('final 6 → falência registrada → recusar', async () => {
    const report = await adapter().check(ask(cpf(6)));
    expect(report).toMatchObject({ recommendation: 'recusar', riskBand: 'alto', bankruptcy: true });
  });

  it('final 2 → 401 do provedor → CREDIT_PROVIDER_AUTH', async () => {
    const error = await errorOf(adapter().check(ask(cnpj(2))));
    expect(error.code).toBe('CREDIT_PROVIDER_AUTH');
    expect(error.statusCode).toBe(502);
  });

  it('credencial errada no login → CREDIT_PROVIDER_AUTH, sem chegar ao relatório', async () => {
    const before = simulator.requests.length;
    const error = await errorOf(adapter({ clientSecret: 'outro-segredo' }).check(ask(cnpj(0))));
    expect(error.code).toBe('CREDIT_PROVIDER_AUTH');
    expect(simulator.requests.slice(before).map((request) => request.method)).toEqual(['POST']);
  });

  it('final 3 → atraso maior que o prazo → CREDIT_PROVIDER_TIMEOUT (504)', async () => {
    const error = await errorOf(adapter({ timeoutMs: 300 }).check(ask(cnpj(3))));
    expect(error.code).toBe('CREDIT_PROVIDER_TIMEOUT');
    expect(error.statusCode).toBe(504);
  });

  it('prazo padrão do adaptador é 10 s', () => {
    expect(SERASA_TIMEOUT_MS).toBe(10_000);
  });

  it('final 4 → 503 do provedor → CREDIT_PROVIDER_UNAVAILABLE', async () => {
    const error = await errorOf(adapter().check(ask(cnpj(4))));
    expect(error.code).toBe('CREDIT_PROVIDER_UNAVAILABLE');
    expect(error.statusCode).toBe(503);
  });

  it('final 5 → 404 DOCUMENT_NOT_FOUND → CREDIT_DOCUMENT_NOT_FOUND (422)', async () => {
    const error = await errorOf(adapter().check(ask(cpf(5))));
    expect(error.code).toBe('CREDIT_DOCUMENT_NOT_FOUND');
    expect(error.statusCode).toBe(422);
  });

  it('o token vale por uma hora: duas consultas, um login só', async () => {
    const shared = adapter();
    const before = simulator.requests.length;
    await shared.check(ask(cnpj(0)));
    await shared.check(ask(cpf(0)));
    expect(simulator.requests.slice(before).filter((request) => request.method === 'POST')).toHaveLength(1);
  });

  it('resposta sem os blocos do relatório → CREDIT_PROVIDER_INVALID_RESPONSE (nada vira "aprovar")', async () => {
    simulator.respondNextReport(200, { reports: [{ reportName: 'RELATORIO_AVANCADO_TOP_SCORE_PJ' }] });
    const error = await errorOf(adapter().check(ask(cnpj(0))));
    expect(error.code).toBe('CREDIT_PROVIDER_INVALID_RESPONSE');
    expect(error.statusCode).toBe(502);
  });

  it('o simulador recusa documento fora do formato com o 412 do contrato', async () => {
    const login = await fetch(`${simulator.url}/security/iam/v1/client-identities/login`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`, 'content-type': 'application/json' },
    });
    const token = (await login.json() as { accessToken: string }).accessToken;
    const response = await fetch(`${simulator.url}/credit-services/business-information-report/v1/reports?reportName=RELATORIO_AVANCADO_TOP_SCORE_PJ`, {
      headers: { authorization: `Bearer ${token}`, 'x-document-id': '123' },
    });
    expect(response.status).toBe(412);
    expect(await response.json()).toEqual([{ code: '412', message: '[ERROR][INVALID-REQUEST] Erro encontrado com a requisição, informe o documento a ser consultado válido em: [X-Document-Id].' }]);
  });

  it('o simulador exige o Bearer do login no relatório', async () => {
    const response = await fetch(`${simulator.url}/credit-services/business-information-report/v1/reports?reportName=RELATORIO_AVANCADO_TOP_SCORE_PJ`, {
      headers: { 'x-document-id': cnpjEndingWith(0) },
    });
    expect(response.status).toBe(401);
  });
});

describe('adaptador na rede pública (sem tocar a rede real)', () => {
  const base = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };

  it('modo público exige https e usa por padrão a base de produção do contrato', () => {
    expect(SERASA_DEFAULT_BASE_URL).toBe('https://api.serasaexperian.com.br');
    expect(() => new SerasaAdapter({ ...base, baseUrl: 'http://api.serasaexperian.com.br', network: 'public' })).toThrow('SERASA_BASE_URL_MUST_USE_HTTPS');
    expect(new SerasaAdapter({ ...base, network: 'public' }).id).toBe('serasa');
  });

  it('modo loopback (simulador) só aceita 127.0.0.1, localhost ou ::1', () => {
    expect(() => new SerasaAdapter({ ...base, baseUrl: 'http://10.0.0.5:4610', network: 'loopback' })).toThrow('SERASA_SIMULATOR_REQUIRES_LOOPBACK');
  });

  it('sem credencial o adaptador nem nasce', () => {
    expect(() => new SerasaAdapter({ clientId: '', clientSecret: CLIENT_SECRET, network: 'public' })).toThrow('SERASA_CREDENTIALS_REQUIRED');
  });

  it('modo público recusa endereço que não é público (antes de abrir conexão)', async () => {
    const error = await errorOf(new SerasaAdapter({ ...base, baseUrl: 'https://127.0.0.1:9', network: 'public' }).check(ask(cnpj(0))));
    expect(error.code).toBe('CREDIT_PROVIDER_UNAVAILABLE');
  });
});

const sandboxUrl = process.env.SERASA_SANDBOX_URL;

describe.skipIf(!sandboxUrl)('contrato contra o sandbox real da Serasa (aguardando credencial: só roda com SERASA_SANDBOX_URL)', () => {
  const real = () => new SerasaAdapter({
    baseUrl: sandboxUrl!,
    network: 'public',
    clientId: process.env.SERASA_SANDBOX_CLIENT_ID ?? '',
    clientSecret: process.env.SERASA_SANDBOX_CLIENT_SECRET ?? '',
  });

  it('documento de homologação devolve relatório no formato da porta', async () => {
    const value = process.env.SERASA_SANDBOX_DOCUMENT ?? '';
    const kind = value.replace(/\D/gu, '').length === 11 ? 'cpf' : 'cnpj';
    const report = await real().check(ask({ kind, value }));
    expect(report.provider).toBe('serasa');
    expect(['aprovar', 'analisar', 'recusar']).toContain(report.recommendation);
  });
});
