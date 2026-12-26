import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { paraContrato } from '../api/src/fiscal/providers/open-notas/v2/contrato/index.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { conferir, Recusa } from '../scripts/simuladores/open-notas/envelope.js';
import { nfce } from '../scripts/simuladores/open-notas/modelos/nfce.js';
import { nfe } from '../scripts/simuladores/open-notas/modelos/nfe.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { dz23Documento, dz23Referenciado } from './fixtures/dz23-documento-fiscal.js';
import { caixa2027, comData, guiaUnica, K1, venda2027, VIRADA, type Json } from './helpers/r27-nota-2027.js';

import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * R27-B2: o simulador do emissor recusa a nota de 2027 que não fecha, como o `open_notas_br` recusa (NT 2025.002 v1.61: VB01-05/10, W60-05/10,
 * 1041, 1052, 1069; MOC 7.0 Anexo I: I11, YA02, YA03, YA09; NT 2026.005 v1.01, 2.3). Metade dos casos mexe no corpo já traduzido; a outra
 * vai pelo adaptador de verdade, por HTTP. Dados SINTETICOS.
 */
const DISPENSA: ReadonlySet<'pis_cofins_opcional'> = new Set(['pis_cofins_opcional'] as const);
const ETAPA_3 = '2027-04-26';
const REFORMA = { quantidade: '1', unitario: 100_000, icmsPpm: 180_000, reforma: true };

function corpo(doc: Json, semPisCofins = true): Json {
  const envelope = toOpenNotasV2(translateDz23ToOpenNotasV2(doc, doc.modelo, { semPisCofins }) as never, doc.modelo, { reference: 'R'.repeat(32), replaces: null, environment: 'simulacao' });
  return structuredClone(paraContrato(envelope, doc.modelo).corpo) as Json;
}

function recusa(body: Json, pedidos: ReadonlySet<'pis_cofins_opcional'> = DISPENSA): string {
  try {
    conferir(body, (body.itens[0].vItem_cents !== undefined && body.destinatario === undefined ? nfce : nfe).conferencias, pedidos);
  } catch (error) {
    if (error instanceof Recusa) return `${error.codigo} ${JSON.stringify(error.detalhes)}`;
    throw error;
  }
  return 'aceito';
}

describe('o que fecha é aceito', () => {
  it.each(['V02', 'V03', 'V04', 'V05', 'V12'])('%s', (caso) => {
    expect(recusa(corpo(venda2027(caso)))).toBe('aceito');
  });

  it('unitário com 10 casas, NFC-e com troco, CRT 1, MEI, devolução e a nota de 31/12/2026', () => {
    expect(recusa(corpo(venda2027('V02', { unidades: [{ quantidade: '3', unitarioDec: '306.9066666667' }] })))).toBe('aceito');
    expect(recusa(corpo(caixa2027()))).toBe('aceito');
    for (const crt of ['1', '4'] as const) for (const data of [VIRADA.ultimo, VIRADA.primeiro]) expect(recusa(corpo(guiaUnica(crt, data), false)), `${crt} ${data}`).toBe('aceito');
    expect(recusa(corpo(dz23Referenciado('devolucao', { itens: [REFORMA] }) as Json, false))).toBe('aceito');
    expect(recusa(corpo(comData(dz23Documento({ itens: [REFORMA] }) as Json, VIRADA.ultimo), false), new Set())).toBe('aceito');
  });
});

