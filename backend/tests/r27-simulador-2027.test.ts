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
/** As alíquotas de teste de 2026 valem até este dia. */
const ULTIMO_DE_2026 = '2026-12-31';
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
    expect(recusa(corpo(dz23Referenciado('devolucao', { cfop: '1202', itens: [REFORMA] }) as Json, false))).toBe('aceito');
    expect(recusa(corpo(comData(dz23Documento({ itens: [REFORMA] }) as Json, ULTIMO_DE_2026), false), new Set())).toBe('aceito');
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
    const body = corpo(dz23Referenciado('devolucao', { cfop: '1202', itens: [REFORMA] }) as Json, false);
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
    const simples = corpo(guiaUnica('1', ETAPA_3), false);
    expect(recusa(simples), 'CRT 1 só com CST e cClassTrib').toBe('aceito');
    delete simples.itens[0].vItem_cents;
    delete simples.total.vNFTot_cents;
    expect(recusa(simples), 'a mesma nota sem os totais').toMatch(/^REGRA_LEIAUTE.*1004/u);
  });

  it('NF-e sem PIS e COFINS: só com a dispensa ligada e só desde 01/01/2027', () => {
    expect(recusa(corpo(venda2027('V02')), new Set())).toMatch(/^REGRA_LEIAUTE.*745.*748/u);
    const antes = corpo(comData(dz23Documento({ itens: [REFORMA] }) as Json, ULTIMO_DE_2026), false);
    delete antes.itens[0].PIS;
    delete antes.itens[0].COFINS;
    antes.total.vPIS_cents = 0;
    antes.total.vCOFINS_cents = 0;
    expect(recusa(antes)).toMatch(/^REGRA_LEIAUTE.*745.*748/u);
  });
});

