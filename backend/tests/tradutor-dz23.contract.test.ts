import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FocusProviderAdapter } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/v2/client.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { FOCUS_SIMULATOR_DEFAULT_TOKEN, focusRequiredFieldProblems, startFocusNfeSimulator, type FocusNfeSimulator } from '../scripts/simuladores/focus-nfe-simulador.js';
import { conferir } from '../scripts/simuladores/open-notas/envelope.js';
import { modeloPorRota } from '../scripts/simuladores/open-notas/modelos/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_EMITENTE_SINTETICO, dz23Documento } from './fixtures/dz23-documento-fiscal.js';
import { SINTETICO_CONNECTION_REF } from './helpers/fiscal-issuance-fakes.js';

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
const ROUTE: Record<string, string> = { nfe: 'nfe', nfce: 'nfce', nfse: 'nfse-municipal', nfse_nacional: 'nfse-nacional' };
const cityCtx: FocusTranslationContext = { cityName: async (city) => (city === '3550308' ? 'Sao Paulo' : null), rntrc: null };
let sequence = 0;
const reference = () => `TRAD${String(++sequence).padStart(28, '0')}`;

function documentFor(model: 'nfe' | 'nfce' | 'nfse' | 'nfse_nacional'): Json {
  return model === 'nfce' ? dz23Documento({ modelo: 'nfce', destinatario: 'nao_identificado' }) : dz23Documento({ modelo: model });
}

describe('open_notas_br v2 (simulador endurecido) × tradutor do DZ23', () => {
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: ONB_KEY, cnpj: CNPJ_EMITENTE_SINTETICO }] });
  });
  afterAll(async () => {
    await simulator.close();
  });
  const ctx = (): ProviderContext => ({
    tenantId: 'tenant-SINTETICO-trad', companyId: 'company-SINTETICO-trad', establishmentId: 'estab-SINTETICO', emitterCnpj: CNPJ_EMITENTE_SINTETICO,
    environment: 'simulacao', credential: { apiKey: ONB_KEY, connectionRef: SINTETICO_CONNECTION_REF },
  });

  it.each(['nfe', 'nfce', 'nfse', 'nfse_nacional'] as const)('%s: o documento do DZ23 vai traduzido e é autorizado', async (model) => {
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
    const outcome = await adapter.issue(ctx(), { type: model, reference: reference(), document: documentFor(model) });
    expect(outcome).toMatchObject({ status: 'autorizada', environment: 'simulacao', authority: 'simulador' });
  });

  it.each([
    ['nfe', 'documento.det.0.prod.uCom'], ['nfe', 'documento.det.0.prod.NCM'], ['nfe', 'documento.det.0.imposto.PIS'], ['nfe', 'documento.pag'],
    ['nfe', 'documento.dest'], ['nfe', 'documento.ide.tpNF'], ['nfe', 'documento.transp'], ['nfce', 'documento.ide.indPres'], ['nfse_nacional', 'documento.dCompet'],
    ['nfse_nacional', 'documento.valores.trib.tribMun.tribISSQN'], ['nfse_nacional', 'emitente.regTrib'], ['nfse', 'documento.serv.cServ.xDescServ'],
  ] as const)('%s sem %s: o simulador recusa (obrigatório no leiaute)', (model, path) => {
    const body = translateDz23ToOpenNotasV2(documentFor(model), model) as Json;
    const segments = path.split('.');
    let node: Json = body;
    for (const segment of segments.slice(0, -1)) node = node[segment];
    delete node[segments.at(-1)!];
    const regras = modeloPorRota(ROUTE[model]!)!.conferencias;
    expect(() => conferir(body.documento, regras, body.emitente)).toThrow(expect.objectContaining({ codigo: 'PEDIDO_INVALIDO' }));
  });

  it('NF-e com o modelo trocado no ide: o simulador recusa pela regra do leiaute', () => {
    const body = translateDz23ToOpenNotasV2(documentFor('nfe'), 'nfe') as Json;
    body.documento.ide.mod = '65';
    expect(() => conferir(body.documento, modeloPorRota('nfe')!.conferencias, body.emitente)).toThrow(expect.objectContaining({ codigo: 'REGRA_LEIAUTE' }));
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
