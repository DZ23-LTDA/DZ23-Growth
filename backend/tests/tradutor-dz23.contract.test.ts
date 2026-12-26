import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FocusProviderAdapter } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/v2/client.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { FOCUS_SIMULATOR_DEFAULT_TOKEN, focusRequiredFieldProblems, startFocusNfeSimulator, type FocusNfeSimulator } from '../scripts/simuladores/focus-nfe-simulador.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_EMITENTE_SINTETICO, dz23Documento } from './fixtures/dz23-documento-fiscal.js';
import { SINTETICO_CONNECTION_REF } from './helpers/fiscal-issuance-fakes.js';
import { configFiscal, corpoPublico, semCampo, simuladorConfere } from './helpers/open-notas-contrato.js';

import type { FocusTranslationContext } from '../api/src/fiscal/providers/focus/focus-envelope.js';
import type { DocumentKind, ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * Contrato do tradutor `dz23-documento-fiscal/1` contra os simuladores ENDURECIDOS (o lado do emissor, implementado à
 * parte): o open_notas_br (4680) recusa o pedido v2 sem os campos obrigatórios do leiaute de NF-e/NFC-e (MOC 7.0 Anexo I)
 * e da DPS (XSD v1.02); a Focus (4670) recusa o corpo sem os obrigatórios da documentação dela. O adaptador REAL com o
 * documento do DZ23 é autorizado; um corpo "quase certo" é recusado — o teste pega tradutor errado. Dados SINTETICOS.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do corpo traduzido no teste
const ONB_KEY = 'onb-SINTETICO-chave-tradutor-contrato';
const cityCtx: FocusTranslationContext = { cityName: async (city) => (city === '3550308' ? 'Sao Paulo' : null), rntrc: null };
let sequence = 0;
const reference = () => `TRAD${String(++sequence).padStart(28, '0')}`;

/** Venda do caixa, sem frete: com frete a NFC-e só sai como entrega a domicílio (MOC 7.0, Anexo I, X02-10). */
const caixa = (pagamentos?: Array<{ forma: string; valorCents: number; vencimento: string }>): Json =>
  dz23Documento({ modelo: 'nfce', destinatario: 'nao_identificado', itens: [{ quantidade: '2', unitario: 5_000, icmsPpm: 180_000 }], ...(pagamentos ? { pagamentos } : {}) });

function documentFor(model: 'nfe' | 'nfce' | 'nfse' | 'nfse_nacional'): Json {
  return model === 'nfce' ? caixa() : dz23Documento({ modelo: model });
}

/** R27-B0: a NFS-e que o emissor consegue fazer — Simples Nacional, sem PIS/COFINS na nota (não há campo para eles no contrato). */
const nfseDoSimples = () => dz23Documento({ modelo: 'nfse_nacional', simples: true, itens: [{ quantidade: '1', unitario: 150_000, pis: false, servico: { lc116: '0107', nbs: '115021000', issPpm: 20_000 } }] });

/** Corpo público do documento do DZ23, pelo código do produto. */
function publico(model: 'nfe' | 'nfce' | 'nfse_nacional'): Json {
  const document = translateDz23ToOpenNotasV2(model === 'nfse_nacional' ? nfseDoSimples() : documentFor(model), model);
  return corpoPublico(toOpenNotasV2(document, model, { reference: reference(), replaces: null, environment: 'simulacao' }), model, { configFiscal: configFiscal('3550308', true) });
}

describe('open_notas_br v2 (simulador endurecido) × tradutor do DZ23', () => {
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: ONB_KEY, cnpj: CNPJ_EMITENTE_SINTETICO, configFiscal: [{ municipio_ibge: '3550308', codigo_tributacao_nacional: '010701', aliquota_iss: '0.0200', simples_nacional: true, regime_tributario: 1 }] }] });
  });
  afterAll(async () => {
    await simulator.close();
  });
  const ctx = (): ProviderContext => ({
    tenantId: 'tenant-SINTETICO-trad', companyId: 'company-SINTETICO-trad', establishmentId: 'estab-SINTETICO', emitterCnpj: CNPJ_EMITENTE_SINTETICO,
    environment: 'simulacao', credential: { apiKey: ONB_KEY, connectionRef: SINTETICO_CONNECTION_REF },
  });

  it.each(['nfe', 'nfce', 'nfse_nacional'] as const)('%s: o documento do DZ23 vai traduzido e é autorizado', async (model) => {
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
    const outcome = await adapter.issue(ctx(), { type: model, reference: reference(), document: model === 'nfse_nacional' ? nfseDoSimples() : documentFor(model) });
    expect(outcome).toMatchObject({ status: 'autorizada', environment: 'simulacao', authority: 'simulador' });
  });

  it('R27-B0: NFS-e municipal (sem motor) e NFS-e Nacional com PIS/COFINS (sem campo no contrato) são recusadas antes de sair, com o motivo', async () => {
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
    const emitidas = () => simulator.requests.filter((request) => request.method === 'POST').length;
    const before = emitidas();
    await expect(adapter.issue(ctx(), { type: 'nfse', reference: reference(), document: documentFor('nfse') })).rejects.toMatchObject({ providerCode: 'MODELO_SEM_MOTOR' });
    await expect(adapter.issue(ctx(), { type: 'nfse_nacional', reference: reference(), document: documentFor('nfse_nacional') }))
      .rejects.toMatchObject({ providerCode: 'PEDIDO_INVALIDO', details: expect.arrayContaining([expect.objectContaining({ campo: 'documento.valores.trib.tribFed' })]) });
    expect(emitidas()).toBe(before);
  });

  it.each([
    // R27-B0: os caminhos são os do contrato publicado (antes, os do envelope interno do DZ23).
    ['nfe', 'itens.0.uCom'], ['nfe', 'itens.0.NCM'], ['nfe', 'itens.0.ICMS'], ['nfe', 'destinatario'], ['nfe', 'total'],
    ['nfe', 'emitente.ie'], ['nfce', 'itens.0.CFOP'], ['nfse_nacional', 'valor'], ['nfse_nacional', 'descricao'], ['nfse_nacional', 'referencia'],
  ] as const)('%s sem %s: o simulador recusa (obrigatório no contrato ou no leiaute)', (model, path) => {
    const body = publico(model);
    expect(() => simuladorConfere(body, model)).not.toThrow();
    expect(() => simuladorConfere(semCampo(body, path), model)).toThrow();
  });

  it('NFC-e: fiado e crediário vão como crédito da loja (05); forma sem código próprio é recusada antes de sair, com o motivo (MOC 7.0, Anexo I, YA02-50)', () => {
    const pago = (forma: string) => [{ forma, valorCents: 10_000, vencimento: '2026-12-10' }];
    const traduzida = (doc: Json, model: 'nfe' | 'nfce') => (translateDz23ToOpenNotasV2(doc, model) as Json).documento.pag.detPag as Json[];
    expect(traduzida(caixa(pago('a_combinar')), 'nfce')).toEqual([expect.objectContaining({ tPag: '05', vPag_cents: 10_000 })]);
    expect(traduzida(caixa(pago('a_combinar')), 'nfce')[0]).not.toHaveProperty('xPag');
    expect(() => translateDz23ToOpenNotasV2(caixa(pago('outro')), 'nfce')).toThrow(expect.objectContaining({ field: 'identificacao.pagamentos[0].forma', message: expect.stringMatching(/NFC-e.*vale, voucher ou link/u) as string }));
    // A NF-e continua como estava: a regra é só do modelo 65.
    const nfe = dz23Documento({ itens: [{ quantidade: '2', unitario: 5_000, icmsPpm: 180_000 }], pagamentos: pago('outro') }) as Json;
    expect(traduzida(nfe, 'nfe')).toEqual([expect.objectContaining({ tPag: '99', xPag: 'Outros' })]);
  });

  it('NF-e com o modelo trocado no ide: recusada antes de sair (no contrato publicado o modelo é a rota, não um campo)', () => {
    const body = translateDz23ToOpenNotasV2(documentFor('nfe'), 'nfe') as Json;
    body.documento.ide.mod = '65';
    expect(() => corpoPublico(toOpenNotasV2(body, 'nfe', { reference: reference(), replaces: null, environment: 'simulacao' }), 'nfe')).toThrow(expect.objectContaining({ providerCode: 'PEDIDO_INVALIDO' }));
  });
});

