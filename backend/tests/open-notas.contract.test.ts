import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  FISCAL_PROVIDER_ERROR_CODES,
  ProviderError,
  isLegallyValid,
  type ProviderContext,
} from '../api/src/fiscal/providers/index.js';
import {
  OPEN_NOTAS_TIMEOUT_MS,
  OpenNotasAdapter,
  createOpenNotasProvider,
  openNotasConfigIssues,
  validateOpenNotasCredential,
} from '../api/src/fiscal/providers/open-notas/index.js';
import {
  NFSE_SIM_MUNICIPIO_ADERENTE,
  NFSE_SIM_MUNICIPIO_NAO_ADERENTE,
  startNfseNacionalSimulator,
  type NfseNacionalSimulator,
} from '../scripts/simuladores/nfse-nacional-simulador.js';
import { simulatorSecretFingerprint } from '../scripts/simuladores/redigir-cabecalhos.js';

/*
 * F4-D3: teste de CONTRATO do piloto `open_notas_br` (NFS-e Nacional, DEC-56). O adaptador REAL
 * (open-notas.adapter.ts) roda contra o simulador local (scripts/simuladores/nfse-nacional-simulador.ts),
 * que responde nos mesmos caminhos e formatos do `openapi.json` do open_notas_br 0.7.0 (commit a8d5f96e,
 * lido pelo GitHub em 10/12/2026; o clone local f501310 está atrasado — PEND-43).
 * Regras por final da referência: ...AMBIGUO (502 "pode ter sido processada"), ...REJ (recusa da SEFIN),
 * ...INDISP (SEFIN fora), ...QUEDA (conexão cai depois de receber; a nota existe), ...LENTO (atraso).
 * Dados SINTÉTICOS. Nenhum teste chama a rede real; o serviço real só com OPEN_NOTAS_BR_SANDBOX_URL.
 */
const API_KEY = 'onb-SINTETICO-chave-empresa-a-0001';
const API_KEY_B = 'onb-SINTETICO-chave-empresa-b-0002';
const CNPJ_A = '11222333000181';
const CNPJ_B = '12ABC34501DE35';

let seq = 0;
/** Referência no formato do DZ23 (32 posições [A-Za-z0-9]), com o sufixo do cenário. */
function ref(suffix = ''): string {
  seq += 1;
  const base = `D3SINTETICO${String(seq).padStart(6, '0')}`;
  return `${base}${'X'.repeat(32 - base.length - suffix.length)}${suffix}`;
}

function documentFor(overrides: Record<string, unknown> = {}) {
  return {
    serviceAmountCents: 150_075,
    description: 'Consultoria SINTETICO para teste de contrato',
    competence: '2026-12',
    municipalityIbge: NFSE_SIM_MUNICIPIO_ADERENTE,
    taker: { document: '11.222.333/0001-81', name: 'Cliente SINTETICO', email: 'cliente@exemplo.test' },
    externalReference: 'venda-sintetica-1',
    ...overrides,
  };
}

/** URL de loopback numa porta livre e FECHADA (ninguém escuta): conexão recusada, o pedido não sai. */
async function closedLoopbackUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

async function providerErrorOf(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error('esperava ProviderError');
}