describe('o que não fecha é recusado', () => {
  it.each<[string, string, (body: Json) => void, RegExp]>([
    ['vItem sem CBS e IBS', 'V02', (body) => { body.itens[0].vItem_cents = 92_072; }, /^TOTAL_DIVERGENTE.*1105/u],
    ['vNFTot sem CBS e IBS', 'V02', (body) => { body.total.vNFTot_cents = 92_072; }, /^TOTAL_DIVERGENTE.*vNFTot/u],
    ['vNFTot sem nenhum vItem', 'V02', (body) => { delete body.itens[0].vItem_cents; }, /^TOTAL_DIVERGENTE.*vNFTot/u],
    ['vNF com CBS e IBS dentro', 'V02', (body) => { body.total.vNF_cents = 100_000; }, /^TOTAL_DIVERGENTE.*vNF_cents/u],
    ['pagamento só do vNF', 'V02', (body) => { body.pag.detPag[0].vPag_cents = 92_072; }, /^REGRA_LEIAUTE.*865/u],
    ['pagamento maior sem troco', 'V02', (body) => { body.pag.detPag[0].vPag_cents = 100_001; }, /^REGRA_LEIAUTE.*866/u],
    ['troco sobre o vNF', 'V02', (body) => { body.pag.detPag[0].vPag_cents = 110_000; body.pag.vTroco_cents = 17_928; }, /^REGRA_LEIAUTE.*869/u],
    ['vProd que não é quantidade × unitário', 'V02', (body) => { body.itens[0].vUnCom_cents = 92_071; }, /^REGRA_LEIAUTE.*vProd/u],
    ['unitário em centavos e em decimal', 'V02', (body) => { body.itens[0].vUnCom_dec = '920.72'; }, /^REGRA_LEIAUTE.*vUnCom/u],
    ['CBS com 2 centavos a mais', 'V02', (body) => ajustar(body, 2), /^TRIBUTO_INCONSISTENTE.*vCBS/u],
    ['CBS com redução e 2 centavos a menos', 'V12', (body) => ajustar(body, -2, 1), /^TRIBUTO_INCONSISTENTE.*vCBS/u],
  ])('%s', (_nome, caso, mudar, esperado) => {
    const body = corpo(venda2027(caso));
    mudar(body);
    expect(recusa(body)).toMatch(esperado);
  });

  it('CBS com 1 centavo de ajuste: aceita, com e sem redução', () => {
    for (const [caso, item] of [['V02', 0], ['V12', 1]] as const) {
      const body = corpo(venda2027(caso));
      ajustar(body, 1, item);
      expect(recusa(body), caso).toBe('aceito');
    }
  });

  it('MEI com o grupo IBSCBS e CRT 1 com valores de CBS e IBS (NT 2026.005, 2.3)', () => {
    const mei = corpo(guiaUnica('4', VIRADA.primeiro), false);
    mei.itens[0].IBSCBS = { CST: '000', cClassTrib: '000001' };
    expect(recusa(mei)).toMatch(/^REGRA_LEIAUTE.*NT 2026\.005/u);
    const simples = corpo(venda2027('V02'));
    simples.emitente.crt = '1';
    expect(recusa(simples)).toMatch(/^REGRA_LEIAUTE.*NT 2026\.005/u);
  });

  it('devolução: só tPag 90, com valor zero', () => {
    const body = corpo(dz23Referenciado('devolucao', { itens: [REFORMA] }) as Json, false);
    body.pag.detPag[0].tPag = '01';
    expect(recusa(body)).toMatch(/^REGRA_LEIAUTE.*871/u);
    body.pag.detPag[0] = { ...body.pag.detPag[0], tPag: '90', vPag_cents: 1 };
    expect(recusa(body)).toMatch(/^REGRA_LEIAUTE.*904/u);
  });

  it('26/04/2027: grupo IBSCBS sem vItem e sem vNFTot é recusado (1137 e 1004); na véspera, não', () => {
    for (const [data, esperado] of [['2027-04-25', /^aceito$/u], [ETAPA_3, /^REGRA_LEIAUTE.*1137.*1004/u]] as const) {
      const body = corpo(comData(venda2027('V02'), data));
      delete body.itens[0].vItem_cents;
      delete body.total.vNFTot_cents;
      body.pag.detPag[0].vPag_cents = 92_072;
      expect(recusa(body), data).toMatch(esperado);
    }
    expect(recusa(corpo(guiaUnica('1', ETAPA_3), false)), 'CRT 1 só com CST e cClassTrib').toMatch(/^REGRA_LEIAUTE.*1004/u);
  });

  it('NF-e sem PIS e COFINS: só com a dispensa ligada e só desde 01/01/2027', () => {
    expect(recusa(corpo(venda2027('V02')), new Set())).toMatch(/^REGRA_LEIAUTE.*745.*748/u);
    const antes = corpo(comData(dz23Documento({ itens: [REFORMA] }) as Json, VIRADA.ultimo), false);
    delete antes.itens[0].PIS;
    delete antes.itens[0].COFINS;
    antes.total.vPIS_cents = 0;
    antes.total.vCOFINS_cents = 0;
    expect(recusa(antes)).toMatch(/^REGRA_LEIAUTE.*745.*748/u);
  });
});