/** Os corpos que o emissor recusa (`app/contrato_v2/regras.py` e `regras_rtc.py`) e o simulador aceitava. */
describe('operação, destinatário e classificação: o que o emissor recusa', () => {
  const nota = () => corpo(venda2027('V01'));
  const caixa = () => corpo(caixa2027());
  it.each<[string, () => Json, (body: Json) => void, RegExp]>([
    ['CFOP interestadual em venda interna', nota, (body) => { body.itens[0].CFOP = '6102'; }, /^REGRA_LEIAUTE.*732/u],
    ['CFOP interno em venda interestadual', nota, (body) => { body.idDest = '2'; body.destinatario.uf = 'RJ'; }, /^REGRA_LEIAUTE.*733/u],
    ['CFOP do exterior em venda interna', nota, (body) => { body.itens[0].CFOP = '7102'; }, /^REGRA_LEIAUTE.*731/u],
    ['CFOP de entrada em nota de saída', nota, (body) => { body.itens[0].CFOP = '1102'; }, /^REGRA_LEIAUTE.*518/u],
    ['CFOP de saída em nota de entrada', nota, (body) => { body.tpNF = '0'; }, /^REGRA_LEIAUTE.*519/u],
    ['idDest 2 na mesma UF', nota, (body) => { body.idDest = '2'; body.itens[0].CFOP = '6102'; }, /^REGRA_LEIAUTE.*772/u],
    ['idDest 1 com outra UF', nota, (body) => { body.destinatario.uf = 'RJ'; }, /^REGRA_LEIAUTE.*773/u],
    ['contribuinte sem inscrição estadual', nota, (body) => { delete body.destinatario.IE; }, /^REGRA_LEIAUTE.*728/u],
    ['não contribuinte que não é consumidor final', nota, (body) => { body.destinatario.indIEDest = '9'; delete body.destinatario.IE; }, /^REGRA_LEIAUTE.*696/u],
    ['isento de inscrição com a inscrição', nota, (body) => { body.destinatario.indIEDest = '2'; }, /^REGRA_LEIAUTE.*791/u],
    ['total do IBS do município', nota, (body) => { body.total.IBSCBSTot.gIBS.gIBSMun.vIBSMun_cents += 7; }, /^TOTAL_DIVERGENTE.*vIBSMun/u],
    ['alíquota da CBS que não é a do ano', nota, (body) => { body.itens[0].IBSCBS.gIBSCBS.gCBS.pCBS_ppm = 87_000; }, /^REGRA_LEIAUTE.*1037/u],
    ['alíquota do IBS do estado', nota, (body) => { body.itens[0].IBSCBS.gIBSCBS.gIBSUF.pIBSUF_ppm = 1_000; }, /^REGRA_LEIAUTE.*1026/u],
    ['alíquota do IBS do município', nota, (body) => { body.itens[0].IBSCBS.gIBSCBS.gIBSMun.pIBSMun_ppm = 0; }, /^REGRA_LEIAUTE.*1036/u],
    ['CST que não é o do cClassTrib', nota, (body) => { body.itens[0].IBSCBS.cClassTrib = '200003'; }, /^REGRA_LEIAUTE.*1024/u],
    ['ICMS sem a origem', nota, (body) => { delete body.itens[0].ICMS.orig; }, /^REGRA_LEIAUTE.*966/u],
    ['NFC-e: Pix sem o grupo card', caixa, (body) => { for (const pagamento of body.pag.detPag) delete pagamento.card; }, /^REGRA_LEIAUTE.*391/u],
    ['NFC-e: CFOP 6102', caixa, (body) => { body.itens[0].CFOP = '6102'; }, /^REGRA_LEIAUTE.*382/u],
    ['NFC-e: frete sem entrega', caixa, (body) => { body.transp = { modFrete: '0' }; }, /^REGRA_LEIAUTE.*753/u],
    ['NFC-e: idDest 2', caixa, (body) => { body.idDest = '2'; }, /^REGRA_LEIAUTE.*707/u],
    ['NFC-e: CST 10', caixa, (body) => { body.itens[0].ICMS.CST = '10'; }, /^REGRA_LEIAUTE.*766/u],
    ['NFC-e: pagamento 99', caixa, (body) => { body.pag.detPag[0].tPag = '99'; }, /^REGRA_LEIAUTE.*436/u],
  ])('%s', (_nome, montar, mudar, esperado) => {
    const body = montar();
    expect(recusa(body), 'antes da mudança').toBe('aceito');
    mudar(body);
    expect(recusa(body)).toMatch(esperado);
  });

  it.each([['exportação', (body: ReturnType<typeof nota>) => { body.idDest = '3'; }], ['nota de entrada', (body: ReturnType<typeof nota>) => { body.tpNF = '0'; }]])('%s para não contribuinte que não é consumidor final: a regra 696 não vale', (_nome, mudar) => {
    const body = nota();
    Object.assign(body, { indFinal: '0' });
    body.destinatario.indIEDest = '9';
    delete body.destinatario.IE;
    expect(recusa(structuredClone(body))).toMatch(/696/u);
    mudar(body);
    expect(recusa(body)).not.toMatch(/696/u);
  });

  it('devolução de nota de 2026 em janeiro de 2027 leva as alíquotas de 2026: aceita (exceção 2 das regras), e a venda não', () => {
    const body = nota();
    const { gIBSCBS } = body.itens[0].IBSCBS;
    gIBSCBS.gIBSUF.pIBSUF_ppm = 1_000;
    gIBSCBS.gIBSMun.pIBSMun_ppm = 0;
    gIBSCBS.gCBS.pCBS_ppm = 9_000;
    expect(recusa(body)).toMatch(/1026.*1036.*1037/u);
    body.finNFe = '4';
    expect(recusa(body)).not.toMatch(/1026|1036|1037/u);
  });

  it('MEI não informa a origem, e 31/12/2026 usa as alíquotas daquele ano', () => {
    const mei = corpo(guiaUnica('4', VIRADA.primeiro), false);
    delete mei.itens[0].ICMS.orig;
    expect(recusa(mei)).toBe('aceito');
    const antes = corpo(comData(dz23Documento({ itens: [REFORMA] }) as Json, ULTIMO_DE_2026), false);
    expect(recusa(antes)).toBe('aceito');
    antes.itens[0].IBSCBS.gIBSCBS.gCBS.pCBS_ppm = 104_000;
    expect(recusa(antes)).toMatch(/^REGRA_LEIAUTE.*1037/u);
  });
});

