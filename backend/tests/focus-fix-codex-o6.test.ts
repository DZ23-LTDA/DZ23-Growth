import { describe, expect, it } from 'vitest';

import { FocusProviderAdapter } from '../api/src/fiscal/providers/focus/index.js';
import { accessKeyCheckDigit } from '../shared/src/fiscal-keys.js';
import { nfseNacionalEnvelope } from './helpers/focus-ponte-envelopes.js';

import type { DocumentKind, ProviderContext, ProviderDocument } from '../api/src/fiscal/providers/index.js';

/*
 * FIX-CODEX-O6 (auditoria Codex da onda 6): adaptador da Focus NFe, sem rede (`fetch` falso por rota). Achados C2, C4, C5,
 * C6, C8 e C10 — nunca autorizar/cancelar sem a prova da nota CERTA, do emitente CERTO e do ambiente CERTO; na dúvida, a
 * nota fica incerta e a reconsulta resolve. Dados SINTETICOS, ambiente de homologação (tpAmb 2).
 */
const OUR_CNPJ = '12345678000195';
const OTHER_CNPJ = '98765432000198';
const REF = 'REFSINTETICO0001';

function key(cnpj: string, model: string, number: number): string {
  const base = `352612${cnpj}${model}001${String(number).padStart(9, '0')}1${String(number).padStart(8, '0')}`;
  return `${base}${accessKeyCheckDigit(base)}`;
}

const ctx: ProviderContext = {
  tenantId: 't-sintetico', companyId: 'c-sintetico', emitterCnpj: OUR_CNPJ, environment: 'homologacao',
  credential: { apiKey: 'focus-token-SINTETICO' },
};

type Route = { status?: number; json?: unknown; text?: string };

/** `fetch` falso: "MÉTODO caminho" → resposta; registra as chamadas. */
function fakeFocus(routes: Record<string, Route | Route[]>) {
  const calls: string[] = [];
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const name = `${init?.method ?? 'GET'} ${url.pathname}`;
    calls.push(name);
    const entry = routes[name];
    const route = Array.isArray(entry) ? entry.shift() : entry;
    if (!route) return Response.json({ codigo: 'nao_encontrado', mensagem: 'rota não roteirizada (SINTETICO)' }, { status: 404 });
    if (route.text !== undefined) return new Response(route.text, { status: route.status ?? 200, headers: { 'content-type': 'application/xml' } });
    return Response.json(route.json ?? {}, { status: route.status ?? 200 });
  };
  return { adapter: new FocusProviderAdapter({ fetch: fetcher as typeof fetch }), calls };
}

function authorizedXml(type: 'mdfe' | 'cte', chave: string, nProt: string, tpAmb = '2'): string {
  const tag = type === 'mdfe' ? 'chMDFe' : 'chCTe';
  const root = type === 'mdfe' ? 'mdfeProc' : 'cteProc';
  // FIX-O10 (4): o infProt só vale dentro do grupo do protocolo do modelo (protMDFe/protCTe), como no leiaute.
  const prot = type === 'mdfe' ? 'protMDFe' : 'protCTe';
  return `<?xml version="1.0"?><${root}><${prot}><infProt><tpAmb>${tpAmb}</tpAmb><${tag}>${chave}</${tag}><dhRecbto>2026-12-11T10:00:00-03:00</dhRecbto>`
    + `<nProt>${nProt}</nProt><cStat>100</cStat></infProt></${prot}></${root}>`;
}

function eventXml(tagKey: string, chave: string, tpEvento: string, nProt: string, tpAmb = '2'): string {
  return `<?xml version="1.0"?><procEvento><evento><infEvento><tpAmb>${tpAmb}</tpAmb><${tagKey}>${chave}</${tagKey}><tpEvento>${tpEvento}</tpEvento></infEvento></evento>`
    + `<retEventoMDFe><infEvento><tpAmb>${tpAmb}</tpAmb><cStat>135</cStat><${tagKey}>${chave}</${tagKey}><tpEvento>${tpEvento}</tpEvento><nSeqEvento>1</nSeqEvento>`
    + `<dhRegEvento>2026-12-11T11:00:00-03:00</dhRegEvento><nProt>${nProt}</nProt></infEvento></retEventoMDFe></procEvento>`;
}

