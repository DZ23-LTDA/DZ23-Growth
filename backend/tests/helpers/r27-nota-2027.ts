/**
 * R27-B2: documento interno do DZ23 de uma venda de 2027, SINTETICO, com os valores da tabela feita fora do DZ23 (K1,
 * `fixtures/reforma-2027/valores.SINTETICO.json`). Nada é calculado aqui: líquido, ICMS, base, CBS, IBS e o que o cliente paga vêm de lá.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { dz23Documento, type DocSpec } from '../fixtures/dz23-documento-fiscal.js';
import { BACKEND } from './fiscal-cenarios.js';

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do documento no teste
type Tributos = { cbs: number; ibs_uf: number; ibs_mun: number };
export interface LinhaK1 { semImpostoCents: number; dentroCents: number[]; baseCents: number; aliquotasPpm: Tributos; tributoCents: Tributos; ajustados: string[]; pagaCents: number }
interface CasoK1 { linhas: LinhaK1[]; nota?: Array<{ vProdCents: number; vDescCents: number; vFreteCents: number }>; recebido?: { dinheiroCents: number; pixCents: number }; trocoCents?: number; vNFCents?: number; vNFTotCents?: number }

export const K1 = (JSON.parse(readFileSync(join(BACKEND, 'tests', 'fixtures', 'reforma-2027', 'valores.SINTETICO.json'), 'utf8')) as { casos: Record<string, CasoK1> }).casos;

export const VIRADA = { ultimo: '2026-12-31', primeiro: '2027-01-01' } as const;
const CHEIAS: Tributos = { cbs: 104_000, ibs_uf: 500, ibs_mun: 500 };
/** cClassTrib da tabela oficial para cada redução que os casos usam. */
const CLASSES: Readonly<Record<number, string>> = { 0: '000001', 600_000: '200035', 1_000_000: '200003' };

/** O mesmo documento com outra data de fato e de emissão. */
export function comData(doc: Json, data: string): Json {
  doc.dataFato = data;
  doc.identificacao.dhEmi = `${data}T09:00:00-03:00`;
  for (const pagamento of doc.identificacao.pagamentos) pagamento.vencimento = data;
  return doc;
}

export interface Opcoes extends DocSpec {
  data?: string;
  /** Por item: quantidade e, quando o centavo não basta, o unitário com casas decimais. */
  unidades?: Array<{ quantidade: string; unitarioDec?: string }>;
}

/** Venda do regime normal (CRT 3) em 2027, com CBS e IBS cobrados por fora do preço. */
export function venda2027(caso: string, opcoes: Opcoes = {}): Json {
  const { linhas, nota } = K1[caso]!;
  const { data = VIRADA.primeiro, unidades = [], ...spec } = opcoes;
  const doc = dz23Documento({ ...spec, itens: linhas.map(() => ({ quantidade: '1', unitario: 100, pis: false })) }) as Json;
  linhas.forEach((linha, index) => {
    const partes = nota?.[index] ?? { vProdCents: linha.semImpostoCents, vDescCents: 0, vFreteCents: 0 };
    const quantidade = unidades[index]?.quantidade ?? '1';
    const reducao = 1_000_000 - (linha.aliquotasPpm.cbs * 1_000_000) / CHEIAS.cbs;
    const classe = CLASSES[reducao]!;
    const tributo = (tipo: keyof Tributos) => ({
      tipo, cst: classe.slice(0, 3), baseCents: linha.baseCents, aliquotaPpm: linha.aliquotasPpm[tipo], valorCents: linha.tributoCents[tipo], informativo: false, retido: false,
      regra: `${tipo}.SINTETICO@v1`, ...(reducao > 0 ? { detalhe: { aliquotaCheiaPpm: CHEIAS[tipo], reducaoAliquotaPpm: reducao } } : {}),
    });
    Object.assign(doc.itens[index], {
      quantidade, valorUnitarioCents: Math.round(partes.vProdCents / Number(quantidade)), valorBrutoCents: partes.vProdCents, cclasstrib: classe, reforma: { cst: classe.slice(0, 3), cClassTrib: classe },
      rateio: { freteCents: partes.vFreteCents, seguroCents: 0, outrasCents: 0, descontoCents: partes.vDescCents },
      impostos: [
        { tipo: 'icms', cst: '00', baseCents: linha.semImpostoCents, aliquotaPpm: 180_000, valorCents: linha.dentroCents[0], informativo: false, retido: false, regra: 'icms.SINTETICO@v1' },
        tributo('cbs'), tributo('ibs_uf'), tributo('ibs_mun'),
      ],
      totalItemCents: linha.pagaCents,
      ...(unidades[index]?.unitarioDec ? { valorUnitarioDec: unidades[index]!.unitarioDec } : {}),
      ...(linha.ajustados.length > 0 ? { ajusteCentavo: [...linha.ajustados] } : {}),
    });
  });
  const soma = (campo: (linha: LinhaK1) => number) => linhas.reduce((total, linha) => total + campo(linha), 0);
  const aPagarCents = soma((linha) => linha.pagaCents);
  doc.totais = { produtosCents: doc.itens.reduce((total: number, item: Json) => total + item.valorBrutoCents, 0), documentoCents: soma((linha) => linha.semImpostoCents), aPagarCents, retidoCents: 0,
    liquidoEsperadoCents: aPagarCents, impostos: {} };
  doc.operacao.impostos.pisCofins.cst = null;
  doc.tributosExtintos = ['pis', 'cofins'];
  doc.motorCalculo = 'fiscal-engine:v2';
  doc.identificacao.pagamentos = spec.pagamentos ?? [{ forma: 'pix', valorCents: aPagarCents, vencimento: data }];
  return comData(doc, data);
}

/** NFC-e do caso V27: 150,00 em dinheiro e 150,00 no Pix, com troco. */
export function caixa2027(): Json {
  const { recebido, trocoCents } = K1['V27']!;
  const doc = venda2027('V27', { modelo: 'nfce', destinatario: 'nao_identificado',
    pagamentos: [{ forma: 'dinheiro', valorCents: recebido!.dinheiroCents }, { forma: 'pix', valorCents: recebido!.pixCents }] });
  doc.identificacao.trocoCents = trocoCents;
  return doc;
}

/** V32: Simples na guia única (CRT 1) ou MEI (CRT 4), 1.000,00, com a classificação de CBS e IBS na regra de operação. */
export function guiaUnica(crt: '1' | '4', data: string, spec: DocSpec = {}): Json {
  const doc = dz23Documento({ simples: true, itens: [{ quantidade: '1', unitario: 100_000, pis: false }], ...spec }) as Json;
  doc.estabelecimento = { ...doc.estabelecimento, crt, regime: crt === '4' ? 'mei' : 'simples_nacional' };
  doc.itens[0].reforma = { cst: '000', cClassTrib: '000001' };
  if (crt === '4') doc.itens[0].cfop = '5102';
  if (data >= VIRADA.primeiro) doc.motorCalculo = 'fiscal-engine:v2';
  return comData(doc, data);
}