/** Muda a CBS de um item em `centavos`, com todos os totais acompanhando: só o valor do tributo fica fora da conta. */
function ajustar(body: Json, centavos: number, item = 0): void {
  body.itens[item].IBSCBS.gIBSCBS.gCBS.vCBS_cents += centavos;
  body.itens[item].vItem_cents += centavos;
  body.total.IBSCBSTot.gCBS.vCBS_cents += centavos;
  body.total.vNFTot_cents += centavos;
  body.pag.detPag[0].vPag_cents += centavos;
}

describe('pelo adaptador, por HTTP', () => {
  const CNPJ = (dz23Documento() as Json).identificacao.emitente.cnpj as string;
  const DECLARA = 'onb-SINTETICO-r27-b2-declara';
  const NAO_DECLARA = 'onb-SINTETICO-r27-b2-nao-declara';
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: NAO_DECLARA, cnpj: CNPJ }, { apiKey: DECLARA, cnpj: CNPJ, pedidosEmAberto: ['pis_cofins_opcional'] }] });
  });
  afterAll(async () => { await simulator.close(); });

  let seq = 0;
  async function emitir(doc: Json, apiKey: string, baseUrl = simulator.url) {
    const client = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl });
    const context: ProviderContext = { tenantId: 't-SINTETICO', companyId: 'c-SINTETICO', establishmentId: 'e-SINTETICO', emitterCnpj: CNPJ, environment: 'simulacao',
      credential: { apiKey, baseUrl, connectionRef: 'conexao-SINTETICO' } };
    const before = simulator.requests.length;
    const result = await client.issue(context, { type: doc.modelo, reference: `R27B2SINTETICO${String(++seq).padStart(18, '0')}`, document: doc as never }).catch((error: unknown) => error as Error);
    return { result: result as Json, pedidos: simulator.requests.slice(before).map((request) => `${request.method} ${request.path}`) };
  }

  it('NF-e do regime normal: autorizada quando o emissor declara; sem a declaração, recusada sem enviar', async () => {
    const sim = await emitir(venda2027('V12'), DECLARA);
    expect(sim.result.status, JSON.stringify(sim.result)).toBe('autorizada');
    expect(sim.pedidos).toEqual(['GET /v2/capacidades', 'POST /v2/nfe/documentos']);
    const nao = await emitir(venda2027('V12'), NAO_DECLARA);
    expect(nao.result).toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', field: 'tributosExtintos' });
    expect(nao.pedidos).toEqual(['GET /v2/capacidades']);
  });

  it('NFC-e, Simples, MEI e a nota de 2026 não dependem da declaração nem perguntam', async () => {
    for (const doc of [caixa2027(), guiaUnica('1', VIRADA.primeiro), guiaUnica('4', VIRADA.primeiro), comData(dz23Documento() as Json, VIRADA.ultimo)]) {
      const { result, pedidos } = await emitir(doc, NAO_DECLARA);
      expect(result.status, JSON.stringify(result)).toBe('autorizada');
      expect(pedidos).toEqual([`POST /v2/${doc.modelo}/documentos`]);
    }
  });

  it('o emissor não responde as capacidades: nada foi enviado, e a nota não fica incerta', async () => {
    const { result, pedidos } = await emitir(venda2027('V02'), DECLARA, 'http://127.0.0.1:1');
    expect(result).toMatchObject({ code: 'FISCAL_PROVIDER_UNREACHABLE', message: expect.stringContaining('Nada foi enviado') as string });
    expect(pedidos).toEqual([]);
  });

  it('o total que o cliente paga na tabela da K1 é o que chega ao emissor', async () => {
    await emitir(venda2027('V05'), DECLARA);
    const body = simulator.requests.at(-1)!.body as Json;
    expect(body.total.vNFTot_cents).toBe(K1['V05']!.linhas[0]!.pagaCents);
  });
});