describe('vItem: a soma inteira da VB01-10', () => {
  it.each<[string, (item: Json) => void, number]>([
    ['ICMS desonerado que abate', (item) => { Object.assign(item.ICMS, { vICMSDeson_cents: 1_000, indDeduzDeson: '1' }); }, -1_000],
    ['ICMS desonerado que não abate', (item) => { Object.assign(item.ICMS, { vICMSDeson_cents: 1_000, indDeduzDeson: '0' }); }, 0],
    ['ICMS monofásico com retenção', (item) => { item.ICMS.vICMSMonoReten_cents = 300; }, 300],
    ['Imposto de Importação', (item) => { item.II = { vBC_cents: 0, vDespAdu_cents: 0, vII_cents: 400, vIOF_cents: 0 }; }, 400],
    ['IPI devolvido', (item) => { item.impostoDevol = { pDevol_ppm: 1_000_000, IPI: { vIPIDevol_cents: 500 } }; }, 500],
    ['PIS-ST que soma', (item) => { item.PISST = { vPIS_cents: 60, indSomaPISST: '1' }; }, 60],
    ['COFINS-ST que não soma', (item) => { item.COFINSST = { vCOFINS_cents: 60, indSomaCOFINSST: '0' }; }, 0],
    ['Imposto Seletivo', (item) => { item.IS = { vIS_cents: 700 }; }, 700],
    ['CBS e IBS monofásicos', (item) => { item.IBSCBS.gIBSCBSMono = { vTotIBSMonoItem_cents: 20, vTotCBSMonoItem_cents: 80 }; }, 100],
    ['FCP próprio, que já está no preço', (item) => { item.ICMS.vFCP_cents = 900; }, 0],
  ])('%s', (_nome, mudar, diferenca) => {
    const body = corpo(venda2027('V01'));
    mudar(body.itens[0]);
    body.itens[0].vItem_cents = 1;
    expect(recusa(body)).toContain(`"esperado":${108_610 + diferenca},"recebido":1}`);
  });

  it('importação: desde 2027 vale o vItem informado; em 2026 a soma é conferida', () => {
    for (const [data, esperado] of [[VIRADA.primeiro, /^(?!.*1105)/u], [VIRADA.ultimo, /1105/u]] as const) {
      const body = corpo(venda2027('V01'));
      Object.assign(body, { dhEmi: `${data}T09:00:00-03:00`, tpNF: '0', idDest: '3' });
      Object.assign(body.destinatario, { idEstrangeiro: 'SINTETICO1', cPais: '2496', xPais: 'ESTADOS UNIDOS', uf: 'EX', codigo_municipio: '9999999', indIEDest: '9' });
      delete body.destinatario.IE;
      delete body.itens[0].IBSCBS.gIBSCBS;
      delete body.total.IBSCBSTot;
      body.itens[0].CFOP = '3102';
      Object.assign(body.itens[0], { PIS: { CST: '07' }, COFINS: { CST: '07' } });
      body.itens[0].vItem_cents = 150_000;
      body.total.vNFTot_cents = 150_000;
      body.pag.detPag[0].vPag_cents = 150_000;
      expect(recusa(body), data).toMatch(esperado);
    }
  });
});

describe('pagamento e entrada malformada', () => {
  it('sem pagamento (90) ao lado de outro meio não dispensa o total; posterior (91) dispensa', () => {
    const body = corpo(venda2027('V01'));
    body.pag.detPag = [{ tPag: '90', vPag_cents: 0 }, { tPag: '01', vPag_cents: 50_000 }];
    expect(recusa(body)).toMatch(/^REGRA_LEIAUTE.*865/u);
    body.pag.detPag = [{ tPag: '91', vPag_cents: 50_000 }];
    expect(recusa(body)).toBe('aceito');
    body.pag.vTroco_cents = 10;
    expect(recusa(body), 'o emissor confere o troco informado também aqui').toMatch(/^REGRA_LEIAUTE.*869/u);
  });

  it.each([['qCom_dec', '1,5'], ['qCom_dec', undefined], ['vUnCom_dec', 'mil']])('%s = %s é recusa, não erro interno', (campo, valor) => {
    const body = corpo(venda2027('V01'));
    if (campo === 'vUnCom_dec') delete body.itens[0].vUnCom_cents;
    body.itens[0][campo!] = valor;
    expect(recusa(body)).toMatch(/^REGRA_LEIAUTE.*fora do formato/u);
  });
});

describe('a base da CBS e do IBS é conferida antes de enviar', () => {
  const traduzir = (doc: Json) => () => translateDz23ToOpenNotasV2(doc as never, doc.modelo, { semPisCofins: true });
  const comBase = (doc: Json, baseCents: number) => {
    for (const linha of doc.itens[0].impostos) {
      if (linha.tipo === 'icms') continue;
      linha.baseCents = baseCents;
      linha.valorCents = Math.round((baseCents * linha.aliquotaPpm) / 1_000_000);
    }
    return doc;
  };

  it('ICMS deixado dentro da base, ou 1 centavo de diferença: recusa com os dois valores', () => {
    expect(traduzir(comBase(venda2027('V01'), 82_000))).not.toThrow();
    expect(traduzir(comBase(venda2027('V01'), 100_000))).toThrow(/base.*1\.000,00.*820,00/u);
    expect(traduzir(comBase(venda2027('V01'), 82_001))).toThrow(/base.*820,01.*820,00/u);
  });

  it('desconto e frete entram na conta; 2026 e a devolução, que copia a base da original, seguem como estavam', () => {
    for (const caso of Object.keys(K1).filter((nome) => K1[nome]!.linhas?.every((linha) => [104_000, 41_600, 0].includes(linha.aliquotasPpm.cbs) && linha.dentroCents.length === 1))) {
      expect(traduzir(venda2027(caso)), caso).not.toThrow();
    }
    expect(traduzir(comBase(comData(dz23Documento({ itens: [REFORMA] }) as Json, VIRADA.ultimo), 100_000))).not.toThrow();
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