describe('contrato open_notas_br (NFS-e Nacional) contra o simulador local', () => {
  let simulator: NfseNacionalSimulator;

  beforeAll(async () => {
    simulator = await startNfseNacionalSimulator({
      tenants: [{ apiKey: API_KEY, cnpj: CNPJ_A }, { apiKey: API_KEY_B, cnpj: CNPJ_B }],
      slowDelayMs: 1_500,
    });
  });

  afterAll(async () => {
    await simulator.close();
  });

  const adapter = (options: { timeoutMs?: number } = {}) => new OpenNotasAdapter({ mode: 'simulador', baseUrl: simulator.url, ...options });
  const ctx = (overrides: Partial<ProviderContext> = {}): ProviderContext => ({
    tenantId: 'tenant-sintetico',
    companyId: 'empresa-a-sintetica',
    establishmentId: 'estab-a-sintetico',
    emitterCnpj: CNPJ_A,
    environment: 'simulacao',
    credential: { apiKey: API_KEY },
    ...overrides,
  });

  it('capacidades: só NFS-e Nacional; emitir, consultar, cancelar e DANFSe; sem CC-e, inutilização, manifestação nem recebidas', () => {
    expect(adapter().id).toBe('open_notas_br');
    expect(adapter().capabilities()).toEqual({
      documentTypes: ['nfse_nacional'],
      cancel: true,
      correctionLetter: false,
      voidNumbers: false,
      manifest: false,
      receivedDistribution: false,
      contingency: 'nenhuma',
      webhook: false,
      // F4-D1b: capacidade por modelo (mesmo conteúdo, por modelo).
      byModel: {
        nfse_nacional: { events: ['cancelamento'], voidNumbers: { available: false, until: null }, received: false, contingency: [], pdf: true },
      },
    });
  });

  it('emitir NFS-e Nacional → autorizada com número e chave de 50 posições (a verificação da NFS-e Nacional); X-API-Key e Idempotency-Key = referência; valor em texto decimal', async () => {
    const reference = ref();
    const before = simulator.requests.length;
    const outcome = await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() });

    expect(outcome).toMatchObject({ status: 'autorizada', httpStatus: 201, authority: 'simulador', environment: 'simulacao', providerStatus: 'authorized' });
    expect(outcome.accessKey).toMatch(/^[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]$/u);
    expect(outcome.accessKey!.slice(9, 23)).toBe(CNPJ_A);
    expect(outcome.number).toMatch(/^[1-9]\d*$/u);
    expect(outcome.verificationCode).toBe(outcome.accessKey);
    expect(isLegallyValid(outcome)).toBe(false);

    // FIX-O2: a conferência do certificado (chave × CNPJ) vem antes da emissão.
    const [certificates, post] = simulator.requests.slice(before);
    expect(certificates).toMatchObject({ method: 'GET', path: '/v1/me/certificados' });
    expect(post).toMatchObject({ method: 'POST', path: '/v1/emissoes' });
    // FIX-O2: o simulador confere a chave, mas guarda só a impressão digital (nunca o segredo em `requests`).
    expect(post!.headers['x-api-key']).toBe(simulatorSecretFingerprint(API_KEY));
    expect(JSON.stringify(simulator.requests)).not.toContain(API_KEY);
    expect(post!.headers['idempotency-key']).toBe(reference);
    expect(post!.body).toMatchObject({ valor: '1500.75', competencia: '2026-12', municipio_ibge: NFSE_SIM_MUNICIPIO_ADERENTE, origem: 'dz23', ambiente: 'homologacao' });
    expect(post!.body).not.toHaveProperty('idempotency_key');
    expect(JSON.stringify(outcome.raw)).not.toContain(API_KEY);
  });

  it('reenvio com a mesma referência e o mesmo corpo → a mesma nota (200, não 201), sem nova transmissão à SEFIN', async () => {
    const reference = ref();
    const first = await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() });
    const transmissions = simulator.transmissions;
    const again = await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() });
    expect(first.httpStatus).toBe(201);
    expect(again).toMatchObject({ status: 'autorizada', httpStatus: 200, accessKey: first.accessKey, number: first.number });
    expect(simulator.transmissions).toBe(transmissions);
  });

  it('mesma referência com outro corpo → situação incerta (409 do provedor: já existe nota com essa referência), nunca nota nova', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() });
    const transmissions = simulator.transmissions;
    const conflict = await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor({ serviceAmountCents: 99_900 }) });
    expect(conflict).toMatchObject({ status: 'situacao_incerta', httpStatus: 409, providerStatus: 'idempotency_conflict' });
    expect(simulator.transmissions).toBe(transmissions);
  });

  it('"pode ter sido processada" (502 ambíguo) → situacao_incerta; a consulta reconcilia pela DPS e acha a nota, sem reenviar', async () => {
    const reference = ref('AMBIGUO');
    const outcome = await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() });
    expect(outcome).toMatchObject({ status: 'situacao_incerta', httpStatus: 502 });
    const transmissions = simulator.transmissions;

    const before = simulator.requests.length;
    const consulted = await adapter().consult(ctx(), { type: 'nfse_nacional', reference });
    expect(consulted).toMatchObject({ status: 'autorizada', authority: 'simulador' });
    expect(consulted.accessKey!.slice(9, 23)).toBe(CNPJ_A);
    const calls = simulator.requests.slice(before);
    expect(calls.some((call) => call.method === 'POST' && call.path === '/v1/emissoes')).toBe(false);
    expect(calls.some((call) => call.method === 'POST' && /\/reconciliar$/u.test(call.path))).toBe(true);
    expect(simulator.transmissions).toBe(transmissions);
  });

  it('conexão cai depois de enviar → FISCAL_PROVIDER_CONNECTION_LOST (pode ter chegado); a consulta acha a nota autorizada', async () => {
    const reference = ref('QUEDA');
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() }));
    expect(error.code).toBe('FISCAL_PROVIDER_CONNECTION_LOST');
    expect(error.mayHaveReachedProvider).toBe(true);
    const consulted = await adapter().consult(ctx(), { type: 'nfse_nacional', reference });
    expect(consulted.status).toBe('autorizada');
  });

  it('atraso maior que o prazo → FISCAL_PROVIDER_TIMEOUT com mayHaveReachedProvider = true; prazo padrão de 15 s', async () => {
    expect(OPEN_NOTAS_TIMEOUT_MS).toBe(15_000);
    const error = await providerErrorOf(adapter({ timeoutMs: 300 }).issue(ctx(), { type: 'nfse_nacional', reference: ref('LENTO'), document: documentFor() }));
    expect(error.code).toBe('FISCAL_PROVIDER_TIMEOUT');
    expect(error.mayHaveReachedProvider).toBe(true);
  });

  it('recusa da SEFIN (502 rejeicao) → rejeitada com o código e o motivo', async () => {
    const outcome = await adapter().issue(ctx(), { type: 'nfse_nacional', reference: ref('REJ'), document: documentFor() });
    expect(outcome.status).toBe('rejeitada');
    expect(outcome.rejection).toMatchObject({ code: 'E0312' });
    expect(outcome.rejection!.message).toMatch(/SINTETICO/u);
  });

  it('SEFIN indisponível (502 indisponivel) → erro_envio (não processada)', async () => {
    const outcome = await adapter().issue(ctx(), { type: 'nfse_nacional', reference: ref('INDISP'), document: documentFor() });
    expect(outcome.status).toBe('erro_envio');
  });

  it('município não aderente ao Emissor Nacional → FISCAL_PROVIDER_REJECTED com motivo claro, ANTES de transmitir à SEFIN', async () => {
    const transmissions = simulator.transmissions;
    const error = await providerErrorOf(adapter().issue(ctx(), {
      type: 'nfse_nacional',
      reference: ref(),
      document: documentFor({ municipalityIbge: NFSE_SIM_MUNICIPIO_NAO_ADERENTE }),
    }));
    expect(error.code).toBe('FISCAL_PROVIDER_REJECTED');
    expect(error.mayHaveReachedProvider).toBe(false);
    expect(error.message).toMatch(/não aderente ao Emissor Nacional/u);
    expect(simulator.transmissions).toBe(transmissions);
  });

  it('documento inválido (sem competência, valor fracionado) → FISCAL_PROVIDER_REJECTED sem chamar o provedor', async () => {
    const before = simulator.requests.length;
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfse_nacional', reference: ref(), document: documentFor({ competence: undefined, serviceAmountCents: 10.5 }) }));
    expect(error.code).toBe('FISCAL_PROVIDER_REJECTED');
    expect(simulator.requests.length).toBe(before);
  });

  it('cancelar → evento registrado com a data de processamento da SEFIN e a nota cancelada; consultar depois → cancelada', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() });
    const cancelled = await adapter().cancel(ctx(), { type: 'nfse_nacional', reference, justification: 'Serviço SINTETICO lançado em duplicidade pelo teste' });
    expect(cancelled).toMatchObject({ status: 'registrado', documentStatus: 'cancelada', sequence: 1 });
    expect(Number.isNaN(Date.parse(cancelled.registeredAt!))).toBe(false);
    expect(cancelled.protocol).toBeUndefined();
    const call = simulator.requests.filter((item) => /\/cancelamento$/u.test(item.path)).at(-1)!;
    expect(call.body).toEqual({ c_motivo: '9', x_motivo: 'Serviço SINTETICO lançado em duplicidade pelo teste' });

    expect((await adapter().consult(ctx(), { type: 'nfse_nacional', reference })).status).toBe('cancelada');

    const twice = await adapter().cancel(ctx(), { type: 'nfse_nacional', reference, justification: 'Serviço SINTETICO lançado em duplicidade pelo teste' });
    expect(twice).toMatchObject({ status: 'rejeitado', documentStatus: 'cancelada' });
  });

  it('cancelar com justificativa curta → FISCAL_PROVIDER_REJECTED sem chamar o provedor (leiaute: 15 a 255)', async () => {
    const before = simulator.requests.length;
    const error = await providerErrorOf(adapter().cancel(ctx(), { type: 'nfse_nacional', reference: ref(), justification: 'curta' }));
    expect(error.code).toBe('FISCAL_PROVIDER_REJECTED');
    expect(simulator.requests.length).toBe(before);
  });

  it('baixar XML autorizado (marca SIMULADOR-DZ23, tpAmb 2) e DANFSe em PDF com a faixa de simulação', async () => {
    const reference = ref();
    const outcome = await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() });
    const xml = Buffer.from(await adapter().downloadXml(ctx(), { type: 'nfse_nacional', reference })).toString('utf8');
    expect(xml).toContain(`NFS${outcome.accessKey}`);
    expect(xml).toContain('SIMULADOR-DZ23');
    expect(xml).toContain('<tpAmb>2</tpAmb>');
    const pdf = Buffer.from(await adapter().downloadPdf(ctx(), { type: 'nfse_nacional', reference }));
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.toString('latin1')).toContain('SEM VALOR FISCAL');
  });

  it('XML de evento não é exposto pelo open_notas_br 0.7.0 → FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', async () => {
    const error = await providerErrorOf(adapter().downloadXml(ctx(), { type: 'nfse_nacional', reference: ref(), event: { kind: 'cancelamento', sequence: 1 } }));
    expect(error.code).toBe('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
  });

  it('sem CC-e, inutilização, manifestação, recebidas nem aviso: FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE, nada enviado', async () => {
    const before = simulator.requests.length;
    const codes = await Promise.all([
      providerErrorOf(adapter().correctionLetter(ctx(), { reference: ref(), text: 'Correção SINTETICO de teste' })),
      providerErrorOf(adapter().voidNumbers(ctx(), { model: '55', series: '1', from: 1, to: 2, justification: 'Inutilização SINTETICO de teste' })),
      providerErrorOf(adapter().manifest(ctx(), { accessKey: '0'.repeat(44), kind: 'ciencia' })),
      providerErrorOf(adapter().listReceived(ctx(), { cnpj: CNPJ_A, cursor: null })),
    ]).then((errors) => errors.map((error) => error.code));
    expect(codes).toEqual(Array(4).fill('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE'));
    expect(() => adapter().verifyWebhook(Buffer.from('{}'), {})).toThrow(ProviderError);
    expect(simulator.requests.length).toBe(before);
  });

  it('outro modelo (NF-e, NFC-e, NFS-e municipal) → FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE: o piloto é só NFS-e Nacional', async () => {
    for (const type of ['nfe', 'nfce', 'nfse'] as const) {
      const error = await providerErrorOf(adapter().issue(ctx(), { type, reference: ref(), document: documentFor() }));
      expect(error.code).toBe('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
    }
  });

  it('chave de API errada → FISCAL_PROVIDER_CREDENTIAL_REJECTED; sem chave → FISCAL_PROVIDER_NOT_CONNECTED', async () => {
    const rejected = await providerErrorOf(adapter().issue(ctx({ credential: { apiKey: 'onb-SINTETICO-chave-errada-9999' } }), { type: 'nfse_nacional', reference: ref(), document: documentFor() }));
    expect(rejected.code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    const missing = await providerErrorOf(adapter().issue(ctx({ credential: { apiKey: '' } }), { type: 'nfse_nacional', reference: ref(), document: documentFor() }));
    expect(missing.code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
  });

  it('isolamento: a chave da empresa B não acha a nota da empresa A (consulta → situação incerta "não localizada")', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() });
    const fromB = await adapter().consult(ctx({ companyId: 'empresa-b-sintetica', emitterCnpj: CNPJ_B, credential: { apiKey: API_KEY_B } }), { type: 'nfse_nacional', reference });
    expect(fromB).toMatchObject({ status: 'situacao_incerta', providerStatus: 'nao_localizada' });
  });

  it('nota autorizada com a chave de OUTRO CNPJ nunca vira autorizada (situacao_incerta)', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentFor() });
    const wrongEmitter = await adapter().consult(ctx({ emitterCnpj: CNPJ_B }), { type: 'nfse_nacional', reference });
    expect(wrongEmitter.status).toBe('situacao_incerta');
  });

  it('FIX-O2: o simulador recusa pedido direto com ambiente=producao (o XML dele é sempre tpAmb 2; nunca "produção" simulada)', async () => {
    const before = simulator.transmissions;
    const response = await fetch(`${simulator.url}/v1/emissoes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'idempotency-key': ref() },
      body: JSON.stringify({ valor: '10.00', descricao: 'Serviço SINTETICO', competencia: '2026-12', municipio_ibge: NFSE_SIM_MUNICIPIO_ADERENTE, origem: 'dz23', ambiente: 'producao' }),
    });
    expect(response.status).toBe(422);
    expect(simulator.transmissions).toBe(before);
  });

  it('o simulador nunca responde por homologação ou produção: adaptador em modo simulador com ambiente de produção falha antes de chamar', async () => {
    const before = simulator.requests.length;
    await expect(adapter().issue(ctx({ environment: 'producao' }), { type: 'nfse_nacional', reference: ref(), document: documentFor() }))
      .rejects.toThrow(/FISCAL_ENVIRONMENT_AUTHORITY_MISMATCH/u);
    expect(simulator.requests.length).toBe(before);
  });

  it('healthCheck: ok sem emitir nem consultar nota; sem chave → nao_configurado; chave errada → falha; serviço fora → falha (nunca lança)', async () => {
    const before = simulator.transmissions;
    const health = await adapter().healthCheck(ctx());
    expect(health.status).toBe('ok');
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);
    expect(simulator.transmissions).toBe(before);
    expect(simulator.requests.slice(-2).map((item) => item.path)).toEqual(['/v1/health', '/v1/me']);
    expect((await adapter().healthCheck(ctx({ credential: { apiKey: '' } }))).status).toBe('nao_configurado');
    expect((await adapter().healthCheck(ctx({ credential: { apiKey: 'onb-SINTETICO-chave-errada-9999' } }))).status).toBe('falha');
    const offline = new OpenNotasAdapter({ mode: 'simulador', baseUrl: await closedLoopbackUrl() });
    expect((await offline.healthCheck(ctx())).status).toBe('falha');
  });

  it('serviço fora do ar antes de conectar → FISCAL_PROVIDER_UNREACHABLE (não saiu do DZ23)', async () => {
    const offline = new OpenNotasAdapter({ mode: 'simulador', baseUrl: await closedLoopbackUrl() });
    const error = await providerErrorOf(offline.issue(ctx(), { type: 'nfse_nacional', reference: ref(), document: documentFor() }));
    expect(error.code).toBe('FISCAL_PROVIDER_UNREACHABLE');
    expect(error.mayHaveReachedProvider).toBe(false);
  });

  it('validação da credencial para a conexão da empresa usa GET /v1/me (sem nota, sem custo)', async () => {
    await expect(validateOpenNotasCredential({ mode: 'simulador', baseUrl: simulator.url, apiKey: API_KEY, expectedCnpj: CNPJ_A })).resolves.toEqual({});
    await expect(validateOpenNotasCredential({ mode: 'simulador', baseUrl: simulator.url, apiKey: 'onb-SINTETICO-chave-errada-9999', expectedCnpj: CNPJ_A }))
      .rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED' });
  });

  it('FIX-O2: chave de OUTRA empresa (certificado de outra raiz de CNPJ) é recusada ao conectar e na emissão, antes de transmitir', async () => {
    const wrong = await providerErrorOf(validateOpenNotasCredential({ mode: 'simulador', baseUrl: simulator.url, apiKey: API_KEY_B, expectedCnpj: CNPJ_A }));
    expect(wrong.code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    expect(wrong.message).toMatch(/outra empresa/u);
    const before = simulator.transmissions;
    const posts = simulator.requests.filter((item) => item.method === 'POST' && item.path === '/v1/emissoes').length;
    const error = await providerErrorOf(adapter().issue(ctx({ credential: { apiKey: API_KEY_B } }), { type: 'nfse_nacional', reference: ref(), document: documentFor() }));
    expect(error).toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED', mayHaveReachedProvider: false });
    expect(simulator.transmissions).toBe(before);
    expect(simulator.requests.filter((item) => item.method === 'POST' && item.path === '/v1/emissoes').length).toBe(posts);
  });

  it('todos os códigos usados existem na porta da D1', () => {
    for (const code of ['FISCAL_PROVIDER_NOT_CONNECTED', 'FISCAL_PROVIDER_CREDENTIAL_REJECTED', 'FISCAL_PROVIDER_UNREACHABLE', 'FISCAL_PROVIDER_CONNECTION_LOST', 'FISCAL_PROVIDER_TIMEOUT', 'FISCAL_PROVIDER_REJECTED', 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE']) {
      expect(FISCAL_PROVIDER_ERROR_CODES).toContain(code);
    }
  });
});

describe('FIX-O2: reconciliação de fatura em processing com resposta de erro (fetch falso, sem rede)', () => {
  const INVOICE = '7d6f1c2a-0b3e-4c5d-8e9f-0a1b2c3d4e5f';
  const REFERENCE = 'REFSINTETICOFIXO2RECONCILIA00001';
  const ctxFake: ProviderContext = { tenantId: 't', companyId: 'c', emitterCnpj: CNPJ_A, environment: 'simulacao', credential: { apiKey: API_KEY } };
  const adapterWith = (reconcile: Response) => new OpenNotasAdapter({
    mode: 'simulador',
    baseUrl: 'http://127.0.0.1:4680',
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/reconciliar')) return reconcile.clone();
      return Response.json([{ idempotency_key: REFERENCE, invoice_id: INVOICE, status: 'processing' }]);
    }) as typeof fetch,
  });
  const sefin = (tipo: string, extra: Record<string, unknown> = {}) => Response.json(
    { title: 'erro estruturado', status: 502, tipo, resumo: 'SINTETICO', mensagens: [{ codigo: 'E999', descricao: 'SINTETICO' }], ...extra },
    { status: 502 },
  );

  it.each([
    ['502 ambíguo (pode ter sido processada)', sefin('ambiguo', { pode_ter_sido_processada: true }), 'situacao_incerta'],
    ['502 resposta inválida', sefin('resposta_invalida'), 'situacao_incerta'],
    ['500 sem corpo', new Response('', { status: 500 }), 'situacao_incerta'],
    ['502 rejeição da SEFIN', sefin('rejeicao'), 'rejeitada'],
    ['502 SEFIN indisponível (não deu para perguntar)', sefin('indisponivel'), 'processando'],
  ])('reconciliação com %s → o estado da resposta (nunca o estado antigo calado, nunca erro_envio)', async (_name, reconcile, expected) => {
    const outcome = await adapterWith(reconcile as Response).consult(ctxFake, { type: 'nfse_nacional', reference: REFERENCE });
    expect(outcome.status).toBe(expected);
    expect(outcome.providerStatus).toMatch(/^reconciliacao_/u);
  });
});

describe('rede e ambiente do piloto open_notas_br', () => {
  it('simulador só em loopback; serviço real só em rede privada ou com TLS', () => {
    expect(() => new OpenNotasAdapter({ mode: 'simulador', baseUrl: 'http://10.0.0.5:4680' })).toThrow('OPEN_NOTAS_BR_SIMULATOR_REQUIRES_LOOPBACK');
    expect(() => new OpenNotasAdapter({ mode: 'real', baseUrl: 'http://open-notas.exemplo.test' })).toThrow('OPEN_NOTAS_BR_BASE_URL_MUST_USE_TLS');
    expect(() => new OpenNotasAdapter({ mode: 'real', baseUrl: 'http://8.8.8.8:8000' })).toThrow('OPEN_NOTAS_BR_BASE_URL_MUST_USE_TLS');
    expect(() => new OpenNotasAdapter({ mode: 'real', baseUrl: 'https://usuario:senha-placeholder@open-notas.exemplo.test' })).toThrow('OPEN_NOTAS_BR_BASE_URL_INVALID');
    expect(new OpenNotasAdapter({ mode: 'real', baseUrl: 'http://10.20.0.7:8000' }).id).toBe('open_notas_br');
    expect(new OpenNotasAdapter({ mode: 'real', baseUrl: 'https://open-notas.exemplo.test/' }).id).toBe('open_notas_br');
  });

  it('produção com OPEN_NOTAS_BR_MODE=simulador é recusada; fora de produção em loopback é aceita (controle); padrão none não exige nada', () => {
    expect(openNotasConfigIssues({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_BASE_URL: 'http://127.0.0.1:4680' }).map((issue) => issue.message))
      .toEqual([expect.stringMatching(/^OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION/u)]);
    expect(openNotasConfigIssues({ NODE_ENV: 'development', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_BASE_URL: 'http://127.0.0.1:4680' })).toEqual([]);
    expect(openNotasConfigIssues({ NODE_ENV: 'development', OPEN_NOTAS_BR_MODE: 'simulador' })).toEqual([]);
    expect(openNotasConfigIssues({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'none' })).toEqual([]);
    expect(openNotasConfigIssues({ NODE_ENV: 'development', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_BASE_URL: 'http://192.168.0.9:4680' })[0]!.message)
      .toMatch(/^OPEN_NOTAS_BR_SIMULATOR_REQUIRES_LOOPBACK/u);
    expect(openNotasConfigIssues({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'real' })[0]!.message).toMatch(/^OPEN_NOTAS_BR_BASE_URL_REQUIRED/u);
    expect(openNotasConfigIssues({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'real', OPEN_NOTAS_BR_BASE_URL: 'http://open-notas.exemplo.test' })[0]!.message)
      .toMatch(/^OPEN_NOTAS_BR_BASE_URL_MUST_USE_TLS/u);
    expect(openNotasConfigIssues({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'real', OPEN_NOTAS_BR_BASE_URL: 'http://10.20.0.7:8000' })).toEqual([]);
  });

  it('createOpenNotasProvider (linha do registry): none → sem piloto; simulador em produção → recusa; real sem URL → recusa', () => {
    expect(createOpenNotasProvider({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'none' })).toBeNull();
    expect(() => createOpenNotasProvider({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_BASE_URL: 'http://127.0.0.1:4680' }))
      .toThrow('OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
    expect(() => createOpenNotasProvider({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'real' })).toThrow('OPEN_NOTAS_BR_BASE_URL_REQUIRED');
    expect(createOpenNotasProvider({ NODE_ENV: 'development', OPEN_NOTAS_BR_MODE: 'simulador' })?.id).toBe('open_notas_br');
    expect(createOpenNotasProvider({ NODE_ENV: 'production', OPEN_NOTAS_BR_MODE: 'real', OPEN_NOTAS_BR_BASE_URL: 'https://open-notas.exemplo.test' })?.id).toBe('open_notas_br');
  });

  it('o modo real nunca devolve simulação: ambiente simulacao com adaptador real falha antes de chamar', async () => {
    const real = new OpenNotasAdapter({ mode: 'real', baseUrl: 'http://127.0.0.1:9' });
    await expect(real.consult({
      tenantId: 't', companyId: 'c', emitterCnpj: CNPJ_A, environment: 'simulacao', credential: { apiKey: API_KEY },
    }, { type: 'nfse_nacional', reference: 'D3SINTETICO0000000000000000000001' })).rejects.toThrow(/FISCAL_ENVIRONMENT_AUTHORITY_MISMATCH/u);
  });
});

const sandboxUrl = process.env.OPEN_NOTAS_BR_SANDBOX_URL;

describe.skipIf(!sandboxUrl)('contrato contra o open_notas_br real em homologação (aguardando credencial: só roda com OPEN_NOTAS_BR_SANDBOX_URL)', () => {
  const real = () => new OpenNotasAdapter({ mode: 'real', baseUrl: sandboxUrl ?? '' });
  const realCtx = (): ProviderContext => ({
    tenantId: 'sandbox',
    companyId: 'sandbox',
    emitterCnpj: process.env.OPEN_NOTAS_BR_SANDBOX_CNPJ ?? '',
    environment: 'homologacao',
    credential: { apiKey: process.env.OPEN_NOTAS_BR_SANDBOX_API_KEY ?? '' },
  });

  it('healthCheck responde sem emitir', async () => {
    expect(['ok', 'degradado']).toContain((await real().healthCheck(realCtx())).status);
  });

  it('emitir em homologação → autorizada ou rejeitada com motivo; nunca válida como produção', async () => {
    const outcome = await real().issue(realCtx(), {
      type: 'nfse_nacional',
      reference: ref(),
      document: documentFor({ municipalityIbge: process.env.OPEN_NOTAS_BR_SANDBOX_MUNICIPIO ?? '' }),
    });
    expect(['autorizada', 'rejeitada', 'situacao_incerta']).toContain(outcome.status);
    expect(outcome.environment).toBe('homologacao');
    expect(isLegallyValid(outcome)).toBe(false);
  });
});