describe('FIX-CODEX-O6 C2: POST "autorizado" sem prova e a consulta seguinte que contradiz', () => {
  it('NFS-e Nacional: POST autorizado + GET 404 → situacao_incerta (nunca erro_envio)', async () => {
    const { adapter, calls } = fakeFocus({
      'POST /v2/nfsen': { json: { status: 'autorizado', ref: REF } },
      [`GET /v2/nfsen/${REF}`]: { status: 404, json: { codigo: 'nao_encontrado', mensagem: 'Nota fiscal não encontrada' } },
    });
    const outcome = await adapter.issue({ ...ctx, emitterCnpj: '11222333000181' }, { type: 'nfse_nacional', reference: REF, document: nfseNacionalEnvelope() as unknown as ProviderDocument }).catch((error: unknown) => error);
    expect(calls).toEqual(['POST /v2/nfsen', `GET /v2/nfsen/${REF}`]);
    expect(outcome).toMatchObject({ status: 'situacao_incerta' });
  });

  it('"referência já processada" + GET 404 → situacao_incerta (a Focus disse que a referência existe)', async () => {
    const { adapter } = fakeFocus({
      'POST /v2/nfsen': { status: 422, json: { codigo: 'already_processed', mensagem: 'Nota já processada' } },
      [`GET /v2/nfsen/${REF}`]: { status: 404, json: { codigo: 'nao_encontrado', mensagem: 'Nota fiscal não encontrada' } },
    });
    const outcome = await adapter.issue({ ...ctx, emitterCnpj: '11222333000181' }, { type: 'nfse_nacional', reference: REF, document: nfseNacionalEnvelope() as unknown as ProviderDocument }).catch((error: unknown) => error);
    expect(outcome).toMatchObject({ status: 'situacao_incerta' });
  });
});

describe('FIX-CODEX-O6 C4: chave de outro emitente ou outra referência não autoriza', () => {
  const ours = key(OUR_CNPJ, '58', 10);
  const theirs = key(OTHER_CNPJ, '58', 10);
  const consult = (chave: string, ref: string) => fakeFocus({
    [`GET /v2/mdfe/${REF}`]: { json: { status: 'autorizado', ref, cnpj_emitente: chave.slice(6, 20), chave: `MDFe${chave}`, caminho_xml: '/arquivos/mdfe.xml' } },
    'GET /arquivos/mdfe.xml': { text: authorizedXml('mdfe', chave, '958260000000001') },
  }).adapter.consult(ctx, { type: 'mdfe', reference: REF });

  it('MDF-e com chave (DV válido) de OUTRO emitente → situacao_incerta, sem chave nem protocolo', async () => {
    const outcome = await consult(theirs, REF);
    expect(outcome.status).toBe('situacao_incerta');
    expect(outcome.accessKey).toBeUndefined();
    expect(outcome.protocol).toBeUndefined();
    expect(outcome.raw.prova).toBeUndefined();
  });

  it('MDF-e do emitente certo com OUTRA referência devolvida → situacao_incerta', async () => {
    const outcome = await consult(ours, 'OUTRAREFERENCIA01');
    expect(outcome.status).toBe('situacao_incerta');
    expect(outcome.accessKey).toBeUndefined();
  });

  it('MDF-e do emitente certo e da referência pedida → autorizada (controle)', async () => {
    const outcome = await consult(ours, REF);
    expect(outcome).toMatchObject({ status: 'autorizada', accessKey: ours, protocol: '958260000000001' });
  });

  it('NF-e com chave de outro emitente → situacao_incerta', async () => {
    const chave = key(OTHER_CNPJ, '55', 3);
    const { adapter } = fakeFocus({
      [`GET /v2/nfe/${REF}`]: { json: { status: 'autorizado', ref: REF, status_sefaz: '100', chave_nfe: `NFe${chave}`, protocolo: '135260000000003', numero: '3', serie: '1' } },
    });
    const outcome = await adapter.consult(ctx, { type: 'nfe', reference: REF });
    expect(outcome.status).toBe('situacao_incerta');
    expect(outcome.accessKey).toBeUndefined();
  });
});

