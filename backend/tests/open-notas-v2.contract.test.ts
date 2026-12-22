import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DOCUMENT_KINDS,
  ProviderError,
  isLegallyValid,
  type DocumentKind,
  type ProviderContext,
} from '../api/src/fiscal/providers/index.js';
import { inspectFiscalXml } from '../api/src/fiscal/archive/xml-inspector.js';
import { FocusProviderAdapter } from '../api/src/fiscal/providers/focus/index.js';
import {
  OPEN_NOTAS_V2_ROUTE,
  OpenNotasV2Adapter,
  OpenNotasV2Error,
  createOpenNotasProvider,
  toOpenNotasV2,
  type OpenNotasV2Outcome,
} from '../api/src/fiscal/providers/open-notas/index.js';
import { FISCAL_MODEL_INFO } from '../shared/src/fiscal-document-models.js';
import {
  startOpenNotasSimulator,
  type OpenNotasSimulator,
} from '../scripts/simuladores/open-notas-simulador.js';
import { simulatorSecretFingerprint } from '../scripts/simuladores/redigir-cabecalhos.js';
import {
  CNPJ_SINTETICO,
  CNPJ_SINTETICO_B,
  clone,
  documentoV2,
} from './fixtures/open-notas/documentos-v2.js';
import { buscarRecebidas, corpoPublico } from './helpers/open-notas-contrato.js';

/*
 * F4-D3b (DEC-69, REQ-F4-101/102/103/121): teste de CONTRATO do adaptador v2 do `open_notas_br` (motor principal de
 * TODOS os modelos) contra o simulador local na porta 4680 (`scripts/simuladores/open-notas-simulador.ts`), que
 * implementa o contrato `/v2` de `planos/open-notas-br-requisitos-dz23.md` (ONB-002 a ONB-091). O DZ23 só usa a API
 * pública do contrato. Dados SINTÉTICOS; nenhuma rede real (o serviço real só com OPEN_NOTAS_BR_SANDBOX_URL).
 * R27-B0: o corpo e as respostas são os do contrato que o emissor PUBLICA (`scripts/simuladores/open-notas/contrato/openapi.json.gz`).
 * Regras de teste pelo FINAL da referência: ...REJ, ...DENEG, ...PROC, ...LENTO, ...QUEDA, ...AMBIGUO, ...CONTING.
 */
const API_KEY = 'onb-SINTETICO-chave-empresa-a-v2-0001';
const API_KEY_B = 'onb-SINTETICO-chave-empresa-b-v2-0002';
const WEBHOOK_SECRET = 'whsec-SINTETICO-0123456789abcdef0123456789abcdef';

let seq = 0;
/** Referência no formato do DZ23 (ONB-020: 32 posições [A-Za-z0-9]) com o sufixo do cenário. */
function ref(suffix = ''): string {
  seq += 1;
  const base = `D3BSINT${String(seq).padStart(6, '0')}`;
  return `${base}${'X'.repeat(32 - base.length - suffix.length)}${suffix}`;
}

