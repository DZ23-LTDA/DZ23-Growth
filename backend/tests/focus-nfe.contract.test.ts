import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FOCUS_TIMEOUT_MS, FocusNfeClient } from '../api/src/fiscal-focus/index.js';
import { inspectFiscalXml } from '../api/src/fiscal/archive/xml-inspector.js';
import { isProviderNotFound } from '../api/src/fiscal/issuance/state-machine.js';
import {
  FOCUS_HOMOLOGATION_URL,
  FocusProviderAdapter,
  type FocusNfeDocumentInput,
  type FocusNfseDocumentInput,
} from '../api/src/fiscal/providers/focus/index.js';
import { isLegallyValid, isValidAccessKey, type ProviderContext, type ProviderDocument } from '../api/src/fiscal/providers/index.js';
import {
  FOCUS_SIMULATOR_DEFAULT_TOKEN,
  startFocusNfeSimulator,
  type FocusNfeSimulator,
} from '../scripts/simuladores/focus-nfe-simulador.js';
import { simulatorSecretFingerprint } from '../scripts/simuladores/redigir-cabecalhos.js';
import { isNfseNacionalKeyShape } from '../shared/src/fiscal-document-models.js';

/*
 * F4-D2: teste de CONTRATO da Focus NFe. O adaptador REAL (focus-provider.adapter.ts + focus-nfe.client.ts) roda
 * contra o simulador local, que responde nos mesmos caminhos, verbos e campos da API v2 pública da Focus
 * (evidencias/F04/K1/fontes/focus-doc-api). Regras pelo FINAL da referência: REJ, LENTO, QUEDA, PROC, DENEG.
 * Simulação nunca é autorização real: todo resultado sai com environment 'simulacao' e authority 'simulador'.
 * O mesmo contrato contra a homologação real só roda com FOCUS_NFE_SANDBOX_TOKEN (senão: aguardando credencial).
 * Nenhum teste chama a rede real.
 */
const CNPJ = '11111111000191';
const SEGREDO_AVISO = 'aviso-focus-SINTETICO-0123456789abcdef';
const PROTOCOLO = /^\d{15}$/u;

function nfeDocument(kind: 'nfe' | 'nfce' = 'nfe'): ProviderDocument {
  const doc: FocusNfeDocumentInput = {
    kind,
    operationNature: 'Venda SINTETICO',
    issuedAt: '2026-12-10T10:00:00-03:00',
    destination: 1,
    buyerPresence: 1,
    freightMode: 9,
    emitter: { cnpj: CNPJ, stateRegistration: '111111111111', taxRegime: 3 },
    ...(kind === 'nfe' ? { recipient: { document: { type: 'cnpj' as const, value: '22222222000191' }, name: 'CLIENTE SINTETICO' } } : {}),
    items: [{
      number: 1,
      productCode: 'SKU-1',
      description: 'Produto SINTETICO',
      ncm: '12019000',
      cfop: '5102',
      unit: 'UN',
      quantity: '1.0000',
      unitPriceCents: 12_345,
      grossCents: 12_345,
      icms: { origin: '0', cst: '00', baseCents: 12_345, ratePpm: 180_000, valueCents: 2_222 },
      // PIS/COFINS: obrigatórios no item da NF-e (o simulador endurecido recusa sem eles); CST 07 = isenta, sem valor.
      pis: { cst: '07' },
      cofins: { cst: '07' },
    }],
    totals: { productsCents: 12_345, totalCents: 12_345 },
    payments: [{ method: '01', amountCents: 12_345 }],
  };
  return doc as unknown as ProviderDocument;
}

const nfseDocument = (): ProviderDocument => ({
  kind: 'nfse',
  issuedAt: '2026-12-10T10:00:00-03:00',
  operationNature: '1',
  simplesNacional: false,
  provider: { cnpj: CNPJ, municipalRegistration: '12345' },
  taker: { document: { type: 'cnpj', value: '22222222000191' }, name: 'TOMADOR SINTETICO' },
  service: { amountCents: 50_000, issWithheld: false, listItem: '01.07', description: 'Serviço SINTETICO', cityCode: '3550308' },
} satisfies FocusNfseDocumentInput) as unknown as ProviderDocument;

async function errorOf(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    return error as Record<string, unknown>;
  }
  throw new Error('esperava erro do provedor');
}