describe('FIX-CODEX-O6 C5 e C6: prova do cancelamento só da nota certa e da fonte prevista', () => {
  const ours = key(OUR_CNPJ, '58', 20);
  const other = key(OUR_CNPJ, '58', 21);

  it('C5: XML de cancelamento de OUTRA nota não prova o cancelamento', async () => {
    const { adapter } = fakeFocus({
      [`GET /v2/mdfe/${REF}`]: { json: { status: 'cancelado', ref: REF, chave: `MDFe${ours}`, caminho_xml_cancelamento: '/arquivos/canc.xml' } },
      'GET /arquivos/canc.xml': { text: eventXml('chMDFe', other, '110111', '958260000000099') },
    });
    const outcome = await adapter.consult(ctx, { type: 'mdfe', reference: REF });
    expect(outcome.status).not.toBe('cancelada');
  });

  it('C5: XML de cancelamento de OUTRO ambiente (tpAmb 1 numa nota de homologação) não prova', async () => {
    const { adapter } = fakeFocus({
      [`GET /v2/mdfe/${REF}`]: { json: { status: 'cancelado', ref: REF, chave: `MDFe${ours}`, caminho_xml_cancelamento: '/arquivos/canc.xml' } },
      'GET /arquivos/canc.xml': { text: eventXml('chMDFe', ours, '110111', '958260000000099', '1') },
    });
    expect((await adapter.consult(ctx, { type: 'mdfe', reference: REF })).status).not.toBe('cancelada');
  });

  it('C5: o XML do evento da nota certa e do ambiente certo prova (controle)', async () => {
    const { adapter } = fakeFocus({
      [`GET /v2/mdfe/${REF}`]: { json: { status: 'cancelado', ref: REF, chave: `MDFe${ours}`, caminho_xml_cancelamento: '/arquivos/canc.xml' } },
      'GET /arquivos/canc.xml': { text: eventXml('chMDFe', ours, '110111', '958260000000099') },
    });
    expect((await adapter.consult(ctx, { type: 'mdfe', reference: REF })).status).toBe('cancelada');
  });

  it('C6: `prova_evento` vindo no JSON da Focus (sem XML) não prova nada → cancelamento pendente', async () => {
    const { adapter } = fakeFocus({
      [`GET /v2/mdfe/${REF}`]: { json: {
        status: 'cancelado', ref: REF, chave: `MDFe${ours}`,
        prova_evento: { tpEvento: '110111', nProt: '958260000000099', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00' },
      } },
    });
    const outcome = await adapter.consult(ctx, { type: 'mdfe', reference: REF });
    expect(outcome.status).toBe('cancelamento_pendente');
    expect(outcome.raw.prova_evento).toBeUndefined();
  });

  it('C6: `prova`/`prova_evento` no JSON da NF-e somem do corpo guardado (só a fonte prevista vale)', async () => {
    const chave = key(OUR_CNPJ, '55', 5);
    const { adapter } = fakeFocus({
      [`GET /v2/nfe/${REF}`]: { json: {
        status: 'cancelado', ref: REF, status_sefaz: '135', chave_nfe: `NFe${chave}`, numero_protocolo: '135260000000005',
        prova_evento: { tpEvento: '110111', nProt: '135269999999999', cStat: '135', dhRegEvento: '2026-12-11T11:00:00-03:00' },
        prova: { chave, nProt: '135269999999999', cStat: '100', tpAmb: '2' },
      } },
    });
    const outcome = await adapter.consult(ctx, { type: 'nfe', reference: REF });
    expect(outcome.raw.prova_evento).toBeUndefined();
    expect(outcome.raw.prova).toBeUndefined();
  });
});

describe('FIX-CODEX-O6 C10: bloco `protocolo` incompleto não impede a prova do XML', () => {
  const chave = key(OUR_CNPJ, '57', 30);

  it('CT-e com `protocolo: {}` e XML autorizado válido → autorizada pelo XML', async () => {
    const { adapter, calls } = fakeFocus({
      [`GET /v2/cte/${REF}`]: { json: { status: 'autorizado', ref: REF, chave: `CTe${chave}`, protocolo: {}, caminho_xml: '/arquivos/cte.xml' } },
      'GET /arquivos/cte.xml': { text: authorizedXml('cte', chave, '135260000000030') },
    });
    const outcome = await adapter.consult(ctx, { type: 'cte', reference: REF });
    expect(calls).toContain('GET /arquivos/cte.xml');
    expect(outcome).toMatchObject({ status: 'autorizada', accessKey: chave, protocol: '135260000000030' });
  });

  it('CT-e com bloco completo e XML completo DIVERGENTES → situacao_incerta e a divergência registrada', async () => {
    const { adapter } = fakeFocus({
      [`GET /v2/cte/${REF}`]: { json: {
        status: 'autorizado', ref: REF, chave: `CTe${chave}`, caminho_xml: '/arquivos/cte.xml',
        protocolo: { chave, protocolo: '135260000000031', status: '100', ambiente: '2', data_recebimento: '2026-12-11T10:00:00-03:00' },
      } },
      'GET /arquivos/cte.xml': { text: authorizedXml('cte', chave, '135260000000030') },
    });
    const outcome = await adapter.consult(ctx, { type: 'cte', reference: REF });
    expect(outcome.status).toBe('situacao_incerta');
    expect(outcome.raw.prova_divergente).toBe(true);
  });

  it('FIX-O12: XML autorizado de OUTRO CT-e do mesmo emitente (chave diferente da do corpo) → situacao_incerta, sem prova', async () => {
    const outra = key(OUR_CNPJ, '57', 31);
    const { adapter } = fakeFocus({
      [`GET /v2/cte/${REF}`]: { json: { status: 'autorizado', ref: REF, chave: `CTe${chave}`, protocolo: {}, caminho_xml: '/arquivos/cte.xml' } },
      'GET /arquivos/cte.xml': { text: authorizedXml('cte', outra, '135260000000032') },
    });
    const outcome = await adapter.consult(ctx, { type: 'cte', reference: REF });
    expect(outcome.status).toBe('situacao_incerta');
    expect(outcome.raw.prova).toBeUndefined();
    expect(outcome.raw.prova_divergente).toBe(true);
    expect(outcome.accessKey).not.toBe(outra);
  });
});

describe('FIX-CODEX-O6 C8: o XML do evento lido na primeira vez é entregue a quem guarda', () => {
  const chave = key(OUR_CNPJ, '58', 40);

  it.each<[string, Record<string, unknown>, string]>([
    ['inclusão de condutor', { xNome: 'Condutor SINTETICO', CPF: '12345678909' }, 'inclusao_condutor'],
  ])('MDF-e %s: registrado com o protocolo e os bytes do XML do evento', async (_label, data, kind) => {
    const xml = eventXml('chMDFe', chave, '110114', '958260000000140');
    const { adapter } = fakeFocus({
      [`POST /v2/mdfe/${REF}/${kind}`]: { json: { status: 'incluido', status_sefaz: '135', caminho_xml: '/arquivos/evento.xml' } },
      [`GET /v2/mdfe/${REF}`]: { json: { status: 'autorizado', ref: REF, chave: `MDFe${chave}` } },
      'GET /arquivos/evento.xml': { text: xml },
    });
    const outcome = await adapter.registerEvent(ctx, { type: 'mdfe' as DocumentKind, reference: REF, kind: kind as never, idempotencyKey: 'evento-SINTETICO-0001', data });
    expect(outcome).toMatchObject({ status: 'registrado', protocol: '958260000000140' });
    expect(outcome.xml).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(outcome.xml!).toString('utf8')).toBe(xml);
  });

  it('XML de evento de OUTRA nota → não registra (situacao_incerta) e não entrega bytes', async () => {
    const { adapter } = fakeFocus({
      [`POST /v2/mdfe/${REF}/inclusao_condutor`]: { json: { status: 'incluido', status_sefaz: '135', caminho_xml: '/arquivos/evento.xml' } },
      [`GET /v2/mdfe/${REF}`]: { json: { status: 'autorizado', ref: REF, chave: `MDFe${chave}` } },
      'GET /arquivos/evento.xml': { text: eventXml('chMDFe', key(OUR_CNPJ, '58', 41), '110114', '958260000000141') },
    });
    const outcome = await adapter.registerEvent(ctx, {
      type: 'mdfe', reference: REF, kind: 'inclusao_condutor', idempotencyKey: 'evento-SINTETICO-0002', data: { xNome: 'Condutor SINTETICO', CPF: '12345678909' },
    });
    expect(outcome.status).toBe('situacao_incerta');
    expect(outcome.xml).toBeUndefined();
  });
});