/** FIX-O22 (P2): a chave do evento de cancelamento que o DZ23 manda (agora obrigatória no cliente v2). */
function eventKeyOf(...parts: string[]): string {
  return `canc-${createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex').slice(0, 32)}`;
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

/** A NFS-e municipal não tem motor no contrato publicado (só na `/v1` do emissor). */
const MODELS_WITH_ENGINE = DOCUMENT_KINDS.filter((type) => type !== 'nfse');

describe('contrato v2 open_notas_br (todos os modelos) contra o simulador 4680', () => {
  let simulator: OpenNotasSimulator;

  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({
      tenants: [{ apiKey: API_KEY, cnpj: CNPJ_SINTETICO, pedidosEmAberto: ['404_declara_nao_processado'] }, { apiKey: API_KEY_B, cnpj: CNPJ_SINTETICO_B, pedidosEmAberto: ['404_declara_nao_processado'] }],
      slowDelayMs: 1_500,
      webhookSecret: WEBHOOK_SECRET,
    });
  });

  afterAll(async () => {
    await simulator.close();
  });

  const adapter = (options: { timeoutMs?: number } = {}) => new OpenNotasV2Adapter({
    mode: 'simulador', baseUrl: simulator.url, webhookSecrets: [WEBHOOK_SECRET], ...options,
  });
  const ctx = (overrides: Partial<ProviderContext> = {}): ProviderContext => ({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a', establishmentId: 'estab-a', emitterCnpj: CNPJ_SINTETICO,
    environment: 'simulacao', credential: { apiKey: API_KEY }, ...overrides,
  });
  const lastPost = (type: DocumentKind) => simulator.requests.filter((item) => item.method === 'POST' && item.path === `/v2/${OPEN_NOTAS_V2_ROUTE[type]}/documentos`).at(-1);

  it.each(MODELS_WITH_ENGINE)('%s: emite pelo /v2 com tributos prontos e recebe autorizado com a prova do modelo', async (type) => {
    const reference = ref();
    const outcome = await adapter().issue(ctx(), { type, reference, document: documentoV2(type) });
    expect(outcome.status).toBe('autorizada');
    expect(outcome.environment).toBe('simulacao');
    expect(outcome.authority).toBe('simulador');
    expect(isLegallyValid(outcome)).toBe(false);
    const info = FISCAL_MODEL_INFO[type];
    if (info.proof === 'chave44_protocolo15' || info.proof === 'chave44_protocolo16') {
      expect(outcome.accessKey).toMatch(/^\d{6}[0-9A-Z]{14}\d{24}$/u);
      expect(outcome.accessKey!.slice(20, 22)).toBe(info.accessKeyModel);
      expect(outcome.protocol).toMatch(new RegExp(`^9\\d{${info.protocolDigits! - 1}}$`, 'u'));
    }
    if (type === 'nfse_nacional') expect(outcome.accessKey).toHaveLength(50);
    const post = lastPost(type)!;
    expect(post.headers['idempotency-key']).toBe(reference);
    expect(post.headers['x-api-key']).toBe(simulatorSecretFingerprint(API_KEY));
    expect(post.body).toMatchObject({
      referencia: reference, ambiente: 'simulacao',
      calculo: { motor: 'fiscal-engine:v1', arredondamento: 'nbr5891-half-even-v1' },
    });
    // Primeira tentativa: o campo nem vai (no contrato, ausente é o mesmo que null).
    expect(post.body).not.toHaveProperty('substitui_referencia');
  });

  it('nfse (municipal): sem motor no contrato → MODELO_SEM_MOTOR antes de sair, e fora das capacidades', async () => {
    const before = simulator.requests.length;
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfse', reference: ref(), document: documentoV2('nfse') }));
    expect(error).toMatchObject({ providerCode: 'MODELO_SEM_MOTOR', mayHaveReachedProvider: false });
    expect(error.message).toContain('NFS-e municipal');
    expect(simulator.requests.length).toBe(before);
    expect(adapter().capabilities().byModel.nfse).toBeUndefined();
  });

  it('NF-e: envia tributos em centavos e ppm (nunca decimal) e recebe autorizado com prova', async () => {
    const outcome = await adapter().issue(ctx(), { type: 'nfe', reference: ref(), document: documentoV2('nfe') });
    expect(outcome.status).toBe('autorizada');
    const body = lastPost('nfe')!.body as { itens: Array<{ ICMS: Record<string, unknown> }>; total: Record<string, unknown> };
    expect(body.itens[0]!.ICMS).toMatchObject({ CST: '00', vBC_cents: 10_000, pICMS_ppm: 170_000, vICMS_cents: 1_700 });
    expect(body.total.vNF_cents).toBe(15_050);
    expect(JSON.stringify(body)).not.toMatch(/"(vBC|pICMS|vICMS|vNF)":/u);
  });

  it('mesma referência e mesmo corpo → 200 ja_existia, sem retransmitir', async () => {
    const reference = ref();
    const first = await adapter().issue(ctx(), { type: 'nfe', reference, document: documentoV2('nfe') });
    const transmissions = simulator.transmissions;
    const again = await adapter().issue(ctx(), { type: 'nfe', reference, document: documentoV2('nfe') });
    expect(again.httpStatus).toBe(200);
    expect(again.raw.ja_existia).toBe(true);
    expect(again.accessKey).toBe(first.accessKey);
    expect(simulator.transmissions).toBe(transmissions);
  });

  it('mesma referência com corpo diferente → ProviderError IDEMPOTENCIA_CONFLITO, nada muda', async () => {
    const reference = ref();
    const first = await adapter().issue(ctx(), { type: 'nfe', reference, document: documentoV2('nfe') });
    const transmissions = simulator.transmissions;
    const changed = clone(documentoV2('nfe'));
    (changed.documento as { ide: Record<string, unknown> }).ide.natOp = 'Outra natureza SINTETICA';
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfe', reference, document: changed }));
    expect(error).toBeInstanceOf(OpenNotasV2Error);
    expect((error as OpenNotasV2Error).providerCode).toBe('IDEMPOTENCIA_CONFLITO');
    expect(error.mayHaveReachedProvider).toBe(false);
    expect(simulator.transmissions).toBe(transmissions);
    const after = await adapter().consult(ctx(), { type: 'nfe', reference });
    expect(after.status).toBe('autorizada');
    expect(after.accessKey).toBe(first.accessKey);
  });

  it('rejeitada → nova referência com substitui_referencia → 201 e as duas ligadas', async () => {
    const rejectedRef = ref('REJ');
    const rejected = await adapter().issue(ctx(), { type: 'nfe', reference: rejectedRef, document: documentoV2('nfe') });
    expect(rejected.status).toBe('rejeitada');
    expect(rejected.rejection?.code).toBeTruthy();
    const retryRef = ref();
    const retry = await adapter().issue(ctx(), { type: 'nfe', reference: retryRef, document: documentoV2('nfe', { substitui: rejectedRef }) });
    expect(retry.httpStatus).toBe(201);
    expect(retry.status).toBe('autorizada');
    expect(lastPost('nfe')!.body).toMatchObject({ referencia: retryRef, substitui_referencia: rejectedRef });
    expect(retry.raw.substitui_referencia).toBe(rejectedRef);
    const old = await adapter().consult(ctx(), { type: 'nfe', reference: rejectedRef });
    expect(old.status).toBe('rejeitada');
    // O contrato liga as duas pela nova (`substitui_referencia`); a antiga não aponta para a frente.
    expect(old.raw).not.toHaveProperty('substituida_por');
  });

  it('substitui_referencia de documento autorizado → TENTATIVA_ANTERIOR_NAO_FINAL', async () => {
    const authorizedRef = ref();
    await adapter().issue(ctx(), { type: 'nfe', reference: authorizedRef, document: documentoV2('nfe') });
    const transmissions = simulator.transmissions;
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfe', reference: ref(), document: documentoV2('nfe', { substitui: authorizedRef }) }));
    expect((error as OpenNotasV2Error).providerCode).toBe('TENTATIVA_ANTERIOR_NAO_FINAL');
    expect(simulator.transmissions).toBe(transmissions);
  });

  it('AMBIGUO → situacao_incerta; reconsulta diz não existe (217); a mesma referência não transmite de novo; a nova, que a substitui, sai', async () => {
    const reference = ref('AMBIGUO');
    const first = await adapter().issue(ctx(), { type: 'nfe', reference, document: documentoV2('nfe') });
    expect(first.status).toBe('situacao_incerta');
    expect(first.providerStatus).toBe('AUTORIZADOR_TIMEOUT');
    const before = simulator.requests.length;
    const consulted = await adapter().consult(ctx(), { type: 'nfe', reference });
    expect(simulator.requests.slice(before).map((item) => `${item.method} ${item.path}`)).toEqual([
      `GET /v2/nfe/documentos/${reference}`,
      `POST /v2/nfe/documentos/${reference}/reconsultar`,
    ]);
    expect(consulted.status).toBe('erro_envio');
    expect(consulted.raw.rejeicao).toMatchObject({ cStat: '217' });
    const transmissions = simulator.transmissions;
    expect((await adapter().issue(ctx(), { type: 'nfe', reference, document: documentoV2('nfe') })).status).toBe('erro_envio');
    expect(simulator.transmissions).toBe(transmissions);
    const resent = await adapter().issue(ctx(), { type: 'nfe', reference: ref(), document: documentoV2('nfe'), replacesReference: reference });
    expect(resent.status).toBe('autorizada');
    expect(simulator.transmissions).toBe(transmissions + 1);
    // ONB-022: a tentativa nova reaproveita o número que não virou nota.
    expect(resent.number).toBe(String(consulted.raw.numero));
  });

  it('total diferente da soma dos itens → TOTAL_DIVERGENTE antes de transmitir', async () => {
    const document = clone(documentoV2('nfe'));
    ((document.documento as { total: { ICMSTot: Record<string, number> } }).total.ICMSTot).vProd_cents = 15_051;
    const before = simulator.requests.length;
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfe', reference: ref(), document }));
    expect((error as OpenNotasV2Error).providerCode).toBe('TOTAL_DIVERGENTE');
    expect((error as OpenNotasV2Error).details).toEqual(expect.arrayContaining([expect.objectContaining({ tag: 'total.ICMSTot.vProd_cents', esperado: 15_050, recebido: 15_051 })]));
    expect(simulator.requests.length).toBe(before);
    // O simulador (o "outro lado") confere igual e recusa sem transmitir quando o pedido chega direto.
    const transmissions = simulator.transmissions;
    const reference = ref();
    const corpo = corpoPublico(toOpenNotasV2(documentoV2('nfe'), 'nfe', { reference, replaces: null, environment: 'simulacao' }), 'nfe');
    corpo.total.vProd_cents = 15_051;
    const direct = await fetch(`${simulator.url}/v2/nfe/documentos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': API_KEY, 'idempotency-key': reference },
      body: JSON.stringify(corpo),
    });
    expect(direct.status).toBe(422);
    expect(await direct.json()).toMatchObject({ codigo: 'TOTAL_DIVERGENTE' });
    expect(simulator.transmissions).toBe(transmissions);
  });

  it('valor de ICMS fora de base × ppm (NBR 5891) → TRIBUTO_INCONSISTENTE com item e tag', async () => {
    const document = clone(documentoV2('nfe'));
    const det = (document.documento as { det: Array<{ imposto: { ICMS: { ICMS00: Record<string, number> } } }> }).det;
    det[1]!.imposto.ICMS.ICMS00.vBC_cents = 10_050; // 10050 × 17 % = 1708,5 → 1708 (empate para o par)
    det[1]!.imposto.ICMS.ICMS00.pICMS_ppm = 170_000;
    det[1]!.imposto.ICMS.ICMS00.vICMS_cents = 1_709;
    // Totais acertados com os itens: só a conta base × alíquota fica errada.
    const totals = (document.documento as { total: { ICMSTot: Record<string, number> } }).total.ICMSTot;
    totals.vBC_cents = 10_000 + 10_050;
    totals.vICMS_cents = 1_700 + 1_709;
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfe', reference: ref(), document }));
    expect((error as OpenNotasV2Error).providerCode).toBe('TRIBUTO_INCONSISTENTE');
    expect((error as OpenNotasV2Error).details).toEqual(expect.arrayContaining([
      expect.objectContaining({ item: 2, tag: 'imposto.ICMS.ICMS00.vICMS_cents', esperado: 1_708, recebido: 1_709 }),
    ]));
  });

  it('NFS-e nacional: confere cTribNac e alíquota do DZ23 com os do emissor; o que não tem campo vira aviso', async () => {
    const outcome = await adapter().issue(ctx(), { type: 'nfse_nacional', reference: ref(), document: documentoV2('nfse_nacional') });
    expect(outcome.status).toBe('autorizada');
    // O contrato tira serviço, ISS e regime da configuração da empresa no emissor: o DZ23 a lê e só emite se for a mesma.
    const body = lastPost('nfse_nacional')!.body as Record<string, unknown>;
    expect(body).toMatchObject({ valor: '1500.75', competencia: '2026-12', municipio_ibge: '5208707' });
    expect(JSON.stringify(body)).not.toMatch(/conferencia_dz23|cTribNac|pAliq/u);
    expect(outcome.warnings).toEqual([expect.objectContaining({ code: 'DADO_SEM_LUGAR_NO_EMISSOR', tag: 'documento.serv.cServ.cNBS' })]);
    expect(outcome.raw.avisos_dz23).toEqual([expect.objectContaining({ campo: 'documento.serv.cServ.cNBS' })]);
    const outro = clone(documentoV2('nfse_nacional')) as { documento: { serv: { cServ: Record<string, unknown> } } } & Record<string, unknown>;
    outro.documento.serv.cServ.cTribNac = '010801';
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfse_nacional', reference: ref(), document: outro }));
    expect((error as OpenNotasV2Error).details).toEqual(expect.arrayContaining([expect.objectContaining({ campo: 'documento.serv.cServ.cTribNac' })]));
  });

  it('divergência apurada pela autoridade não muda o estado e gera aviso (o contrato publicado ainda não a informa: resposta montada)', async () => {
    const original = globalThis.fetch;
    const comApurado: typeof fetch = async (url, init) => {
      const response = await original(url, init);
      if (init?.method !== 'POST') return response;
      return new Response(JSON.stringify({ ...await response.json() as object, apurado_pela_autoridade: { vBC_cents: 150_075, vISSQN_cents: 3_002 } }), { status: response.status, headers: { 'content-type': 'application/json' } });
    };
    const outcome = await new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url, fetch: comApurado }).issue(ctx(), {
      type: 'nfse_nacional', reference: ref(), document: documentoV2('nfse_nacional', { conferencia: { vBC_cents: 150_075, vISSQN_cents: 3_000 } }),
    }) as OpenNotasV2Outcome;
    expect(outcome.status).toBe('autorizada');
    expect(outcome.warnings.filter((item) => item.code === 'APURADO_PELA_AUTORIDADE_DIVERGENTE')).toEqual([expect.objectContaining({ tag: 'vISSQN_cents', dz23: 3_000, autoridade: 3_002 })]);
  });

  it('baixa XML com X-Sha256 igual ao hash do corpo', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'cte', reference, document: documentoV2('cte') });
    const xml = await adapter().downloadXml(ctx(), { type: 'cte', reference });
    const text = Buffer.from(xml).toString('utf8');
    expect(text).toContain('<cteProc');
    expect(text).toContain('SIMULADOR-DZ23');
    const response = await fetch(`${simulator.url}/v2/cte/documentos/${reference}/xml`, { headers: { 'x-api-key': API_KEY } });
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(response.headers.get('x-sha256')).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(Buffer.compare(bytes, Buffer.from(xml))).toBe(0);
    const pdf = await adapter().downloadPdf(ctx(), { type: 'cte', reference });
    expect(Buffer.from(pdf).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(Buffer.from(pdf).toString('latin1')).toContain('SIMULA');
  });

  it('XML com hash divergente do X-Sha256 → ProviderError (o DZ23 não guarda arquivo corrompido)', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfe', reference, document: documentoV2('nfe') });
    simulator.respondNext(200, '<nfeProc>adulterado</nfeProc>', `/v2/nfe/documentos/${reference}/xml`, { 'content-type': 'application/xml', 'x-sha256': '0'.repeat(64) });
    const error = await providerErrorOf(adapter().downloadXml(ctx(), { type: 'nfe', reference }));
    expect(error.code).toBe('FISCAL_PROVIDER_CONNECTION_LOST');
  });

  it('XML de documento rejeitado → DOCUMENTO_SEM_XML_AUTORIZADO', async () => {
    const reference = ref('REJ');
    await adapter().issue(ctx(), { type: 'nfe', reference, document: documentoV2('nfe') });
    const error = await providerErrorOf(adapter().downloadXml(ctx(), { type: 'nfe', reference }));
    expect((error as OpenNotasV2Error).providerCode).toBe('DOCUMENTO_SEM_XML_AUTORIZADO');
  });

  it('aviso com HMAC certo só devolve a referência; HMAC errado → ProviderError', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'mdfe', reference, document: documentoV2('mdfe') });
    const notice = simulator.notices.filter((item) => item.body.includes(reference)).at(-1)!;
    expect(notice.headers['x-notasbr-signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/u);
    const verified = adapter().verifyWebhook(Buffer.from(notice.body), notice.headers);
    expect(verified).toEqual(expect.objectContaining({ reference, type: 'mdfe', noticeId: notice.headers['x-notasbr-delivery'] }));
    expect(Object.keys(verified)).not.toContain('estado');
    const original = notice.headers['x-notasbr-signature']!;
    const tampered = { ...notice.headers, 'x-notasbr-signature': `${original.slice(0, -1)}${original.endsWith('0') ? '1' : '0'}` };
    const error = await providerErrorOf(Promise.resolve().then(() => adapter().verifyWebhook(Buffer.from(notice.body), tampered)));
    expect(error.code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
  });

  it('capacidades: a Focus (ponte) e o open_notas_br declaram cte, mdfe, nfcom, nfgas, dce; o open_notas_br declara os 10 modelos com motor e o /v2/capacidades lista os sem motor', async () => {
    const focus = new FocusProviderAdapter({ fetch: (async () => new Response('{}')) as typeof fetch }).capabilities();
    const open = adapter().capabilities();
    // F4-FOCUS-PONTE: a Focus é a ponte escolhida por modelo; o padrão continua o open_notas_br (roteador), com os 10 modelos que têm motor no contrato (a NFS-e municipal não tem).
    for (const type of ['cte', 'mdfe', 'nfcom', 'nfgas', 'dce'] as const) {
      expect(focus.documentTypes).toContain(type);
      expect(open.documentTypes).toContain(type);
      expect(open.byModel[type]).toBeDefined();
    }
    expect([...open.documentTypes].sort()).toEqual([...MODELS_WITH_ENGINE].sort());
    expect(open.byModel.mdfe!.events).toEqual(expect.arrayContaining(['cancelamento', 'encerramento', 'inclusao_condutor']));
    expect(open.byModel.cte!.voidNumbers.available).toBe(false);
    const live = await adapter().loadCapabilities(ctx());
    expect([...live.capabilities.documentTypes].sort()).toEqual([...MODELS_WITH_ENGINE].sort());
    expect(live.withoutEngine.sort()).toEqual(['bpe', 'gtve', 'nf3e', 'nfag', 'nfse-municipal']);
  });

  it('modelo sem motor no provedor → 501 MODELO_SEM_MOTOR em toda rota (nunca rota que finge funcionar)', async () => {
    const response = await fetch(`${simulator.url}/v2/nf3e/documentos`, { method: 'POST', headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' }, body: '{}' });
    expect(response.status).toBe(501);
    expect(await response.json()).toMatchObject({ codigo: 'MODELO_SEM_MOTOR' });
  });

  it('rejeitada e denegada: estado do documento (não erro HTTP), com o motivo literal', async () => {
    const rejected = await adapter().issue(ctx(), { type: 'nfce', reference: ref('REJ'), document: documentoV2('nfce') });
    expect(rejected).toMatchObject({ status: 'rejeitada', httpStatus: 201 });
    const denied = await adapter().issue(ctx(), { type: 'nfe', reference: ref('DENEG'), document: documentoV2('nfe') });
    expect(denied.status).toBe('denegada');
    expect(denied.rejection?.message).toBeTruthy();
  });

  it('PROC: processando até a 2ª consulta, depois autorizada', async () => {
    const reference = ref('PROC');
    expect((await adapter().issue(ctx(), { type: 'cte', reference, document: documentoV2('cte') })).status).toBe('processando');
    expect((await adapter().consult(ctx(), { type: 'cte', reference })).status).toBe('processando');
    expect((await adapter().consult(ctx(), { type: 'cte', reference })).status).toBe('autorizada');
  });

  it('CONTING: em_contingencia até a autorização normal na 2ª consulta', async () => {
    const reference = ref('CONTING');
    expect((await adapter().issue(ctx(), { type: 'nfce', reference, document: documentoV2('nfce') })).status).toBe('em_contingencia');
    expect((await adapter().consult(ctx(), { type: 'nfce', reference })).status).toBe('em_contingencia');
    expect((await adapter().consult(ctx(), { type: 'nfce', reference })).status).toBe('autorizada');
  });

  it('QUEDA: conexão cai depois de receber → CONNECTION_LOST (pode ter chegado); a consulta acha a nota autorizada', async () => {
    const reference = ref('QUEDA');
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfcom', reference, document: documentoV2('nfcom') }));
    expect(error.code).toBe('FISCAL_PROVIDER_CONNECTION_LOST');
    expect(error.mayHaveReachedProvider).toBe(true);
    expect((await adapter().consult(ctx(), { type: 'nfcom', reference })).status).toBe('autorizada');
  });

  it('LENTO: atraso maior que o prazo → TIMEOUT (pode ter chegado); pedido repetido em voo → processando (IDEMPOTENCIA_EM_ANDAMENTO)', async () => {
    const reference = ref('LENTO');
    const pending = providerErrorOf(adapter({ timeoutMs: 300 }).issue(ctx(), { type: 'nfgas', reference, document: documentoV2('nfgas') }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const inFlight = await adapter().issue(ctx(), { type: 'nfgas', reference, document: documentoV2('nfgas') });
    expect(inFlight.status).toBe('processando');
    expect(inFlight.providerStatus).toBe('IDEMPOTENCIA_EM_ANDAMENTO');
    const error = await pending;
    expect(error.code).toBe('FISCAL_PROVIDER_TIMEOUT');
    expect(error.mayHaveReachedProvider).toBe(true);
  });

  it('eventos do modelo: MDF-e encerrado só com o protocolo do evento 110112; condutor incluído; cancelar depois de encerrar é recusado', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'mdfe', reference, document: documentoV2('mdfe') });
    const driver = await adapter().registerEvent(ctx(), { type: 'mdfe', reference, kind: 'inclusao_condutor', idempotencyKey: `${reference}-cond-1`, data: { xNome: 'Condutor 2 SINTETICO', CPF: '11144477735' } });
    expect(driver).toMatchObject({ status: 'registrado', sequence: 1 });
    expect(driver.protocol).toMatch(/^9\d{14}$/u);
    const closed = await adapter().registerEvent(ctx(), { type: 'mdfe', reference, kind: 'encerramento', idempotencyKey: `${reference}-enc-1`, data: { cUF: '53', cMun: '5300108', dtEnc: '2026-12-10' } });
    expect(closed.status).toBe('registrado');
    const after = await adapter().consult(ctx(), { type: 'mdfe', reference });
    expect(after.status).toBe('autorizada');
    expect(after.providerStatus).toBe('encerrado');
    const error = await providerErrorOf(adapter().cancel(ctx(), { type: 'mdfe', reference, justification: 'Cancelamento SINTETICO depois de encerrar', eventKey: eventKeyOf(reference) }));
    expect((error as OpenNotasV2Error).providerCode).toBe('EVENTO_NAO_PERMITIDO_NO_ESTADO');
  });

  it('evento: mesma chave e mesmo corpo → mesmo resultado; corpo diferente → IDEMPOTENCIA_CONFLITO; evento que o modelo não tem → EVENTO_INEXISTENTE_NO_MODELO', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfe', reference, document: documentoV2('nfe') });
    const request = { type: 'nfe' as const, reference, kind: 'carta_correcao' as const, idempotencyKey: `${reference}-cce-1`, data: { xCorrecao: 'Correcao SINTETICA do endereco de entrega' } };
    const first = await adapter().registerEvent(ctx(), request);
    const again = await adapter().registerEvent(ctx(), request);
    expect(again.protocol).toBe(first.protocol);
    const conflict = await providerErrorOf(adapter().registerEvent(ctx(), { ...request, data: { xCorrecao: 'Outra correcao SINTETICA qualquer aqui' } }));
    expect((conflict as OpenNotasV2Error).providerCode).toBe('IDEMPOTENCIA_CONFLITO');
    const missing = await providerErrorOf(adapter().registerEvent(ctx(), { ...request, kind: 'encerramento', idempotencyKey: `${reference}-enc` }));
    expect((missing as OpenNotasV2Error).providerCode).toBe('EVENTO_INEXISTENTE_NO_MODELO');
  });

  it('cancelamento: prova do evento 110111 → cancelada; CT-e fora do prazo de 168 h → recusado pela autoridade (501); XML do evento por rota', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfce', reference, document: documentoV2('nfce') });
    const cancelled = await adapter().cancel(ctx(), { type: 'nfce', reference, justification: 'Cancelamento SINTETICO por erro de digitacao', eventKey: eventKeyOf(reference) });
    expect(cancelled).toMatchObject({ status: 'registrado', documentStatus: 'cancelada' });
    expect((await adapter().consult(ctx(), { type: 'nfce', reference })).status).toBe('cancelada');
    const eventXml = Buffer.from(await adapter().downloadXml(ctx(), { type: 'nfce', reference, event: { kind: 'cancelamento', sequence: 1 } })).toString('utf8');
    expect(eventXml).toContain('110111');

    const old = ref();
    await adapter().issue(ctx(), { type: 'cte', reference: old, document: documentoV2('cte') });
    simulator.advanceClock(169 * 3_600_000);
    try {
      // FIX-O21 (V1): o pedido leva a chave do evento e a reconsulta lê com ela (a recusa só vale para o pedido dela).
      const eventKey = 'canc-00112233445566778899aabbccddeeff';
      // R27-B0: no transporte quem recusa o prazo é a autoridade (cStat 501): evento recusado, a nota segue autorizada.
      expect(await adapter().cancel(ctx(), { type: 'cte', reference: old, justification: 'Cancelamento SINTETICO fora do prazo legal', eventKey }))
        .toMatchObject({ status: 'rejeitado', rejection: { code: '501' }, documentStatus: 'autorizada' });
      // FIX-O18 (R3): a recusa da autoridade fica na listagem de eventos no formato que a reconsulta do DZ23 lê.
      expect(await adapter().cancellationEvent(ctx(), { type: 'cte', reference: old, eventKey })).toMatchObject({ status: 'rejeitado', rejection: { code: '501' } });
    } finally {
      simulator.advanceClock(-169 * 3_600_000);
    }
    // R27-B0: a listagem não traz o documento nem, na NFC-e, a chave na prova: o DZ23 os lê na rota do documento e no XML do evento e só
    // então conclui. Documento sem evento de cancelamento → null.
    expect(await adapter().cancellationEvent(ctx(), { type: 'nfce', reference })).toMatchObject({ status: 'registrado', protocol: cancelled.protocol });
    const intact = ref();
    await adapter().issue(ctx(), { type: 'nfce', reference: intact, document: documentoV2('nfce') });
    expect(await adapter().cancellationEvent(ctx(), { type: 'nfce', reference: intact })).toBeNull();
  });

  it('FIX-O19 (T8): recusas seguidas do cancelamento ganham números de evento distintos (sequência única do documento por tipo de evento)', async () => {
    const old = ref();
    await adapter().issue(ctx(), { type: 'cte', reference: old, document: documentoV2('cte') });
    simulator.advanceClock(169 * 3_600_000);
    try {
      for (const justification of ['Cancelamento SINTETICO fora do prazo legal', 'Segunda tentativa SINTETICO de cancelamento fora do prazo']) {
        expect(await adapter().cancel(ctx(), { type: 'cte', reference: old, justification, eventKey: eventKeyOf(old, justification) })).toMatchObject({ status: 'rejeitado', rejection: { code: '501' } });
      }
      const listed = await adapter().listEvents(ctx(), { type: 'cte', reference: old });
      expect(listed.map((item) => [item.tipo, item.estado, item.nSeqEvento])).toEqual([['cancelamento', 'rejeitado', 1], ['cancelamento', 'rejeitado', 2]]);
    } finally {
      simulator.advanceClock(-169 * 3_600_000);
    }
  });

  it('FIX-O21 (V1): a listagem traz a chave do evento enviada pelo DZ23; a recusa só vale para o pedido com essa chave', async () => {
    const old = ref();
    await adapter().issue(ctx(), { type: 'cte', reference: old, document: documentoV2('cte') });
    simulator.advanceClock(169 * 3_600_000);
    try {
      const firstKey = 'canc-0123456789abcdef0123456789abcdef';
      expect(await adapter().cancel(ctx(), { type: 'cte', reference: old, justification: 'Cancelamento SINTETICO fora do prazo legal', eventKey: firstKey })).toMatchObject({ status: 'rejeitado' });
      const lastEvent = simulator.requests.filter((item) => item.method === 'POST' && item.path.endsWith('/eventos')).at(-1);
      expect(lastEvent?.headers['idempotency-key']).toBe(firstKey);
      expect((await adapter().listEvents(ctx(), { type: 'cte', reference: old })).map((item) => item.idempotencia)).toEqual([firstKey]);
      // A recusa é deste pedido: vale. Outro pedido (em andamento) ou leitura sem a chave: nada a dizer.
      expect(await adapter().cancellationEvent(ctx(), { type: 'cte', reference: old, eventKey: firstKey })).toMatchObject({ status: 'rejeitado', rejection: { code: '501' } });
      expect(await adapter().cancellationEvent(ctx(), { type: 'cte', reference: old, eventKey: 'canc-fedcba9876543210fedcba9876543210' })).toBeNull();
      expect(await adapter().cancellationEvent(ctx(), { type: 'cte', reference: old })).toBeNull();
    } finally {
      simulator.advanceClock(-169 * 3_600_000);
    }
  });

  it('FIX-O13 (7b): cancelamento da NFS-e Nacional → cancelada COM o protocolo do evento, e o XML do evento traz a prova que o arquivo confere', async () => {
    const reference = ref();
    const issued = await adapter().issue(ctx(), { type: 'nfse_nacional', reference, document: documentoV2('nfse_nacional') });
    const cancelled = await adapter().cancel(ctx(), { type: 'nfse_nacional', reference, justification: 'Cancelamento SINTETICO da NFS-e Nacional de teste', eventKey: eventKeyOf(reference) });
    expect(cancelled).toMatchObject({ status: 'registrado', documentStatus: 'cancelada' });
    expect(cancelled.protocol).toMatch(/^\d{15}$/u);
    const eventXml = await adapter().downloadXml(ctx(), { type: 'nfse_nacional', reference, event: { kind: 'cancelamento', sequence: 1 } });
    // O mesmo que a conferência do arquivo exige no XML de evento (archive.service: eventXmlFields): evento, chave da nota,
    // protocolo do evento, tpAmb 2 e a marca do simulador.
    expect(inspectFiscalXml(eventXml)).toMatchObject({ kind: 'evento', accessKey: issued.accessKey, protocol: cancelled.protocol, environment: '2', simulated: true });
  });

  it('recebidos (JUNCAO-R27-W1): sem `modelo` o emissor lista só NF-e, e só depois de mandado buscar; a NF-e é manifestada (o CT-e está em open-notas-received.contract)', async () => {
    await buscarRecebidas(simulator.url, API_KEY);
    const page = await adapter().listReceived(ctx(), { cnpj: CNPJ_SINTETICO, cursor: null });
    expect(page.items).toHaveLength(1);
    expect(page.items.map((item) => item.accessKey.length).sort()).toEqual([44]);
    expect(page.nextCursor).toBeNull();
    const nfe = page.items.find((item) => item.accessKey.length === 44 && item.accessKey.slice(20, 22) === '55')!;
    const manifest = await adapter().manifest(ctx(), { accessKey: nfe.accessKey, kind: 'ciencia' });
    expect(manifest.status).toBe('registrado');
  });

  it('isolamento: a chave da empresa B não acha a nota da empresa A', async () => {
    const reference = ref();
    await adapter().issue(ctx(), { type: 'nfe', reference, document: documentoV2('nfe') });
    const other = await adapter().consult(ctx({ emitterCnpj: CNPJ_SINTETICO_B, credential: { apiKey: API_KEY_B } }), { type: 'nfe', reference });
    // A-02: para a empresa B a referência não existe (404 DOCUMENTO_NAO_ENCONTRADO): "não chegou", nunca a nota de A.
    expect(other).toMatchObject({ status: 'erro_envio', providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada' } });
    expect(other.accessKey).toBeUndefined();
  });

  it('A-02: referência que o emissor nunca recebeu → erro_envio (nao_localizada, 404), sem reenviar', async () => {
    const reference = ref();
    const before = simulator.transmissions;
    const outcome = await adapter().consult(ctx(), { type: 'nfe', reference });
    expect(outcome).toMatchObject({ status: 'erro_envio', providerStatus: 'nao_localizada', httpStatus: 404 });
    expect(simulator.transmissions).toBe(before);
  });

  it('emitente do documento diferente da empresa do contexto → recusa antes de enviar', async () => {
    const before = simulator.requests.length;
    const error = await providerErrorOf(adapter().issue(ctx(), { type: 'nfe', reference: ref(), document: documentoV2('nfe', { cnpj: CNPJ_SINTETICO_B }) }));
    expect(error.code).toBe('FISCAL_PROVIDER_REJECTED');
    expect(simulator.requests.length).toBe(before);
  });

  it('certificado de outra raiz de CNPJ no provedor → CERTIFICADO_CNPJ_BASE_DIVERGENTE antes de transmitir', async () => {
    const transmissions = simulator.transmissions;
    const error = await providerErrorOf(adapter().issue(ctx({ emitterCnpj: CNPJ_SINTETICO_B }), { type: 'nfe', reference: ref(), document: documentoV2('nfe', { cnpj: CNPJ_SINTETICO_B }) }));
    expect((error as OpenNotasV2Error).providerCode).toBe('CERTIFICADO_CNPJ_BASE_DIVERGENTE');
    expect(simulator.transmissions).toBe(transmissions);
  });

  it('o simulador nunca responde por homologação ou produção: modo simulador com ambiente de produção falha antes de chamar', async () => {
    const before = simulator.requests.length;
    await expect(adapter().issue(ctx({ environment: 'producao' }), { type: 'nfe', reference: ref(), document: documentoV2('nfe') })).rejects.toThrow(/FISCAL_ENVIRONMENT_AUTHORITY_MISMATCH/u);
    expect(simulator.requests.length).toBe(before);
  });

  it('chave de API errada → CREDENTIAL_REJECTED; sem chave → NOT_CONNECTED; healthCheck sem emitir', async () => {
    expect((await providerErrorOf(adapter().consult(ctx({ credential: { apiKey: 'onb-SINTETICO-errada-000000' } }), { type: 'nfe', reference: ref() }))).code).toBe('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    expect((await providerErrorOf(adapter().consult(ctx({ credential: { apiKey: '' } }), { type: 'nfe', reference: ref() }))).code).toBe('FISCAL_PROVIDER_NOT_CONNECTED');
    const transmissions = simulator.transmissions;
    expect((await adapter().healthCheck(ctx())).status).toBe('ok');
    expect(simulator.transmissions).toBe(transmissions);
  });

  it('createOpenNotasProvider: contrato 2 é o padrão (adaptador v2 multi-modelo); contrato 1 mantém o piloto da D3', () => {
    const v2 = createOpenNotasProvider({ NODE_ENV: 'development', OPEN_NOTAS_BR_MODE: 'simulador' });
    expect(v2).toBeInstanceOf(OpenNotasV2Adapter);
    expect(v2!.capabilities().documentTypes).toHaveLength(10);
    const v1 = createOpenNotasProvider({ NODE_ENV: 'development', OPEN_NOTAS_BR_MODE: 'simulador', OPEN_NOTAS_BR_CONTRACT: 1 });
    expect(v1!.capabilities().documentTypes).toEqual(['nfse_nacional']);
  });
});

describe('A-02: só o "não encontrado" inequívoco da consulta vira erro_envio (respostas montadas, sem rede)', () => {
  const stubbed = (status: number, body: unknown) => new OpenNotasV2Adapter({
    mode: 'simulador', baseUrl: 'http://127.0.0.1:4680',
    fetch: (async () => new Response(body === null ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/problem+json' } })) as typeof fetch,
  });
  const stubCtx = (): ProviderContext => ({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: API_KEY },
  });
  const reference = 'A02SINTETICO' + 'X'.repeat(20);

  // FIX-CODEX-O6 (C3): só com `pode_ter_sido_processada: false` declarado (ONB-080); sem o campo → open-notas-v2-fix-codex-o6.test.ts.
  it('404 DOCUMENTO_NAO_ENCONTRADO com pode_ter_sido_processada: false → erro_envio com nao_localizada', async () => {
    const outcome = await stubbed(404, { codigo: 'DOCUMENTO_NAO_ENCONTRADO', status: 404, mensagem: 'Documento não encontrado.', pode_ter_sido_processada: false })
      .consult(stubCtx(), { type: 'nfe', reference });
    expect(outcome).toMatchObject({ status: 'erro_envio', providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada' } });
  });

  it('404 DOCUMENTO_NAO_ENCONTRADO com pode_ter_sido_processada → continua situacao_incerta', async () => {
    const outcome = await stubbed(404, { codigo: 'DOCUMENTO_NAO_ENCONTRADO', status: 404, pode_ter_sido_processada: true }).consult(stubCtx(), { type: 'nfe', reference });
    expect(outcome.status).toBe('situacao_incerta');
  });

  it('404 sem o código do contrato (rota) → erro da porta, nunca erro_envio', async () => {
    const error = await stubbed(404, null).consult(stubCtx(), { type: 'nfe', reference }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).code).toBe('FISCAL_PROVIDER_REJECTED');
  });
});

describe('A-10: download do XML com teto de 1 MiB (plano F4, regras globais)', () => {
  const xmlOf = (bytes: number) => Buffer.from(`<?xml version="1.0"?><nfeProc>${'x'.repeat(bytes - 32)}</nfeProc>`.slice(0, bytes), 'utf8');
  const withXml = (xml: Buffer) => new OpenNotasV2Adapter({
    mode: 'simulador', baseUrl: 'http://127.0.0.1:4680',
    fetch: (async () => new Response(new Uint8Array(xml), { status: 200, headers: { 'content-type': 'application/xml', 'x-sha256': createHash('sha256').update(xml).digest('hex') } })) as typeof fetch,
  });
  const xmlCtx = (): ProviderContext => ({
    tenantId: 'tenant-sintetico', companyId: 'empresa-a', emitterCnpj: CNPJ_SINTETICO, environment: 'simulacao', credential: { apiKey: API_KEY },
  });
  const reference = 'A10SINTETICO' + 'X'.repeat(20);

  it('XML acima de 1 MiB → FISCAL_PROVIDER_RESPONSE_TOO_LARGE; até 1 MiB passa', async () => {
    const error = await withXml(xmlOf(1024 * 1024 + 1)).downloadXml(xmlCtx(), { type: 'nfe', reference }).catch((caught: unknown) => caught);
    expect((error as ProviderError).code).toBe('FISCAL_PROVIDER_RESPONSE_TOO_LARGE');
    const fits = xmlOf(1024 * 1024);
    expect((await withXml(fits).downloadXml(xmlCtx(), { type: 'nfe', reference })).byteLength).toBe(fits.byteLength);
  });
});

const sandboxUrl = process.env.OPEN_NOTAS_BR_SANDBOX_URL;

describe.skipIf(!sandboxUrl)('contrato v2 contra o open_notas_br real (aguardando credencial: só roda com OPEN_NOTAS_BR_SANDBOX_URL)', () => {
  const real = () => new OpenNotasV2Adapter({ mode: 'real', baseUrl: sandboxUrl ?? '' });
  const realCtx = (): ProviderContext => ({
    tenantId: 'sandbox', companyId: 'sandbox', emitterCnpj: process.env.OPEN_NOTAS_BR_SANDBOX_CNPJ ?? '',
    environment: 'homologacao', credential: { apiKey: process.env.OPEN_NOTAS_BR_SANDBOX_API_KEY ?? '' },
  });

  it('healthCheck responde sem emitir', async () => {
    expect(['ok', 'degradado']).toContain((await real().healthCheck(realCtx())).status);
  });

  it('capacidades lidas do serviço real', async () => {
    const live = await real().loadCapabilities(realCtx());
    expect(live.capabilities.documentTypes.length).toBeGreaterThan(0);
  });
});