describe('contrato Focus NFe contra o simulador local', () => {
  let simulator: FocusNfeSimulator;
  let receiver: Server;
  let receiverUrl: string;
  const received: Array<{ headers: IncomingMessage['headers']; body: Buffer }> = [];
  let sequence = 0;
  const ref = (suffix = '') => {
    sequence += 1;
    return `D2SINTETICO${String(sequence).padStart(4, '0')}${suffix}`;
  };

  beforeAll(async () => {
    simulator = await startFocusNfeSimulator({ slowDelayMs: 1_500 });
    receiver = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({ headers: request.headers, body: Buffer.concat(chunks) });
        response.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
    receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/aviso-focus`;
  });

  afterAll(async () => {
    await simulator.close();
    await new Promise<void>((resolve) => {
      receiver.closeAllConnections();
      receiver.close(() => resolve());
    });
  });

  const adapter = (options: { timeoutMs?: number } = {}) => new FocusProviderAdapter({
    simulatorUrl: simulator.url,
    nodeEnv: 'test',
    webhook: { authorization: SEGREDO_AVISO },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const ctx = (apiKey = FOCUS_SIMULATOR_DEFAULT_TOKEN): ProviderContext => ({
    tenantId: 't-sintetico',
    companyId: 'c-sintetico',
    emitterCnpj: CNPJ,
    environment: 'simulacao',
    credential: { apiKey },
  });

  it('NF-e: emitir → processando (202) → consultar → autorizada com chave válida e protocolo de 15 dígitos, sem valor fiscal', async () => {
    const reference = ref();
    const before = simulator.requests.length;
    const issued = await adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    expect(issued).toMatchObject({ status: 'processando', providerStatus: 'processando_autorizacao', httpStatus: 202, environment: 'simulacao', authority: 'simulador' });

    const consulted = await adapter().consult(ctx(), { type: 'nfe', reference });
    expect(consulted).toMatchObject({ status: 'autorizada', environment: 'simulacao', authority: 'simulador', series: '1' });
    expect(isValidAccessKey(consulted.accessKey!, '55')).toBe(true);
    expect(consulted.protocol).toMatch(PROTOCOLO);
    expect(consulted.authorizedAt).toBeDefined();
    expect(isLegallyValid(consulted)).toBe(false);
    expect(consulted.raw).not.toHaveProperty('requisicao_nota_fiscal');

    const [post, get] = simulator.requests.slice(before);
    expect(post).toMatchObject({ method: 'POST', path: '/v2/nfe', query: { ref: reference } });
    // FIX-O2: o simulador confere o token, mas guarda só a impressão digital (nunca o segredo em `requests`).
    const basic = `Basic ${Buffer.from(`${FOCUS_SIMULATOR_DEFAULT_TOKEN}:`).toString('base64')}`;
    expect(post!.headers.authorization).toBe(simulatorSecretFingerprint(basic));
    expect(JSON.stringify(simulator.requests)).not.toContain(basic.slice('Basic '.length));
    expect(JSON.stringify(simulator.requests)).not.toContain(FOCUS_SIMULATOR_DEFAULT_TOKEN);
    expect(post!.body).toMatchObject({ cnpj_emitente: CNPJ, valor_total: '123.45', items: [{ icms_aliquota: '18.0000', icms_valor: '22.22' }] });
    expect(JSON.stringify(post!.body)).not.toContain(FOCUS_SIMULATOR_DEFAULT_TOKEN);
    expect(get).toMatchObject({ method: 'GET', path: `/v2/nfe/${reference}`, query: { completa: '1' } });
  });

  it('NFC-e: emissão síncrona (201) com completa=1 → autorizada na resposta', async () => {
    const reference = ref();
    const outcome = await adapter().issue(ctx(), { type: 'nfce', reference, document: nfeDocument('nfce') });
    expect(outcome).toMatchObject({ status: 'autorizada', httpStatus: 201, authority: 'simulador' });
    expect(isValidAccessKey(outcome.accessKey!, '65')).toBe(true);
    expect(simulator.requests.at(-1)).toMatchObject({ path: '/v2/nfce', query: { ref: reference, completa: '1' } });
  });

  it('REJ: rejeição com código e motivo da fonte', async () => {
    const reference = ref('REJ');
    await adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    const outcome = await adapter().consult(ctx(), { type: 'nfe', reference });
    expect(outcome.status).toBe('rejeitada');
    expect(outcome.rejection).toMatchObject({ code: '999' });
    expect(outcome.rejection!.message).toContain('SINTETICO');
    expect(outcome.protocol).toBeUndefined();
  });

  it('DENEG: uso denegado (cStat 110) → denegada', async () => {
    const reference = ref('DENEG');
    await adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    expect(await adapter().consult(ctx(), { type: 'nfe', reference })).toMatchObject({ status: 'denegada', rejection: { code: '110' } });
  });

  it('PROC: segue processando até a 2ª consulta', async () => {
    const reference = ref('PROC');
    await adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    expect((await adapter().consult(ctx(), { type: 'nfe', reference })).status).toBe('processando');
    expect((await adapter().consult(ctx(), { type: 'nfe', reference })).status).toBe('autorizada');
  });

  it('QUEDA depois de enviar → CONNECTION_LOST (pode ter saído); a consulta resolve e o reenvio NÃO cria segunda nota', async () => {
    const reference = ref('QUEDA');
    const error = await errorOf(adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() }));
    expect(error).toMatchObject({ code: 'FISCAL_PROVIDER_CONNECTION_LOST', mayHaveReachedProvider: true });

    const consulted = await adapter().consult(ctx(), { type: 'nfe', reference });
    expect(consulted.status).toBe('autorizada');

    // Reenvio com a MESMA referência: a Focus responde 422 already_processed e o adaptador devolve a consulta.
    const again = await adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    expect(again).toMatchObject({ status: 'autorizada', accessKey: consulted.accessKey, protocol: consulted.protocol });
    expect(simulator.requests.filter((request) => request.method === 'POST' && request.query.ref === reference)).toHaveLength(2);
  });

  it('timeout (LENTO) → FISCAL_PROVIDER_TIMEOUT com mayHaveReachedProvider = true; prazo padrão de 15 s', async () => {
    expect(FOCUS_TIMEOUT_MS).toBe(15_000);
    const reference = ref('LENTO');
    const error = await errorOf(adapter({ timeoutMs: 300 }).issue(ctx(), { type: 'nfe', reference, document: nfeDocument() }));
    expect(error).toMatchObject({ code: 'FISCAL_PROVIDER_TIMEOUT', mayHaveReachedProvider: true });
    // A nota chegou: a consulta encontra (situação incerta resolvida pela fonte).
    expect((await adapter().consult(ctx(), { type: 'nfe', reference })).status).toBe('autorizada');
  });

  it('consulta de referência que nunca chegou → erro_envio (não saiu; reenviar com a mesma referência é seguro)', async () => {
    expect(await adapter().consult(ctx(), { type: 'nfe', reference: ref('NUNCA') })).toMatchObject({ status: 'erro_envio', rejection: { code: 'nao_encontrado' }, httpStatus: 404 });
    // A-02: o mesmo marcador do open_notas_br, para a D4 tirar a nota de situacao_incerta (isProviderNotFound).
    const outcome = await adapter().consult(ctx(), { type: 'nfe', reference: ref('NUNCA') });
    expect(outcome.providerStatus).toBe('nao_localizada');
    expect(isProviderNotFound(outcome)).toBe(true);
  });

  it('cancelar NF-e → protocolo do EVENTO (lido do XML do cancelamento), cancelada; repetir → já cancelada', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    const authorized = await adapter().consult(ctx(), { type: 'nfe', reference });

    const cancelled = await adapter().cancel(ctx(), { type: 'nfe', reference, justification: 'Cancelamento SINTETICO de teste do contrato' });
    expect(cancelled).toMatchObject({ status: 'registrado', documentStatus: 'cancelada' });
    expect(cancelled.protocol).toMatch(PROTOCOLO);
    expect(cancelled.protocol).not.toBe(authorized.protocol);
    expect(cancelled.registeredAt).toBeDefined();
    expect(simulator.requests.find((request) => request.method === 'DELETE' && request.path === `/v2/nfe/${reference}`)?.body)
      .toEqual({ justificativa: 'Cancelamento SINTETICO de teste do contrato' });

    expect((await adapter().consult(ctx(), { type: 'nfe', reference })).status).toBe('cancelada');
    expect(await adapter().cancel(ctx(), { type: 'nfe', reference, justification: 'Cancelamento SINTETICO repetido no teste' }))
      .toMatchObject({ status: 'registrado', documentStatus: 'cancelada', protocol: cancelled.protocol });
  });

  it('cancelar NFC-e → numero_protocolo direto na resposta', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfce', reference, document: nfeDocument('nfce') });
    const cancelled = await adapter().cancel(ctx(), { type: 'nfce', reference, justification: 'Cancelamento SINTETICO de NFC-e no teste' });
    expect(cancelled).toMatchObject({ status: 'registrado', documentStatus: 'cancelada' });
    expect(cancelled.protocol).toMatch(PROTOCOLO);
  });

  it('cancelar nota rejeitada → recusado pela fonte (nfe_nao_autorizada), estado da nota continua da consulta', async () => {
    const reference = ref('REJ');
    await adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    await adapter().consult(ctx(), { type: 'nfe', reference });
    expect(await adapter().cancel(ctx(), { type: 'nfe', reference, justification: 'Cancelamento SINTETICO de nota rejeitada' }))
      .toMatchObject({ status: 'rejeitado', rejection: { code: 'nfe_nao_autorizada' }, documentStatus: 'rejeitada' });
  });

  it('CC-e com sequência (1, 2) e protocolo do evento; XML da última carta', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    await adapter().consult(ctx(), { type: 'nfe', reference });
    const first = await adapter().correctionLetter(ctx(), { reference, text: 'Correção SINTETICA do endereço de entrega' });
    const second = await adapter().correctionLetter(ctx(), { reference, text: 'Segunda correção SINTETICA do endereço' });
    expect(first).toMatchObject({ status: 'registrado', sequence: 1 });
    expect(second).toMatchObject({ status: 'registrado', sequence: 2 });
    expect(first.protocol).toMatch(PROTOCOLO);
    expect(second.protocol).not.toBe(first.protocol);
    const xml = Buffer.from(await adapter().downloadXml(ctx(), { type: 'nfe', reference, event: { kind: 'carta_correcao', sequence: 2 } })).toString('utf8');
    expect(xml).toContain('<tpEvento>110110</tpEvento>');
    expect(xml).toContain('Segunda correção SINTETICA');
    await expect(adapter().downloadXml(ctx(), { type: 'nfe', reference, event: { kind: 'carta_correcao', sequence: 1 } }))
      .rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' });
  });

  it('inutilizar faixa → protocolo; faixa com número já usado por nota → rejeitado (cStat 241)', async () => {
    const voided = await adapter().voidNumbers(ctx(), { model: '55', series: '7', from: 50, to: 55, justification: 'Faixa SINTETICA pulada no teste' });
    expect(voided).toMatchObject({ status: 'registrado' });
    expect(voided.protocol).toMatch(PROTOCOLO);
    expect(simulator.requests.at(-1)).toMatchObject({ method: 'POST', path: '/v2/nfe/inutilizacao', body: { cnpj: CNPJ, serie: '7', numero_inicial: 50, numero_final: 55 } });
    // Série 1: o simulador numera as notas emitidas a partir de 1.
    await adapter().issue(ctx(), { type: 'nfe', reference: ref('INUT'), document: nfeDocument() });
    expect(await adapter().voidNumbers(ctx(), { model: '55', series: '1', from: 1, to: 1, justification: 'Faixa SINTETICA com nota emitida' }))
      .toMatchObject({ status: 'rejeitado', rejection: { code: '241' } });
  });

  it('FIX-DS-B (B-02): faixa já inutilizada (563 mesma faixa, 256 número da faixa já inutilizado) NUNCA vira rejeitado: situação incerta; a consulta acha a prova', async () => {
    const first = await adapter().voidNumbers(ctx(), { model: '55', series: '8', from: 70, to: 72, justification: 'Faixa SINTETICA pulada no teste' });
    expect(first).toMatchObject({ status: 'registrado' });
    // Reenvio da MESMA faixa (MOC 7.0, tabela 5-12, regra I07: cStat 563) e faixa que cruza a inutilizada (regra I07a: 256).
    const repeated = await adapter().voidNumbers(ctx(), { model: '55', series: '8', from: 70, to: 72, justification: 'Faixa SINTETICA pulada no teste' });
    expect(repeated.status).toBe('situacao_incerta');
    expect(repeated.raw).toMatchObject({ status: 'erro_autorizacao', status_sefaz: '563' });
    const overlapping = await adapter().voidNumbers(ctx(), { model: '55', series: '8', from: 72, to: 74, justification: 'Faixa SINTETICA sobreposta no teste' });
    expect(overlapping.status).toBe('situacao_incerta');
    expect(overlapping.raw).toMatchObject({ status_sefaz: '256' });
    // A consulta das inutilizações (GET /v2/nfe/inutilizacoes) devolve a prova da faixa exata; faixa que não existe → null.
    const consulted = await adapter().consultVoidNumbers(ctx(), { model: '55', series: '8', from: 70, to: 72 });
    expect(consulted).toMatchObject({ status: 'registrado', protocol: first.protocol });
    expect(simulator.requests.at(-1)).toMatchObject({ method: 'GET', path: '/v2/nfe/inutilizacoes', query: { cnpj: CNPJ, numero_inicial: '70', numero_final: '72' } });
    expect(await adapter().consultVoidNumbers(ctx(), { model: '55', series: '8', from: 80, to: 81 })).toBeNull();
    expect(await adapter().consultVoidNumbers(ctx(), { model: '55', series: '9', from: 70, to: 72 })).toBeNull();
    // O XML da inutilização vem do `caminho_xml` da consulta (com o protocolo e a marca do simulador).
    const xml = Buffer.from(await adapter().downloadVoidXml(ctx(), { model: '55', series: '8', from: 70, to: 72 })).toString('utf8');
    expect(xml).toContain('<retInutNFe');
    expect(xml).toContain(`<nProt>${first.protocol}</nProt>`);
    await expect(adapter().downloadVoidXml(ctx(), { model: '55', series: '8', from: 80, to: 81 })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED' });
  });

  it('notas recebidas com cursor (versão): 3 sintéticas, depois nada novo; manifestação traz a nota de volta com versão maior', async () => {
    const first = await adapter().listReceived(ctx(), { cnpj: CNPJ, cursor: null });
    expect(first.items).toHaveLength(3);
    expect(first.items.every((item) => isValidAccessKey(item.accessKey, '55'))).toBe(true);
    expect(first.items[0]).toMatchObject({ status: 'autorizada', manifestation: null, totalCents: 10_000 });
    expect(first.nextCursor).toMatch(/^\d+$/u);

    const empty = await adapter().listReceived(ctx(), { cnpj: CNPJ, cursor: first.nextCursor });
    expect(empty.items).toHaveLength(0);
    expect(empty.nextCursor).toBeNull();

    const target = first.items[1]!;
    const manifested = await adapter().manifest(ctx(), { accessKey: target.accessKey, kind: 'ciencia' });
    expect(manifested).toMatchObject({ status: 'registrado' });
    expect(manifested.protocol).toMatch(PROTOCOLO);

    const changed = await adapter().listReceived(ctx(), { cnpj: CNPJ, cursor: first.nextCursor });
    expect(changed.items.map((item) => item.accessKey)).toEqual([target.accessKey]);
    expect(changed.items[0]).toMatchObject({ manifestation: 'ciencia' });
    expect(BigInt(changed.nextCursor!)).toBeGreaterThan(BigInt(first.nextCursor!));
  });

  it('manifestação repetida → duplicidade (573) vira situação incerta; "não realizada" sem justificativa é recusada antes de sair', async () => {
    const [item] = (await adapter().listReceived(ctx(), { cnpj: CNPJ, cursor: null })).items;
    await adapter().manifest(ctx(), { accessKey: item!.accessKey, kind: 'confirmacao' });
    expect(await adapter().manifest(ctx(), { accessKey: item!.accessKey, kind: 'confirmacao' })).toMatchObject({ status: 'situacao_incerta' });
    const before = simulator.requests.length;
    await expect(adapter().manifest(ctx(), { accessKey: item!.accessKey, kind: 'nao_realizada' })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED' });
    expect(simulator.requests.length).toBe(before);
  });

  it('baixar XML autorizado (homologação, protocolo, marca SIMULADOR-DZ23), XML do cancelamento e DANFE PDF com a faixa de simulação', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    const authorized = await adapter().consult(ctx(), { type: 'nfe', reference });
    const xml = Buffer.from(await adapter().downloadXml(ctx(), { type: 'nfe', reference })).toString('utf8');
    expect(xml).toContain('<tpAmb>2</tpAmb>');
    expect(xml).toContain(`<nProt>${authorized.protocol}</nProt>`);
    expect(xml).toContain(`<chNFe>${authorized.accessKey}</chNFe>`);
    expect(xml).toContain('SIMULADOR-DZ23');

    const pdf = Buffer.from(await adapter().downloadPdf(ctx(), { type: 'nfe', reference }));
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf.toString('latin1')).toContain('SIMULAÇÃO — SEM VALOR FISCAL'.replace('—', '\u0097'));

    await adapter().cancel(ctx(), { type: 'nfe', reference, justification: 'Cancelamento SINTETICO para baixar o XML' });
    const cancelXml = Buffer.from(await adapter().downloadXml(ctx(), { type: 'nfe', reference, event: { kind: 'cancelamento', sequence: 1 } })).toString('utf8');
    expect(cancelXml).toContain('<tpEvento>110111</tpEvento>');
  });

  it('DANFE da NFC-e (HTML na Focus) não é entregue como PDF', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfce', reference, document: nfeDocument('nfce') });
    await expect(adapter().downloadPdf(ctx(), { type: 'nfce', reference })).rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' });
  });

  it('aviso (webhook) do gatilho com o cabeçalho certo é aceito e só aponta a referência; cabeçalho errado é recusado', async () => {
    const client = new FocusNfeClient({ simulator: true, nodeEnv: 'test' });
    const hook = await client.exchange({ apiKey: FOCUS_SIMULATOR_DEFAULT_TOKEN, baseUrl: simulator.url }, {
      method: 'POST',
      path: '/v2/hooks',
      body: { cnpj: CNPJ, event: 'nfe', url: receiverUrl, authorization: SEGREDO_AVISO, authorization_header: 'X-Focus-Aviso' },
    });
    expect(hook.httpStatus).toBe(200);

    const reference = ref();
    const withHeader = new FocusProviderAdapter({ simulatorUrl: simulator.url, nodeEnv: 'test', webhook: { authorization: SEGREDO_AVISO, headerName: 'X-Focus-Aviso' } });
    await withHeader.issue(ctx(), { type: 'nfe', reference, document: nfeDocument() });
    await withHeader.consult(ctx(), { type: 'nfe', reference });
    await simulator.flushNotices();

    const notice = received.find((item) => JSON.parse(item.body.toString('utf8')).ref === reference);
    expect(notice).toBeDefined();
    const headers = Object.fromEntries(Object.entries(notice!.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : value]));
    expect(withHeader.verifyWebhook(notice!.body, headers)).toEqual({ reference, type: 'nfe', noticeId: null });
    expect(() => withHeader.verifyWebhook(notice!.body, { ...headers, 'x-focus-aviso': 'errado-SINTETICO' })).toThrowError(
      expect.objectContaining({ code: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED' }),
    );
  });

  it('healthCheck só lê os gatilhos (GET /v2/hooks): nunca emite; credencial errada → falha', async () => {
    const before = simulator.requests.length;
    await expect(adapter().healthCheck(ctx())).resolves.toMatchObject({ status: 'ok' });
    expect(await adapter().healthCheck(ctx('token-errado-SINTETICO'))).toMatchObject({ status: 'falha' });
    const calls = simulator.requests.slice(before);
    expect(calls.map((request) => `${request.method} ${request.path}`)).toEqual(['GET /v2/hooks', 'GET /v2/hooks']);
  });

  it('credencial recusada na emissão → CREDENTIAL_REJECTED (não saiu)', async () => {
    expect(await errorOf(adapter().issue(ctx('token-errado-SINTETICO'), { type: 'nfe', reference: ref(), document: nfeDocument() })))
      .toMatchObject({ code: 'FISCAL_PROVIDER_CREDENTIAL_REJECTED', mayHaveReachedProvider: false });
  });

  it('NFS-e municipal: autorizada só com número + código de verificação; cancelamento sem protocolo fica pendente (BLOCKED)', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfse', reference, document: nfseDocument() });
    const outcome = await adapter().consult(ctx(), { type: 'nfse', reference });
    expect(outcome).toMatchObject({ status: 'autorizada', authority: 'simulador', environment: 'simulacao' });
    expect(outcome.number).toBeDefined();
    expect(outcome.verificationCode).toBeDefined();
    expect(await adapter().cancel(ctx(), { type: 'nfse', reference, justification: 'Cancelamento SINTETICO de NFS-e no teste' }))
      .toMatchObject({ status: 'processando', documentStatus: 'cancelamento_pendente' });
  });

  it('FIX-O5: NFS-e Nacional (nfsen) autorizada só com a chave de 50 + data; o XML sintético traz a mesma chave', async () => {
    const reference = ref();
    // A emissão de nfsen pelo adaptador fica fora (sem a tabela de campos da DPS na Focus); o pedido vai direto ao simulador.
    const issued = await fetch(`${simulator.url}/v2/nfsen?ref=${reference}`, {
      method: 'POST',
      headers: { authorization: `Basic ${Buffer.from(`${FOCUS_SIMULATOR_DEFAULT_TOKEN}:`).toString('base64')}`, 'content-type': 'application/json' },
      // Obrigatórios da DPS na tabela de campos da Focus (o simulador endurecido recusa sem eles).
      body: JSON.stringify({
        data_emissao: '2026-12-10T10:00:00-03:00', serie_dps: '1', numero_dps: '42', data_competencia: '2026-12-10', emitente_dps: '1',
        codigo_municipio_emissora: '3550308', cnpj_prestador: CNPJ, codigo_opcao_simples_nacional: '1', regime_especial_tributacao: '0',
        codigo_tributacao_nacional_iss: '010701', descricao_servico: 'Servico SINTETICO', valor_servico: '500.00',
      }),
    });
    expect(issued.status).toBe(202);
    const outcome = await adapter().consult(ctx(), { type: 'nfse_nacional', reference });
    expect(outcome).toMatchObject({ status: 'autorizada', authority: 'simulador', environment: 'simulacao' });
    expect(isNfseNacionalKeyShape(outcome.accessKey ?? '')).toBe(true);
    expect(outcome.accessKey!.slice(9, 23)).toBe(CNPJ);
    expect(outcome.number).toBeDefined();
    expect(outcome.processedAt).toBeDefined();
    const xml = inspectFiscalXml(await adapter().downloadXml(ctx(), { type: 'nfse_nacional', reference }));
    expect(xml).toMatchObject({ kind: 'nfse', accessKey: outcome.accessKey, number: outcome.number, emitterCnpj: CNPJ, environment: '2', simulated: true });
  });

  it('nenhum resultado do adaptador carrega o token', async () => {
    const reference = ref();
    const outcome = await adapter().issue(ctx(), { type: 'nfce', reference, document: nfeDocument('nfce') });
    expect(JSON.stringify(outcome)).not.toContain(FOCUS_SIMULATOR_DEFAULT_TOKEN);
  });
});

const sandboxToken = process.env.FOCUS_NFE_SANDBOX_TOKEN;

describe.skipIf(!sandboxToken)('contrato Focus NFe contra a homologação real (aguardando credencial: só roda com FOCUS_NFE_SANDBOX_TOKEN)', () => {
  const adapter = new FocusProviderAdapter();
  const ctx: ProviderContext = {
    tenantId: 't-sandbox',
    companyId: 'c-sandbox',
    emitterCnpj: process.env.FOCUS_NFE_SANDBOX_CNPJ ?? '',
    environment: 'homologacao',
    credential: { apiKey: sandboxToken ?? '', baseUrl: FOCUS_HOMOLOGATION_URL },
  };

  it('healthCheck responde ok sem emitir', async () => {
    await expect(adapter.healthCheck(ctx)).resolves.toMatchObject({ status: 'ok' });
  });

  it('consulta de referência inexistente → erro_envio (o mapeamento de 404 bate com a fonte real)', async () => {
    await expect(adapter.consult(ctx, { type: 'nfe', reference: 'DZ23SANDBOXINEXISTENTE' })).resolves.toMatchObject({ status: 'erro_envio' });
  });
});