describe('Focus NFe (simulador endurecido) × tradutor do DZ23', () => {
  let simulator: FocusNfeSimulator;
  beforeAll(async () => {
    simulator = await startFocusNfeSimulator();
  });
  afterAll(async () => {
    await simulator.close();
  });
  const adapter = () => new FocusProviderAdapter({ simulatorUrl: simulator.url, nodeEnv: 'test', cityNames: { nameOf: async (_scope, city) => cityCtx.cityName(city) } });
  const ctx = (): ProviderContext => ({
    tenantId: 'tenant-SINTETICO-trad', companyId: 'company-SINTETICO-trad', establishmentId: 'estab-SINTETICO', emitterCnpj: CNPJ_EMITENTE_SINTETICO,
    environment: 'simulacao', credential: { apiKey: FOCUS_SIMULATOR_DEFAULT_TOKEN },
  });

  it.each(['nfe', 'nfce', 'nfse'] as const)('%s: o documento do DZ23 vai traduzido e é autorizado', async (model) => {
    const focus = adapter();
    const ref = `TRADFOCUS${model}${++sequence}`;
    let outcome = await focus.issue(ctx(), { type: model, reference: ref, document: documentFor(model) });
    if (outcome.status === 'processando') outcome = await focus.consult(ctx(), { type: model, reference: ref });
    expect(outcome).toMatchObject({ status: 'autorizada', environment: 'simulacao', authority: 'simulador' });
  });

  it('NFS-e Nacional pela Focus: nada sai (a Focus exige o número da DPS)', async () => {
    const before = simulator.requests.length;
    await expect(adapter().issue(ctx(), { type: 'nfse_nacional', reference: `TRADFOCUSNACIONAL${++sequence}`, document: documentFor('nfse_nacional') }))
      .rejects.toMatchObject({ code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE' });
    expect(simulator.requests.length).toBe(before);
  });

  it.each([
    ['nfe', 'items'], ['nfe', 'natureza_operacao'], ['nfe', 'formas_pagamento'], ['nfe', 'cnpj_destinatario'], ['nfce', 'presenca_comprador'],
    ['nfce', 'modalidade_frete'], ['nfse', 'tomador'], ['nfse', 'servico'], ['nfse', 'optante_simples_nacional'],
  ] as const)('%s sem %s: o simulador recusa (obrigatório na documentação da Focus)', async (model, field) => {
    const body = await translateDz23ToFocus(documentFor(model), model as DocumentKind, cityCtx) as Json;
    expect(focusRequiredFieldProblems(model, body)).toEqual([]);
    delete body[field];
    expect(focusRequiredFieldProblems(model, body)).toEqual(expect.arrayContaining([expect.objectContaining({ campo: expect.stringContaining(field) })]));
  });

  it('item de NF-e sem unidade ou sem CFOP: o simulador recusa', async () => {
    const body = await translateDz23ToFocus(documentFor('nfe'), 'nfe', cityCtx) as Json;
    delete body.items[0].unidade_comercial;
    delete body.items[1].cfop;
    expect(focusRequiredFieldProblems('nfe', body).map((problem) => problem.campo)).toEqual(['items[0].unidade_comercial', 'items[1].cfop']);
  });
});
