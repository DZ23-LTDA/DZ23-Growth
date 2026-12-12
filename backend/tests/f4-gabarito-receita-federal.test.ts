import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { calculateIbsCbs, ReformTaxError } from '../api/src/fiscal/tax-engine/ibs-cbs.js';
import { BACKEND, KNOWN_AT, loadRules, officialClassification, syncResolver } from './helpers/reforma-fixtures.js';

import type { BaseExcludedTaxKind, IbsCbsItemInput, IbsCbsResult, ReformContext } from '../api/src/fiscal/tax-engine/ibs-cbs.js';
import type { TaxDocumentType } from '../api/src/fiscal/tax-rules/index.js';

/*
 * F4-RFB-GABARITO: os casos de teste de 2026 das calculadoras oficiais da Receita Federal (Reforma Tributária, CBS/IBS,
 * regime regular) rodados no motor do DZ23 e comparados centavo a centavo. O gabarito (`tests/fixtures/rfb-gabarito-2026.json`)
 * traz a origem (repositório, versão e commit), o que entrou, o que ficou fora e por quê. Nenhum valor esperado foi
 * ajustado: o que não cabe no DZ23 vai para `excluidos` com o motivo. Alíquotas: as regras carregadas do catálogo
 * (`data/regras-fiscais/reforma.json`); cClassTrib e CST: as tabelas oficiais do repositório.
 */

type Modelo = Extract<TaxDocumentType, 'nfe' | 'nfse'>;

interface ItemGabarito {
  id: string;
  cst: string;
  cClassTrib: string;
  ncm: string | null;
  nbs: string | null;
  valorCentavos: number;
  freteCentavos?: number;
  seguroCentavos?: number;
  outrasCentavos?: number;
  descontoCentavos?: number;
  tributosExcluidosCentavos?: Partial<Record<BaseExcludedTaxKind, number>>;
}

interface TributoEsperado {
  aliquotaPpm?: number;
  reducaoPpm?: number;
  aliquotaEfetivaPpm?: number;
  valorCentavos?: number;
}

interface ItemEsperado {
  baseCentavos?: number;
  cbs?: TributoEsperado;
  ibsUf?: TributoEsperado;
  ibsMun?: TributoEsperado;
  ibsCentavos?: number;
}

interface TotaisEsperados {
  baseCentavos?: number;
  cbsCentavos?: number;
  ibsUfCentavos?: number;
  ibsMunCentavos?: number;
  ibsCentavos?: number;
}

interface CasoGabarito {
  id: string;
  fonte: string[];
  descricao: string;
  mapeamento?: string;
  contexto: { dataFato: string; modelo: Modelo; uf: string; municipioIbge: string };
  itens: ItemGabarito[];
  esperado: { recusa: true } | { itens: ItemEsperado[]; totais?: TotaisEsperados };
}

interface ReducaoGabarito {
  cst: string;
  cClassTrib: string;
  ncm: string | null;
  nbs: string | null;
  pRedAliqCbsPpm: number;
  pRedAliqIbsUfPpm: number;
  pRedAliqIbsMunPpm: number;
  /** Modelo em que a cClassTrib vale (indicador da tabela oficial) e, quando o DZ23 não calcula, o código da recusa. */
  motor: { modelo: Modelo; recusa?: string };
}

interface Gabarito {
  origem: { repositorio: string; versao: string; commit: string; dataCommit: string; copiadoEm: string; fontesGuardadas: string; aviso: string };
  inventario: { casosDeCalculo: { existentes: number; incluidos: number; excluidos: number }; reducoesPorCClassTrib: { existentes: number; incluidas: number } };
  casos: CasoGabarito[];
  reducoes: ReducaoGabarito[];
  excluidos: Array<{ id: string; fonte: string[]; motivo: string }>;
}

const GABARITO = JSON.parse(readFileSync(join(BACKEND, 'tests', 'fixtures', 'rfb-gabarito-2026.json'), 'utf8')) as Gabarito;
const resolve = syncResolver(loadRules());

/** CST cujos dados nas calculadoras da RFB são simulados (não entram no gabarito). */
const CST_SIMULADOS = new Set(['010', '220', '221']);

function contexto(caso: Pick<CasoGabarito, 'contexto'>): ReformContext {
  const { dataFato, modelo, uf, municipioIbge } = caso.contexto;
  return {
    documentType: modelo,
    purpose: 'normal',
    factDate: dataFato,
    originalFactDate: null,
    knownAt: KNOWN_AT,
    regime: 'lucro_presumido',
    ufOrigin: uf,
    ufDestination: uf,
    operationPlace: { uf, cityIbge: municipioIbge },
  };
}

function insumo(item: ItemGabarito): IbsCbsItemInput {
  return {
    itemId: `rfb-${item.id}-SINTETICO`,
    ncm: item.ncm,
    nbs: item.nbs,
    valueCents: item.valorCentavos,
    freightCents: item.freteCentavos ?? 0,
    insuranceCents: item.seguroCentavos ?? 0,
    otherCents: item.outrasCentavos ?? 0,
    discountCents: item.descontoCentavos ?? 0,
    excludedTaxesCents: item.tributosExcluidosCentavos ?? {},
    selectiveTaxCents: 0,
    classification: officialClassification(item.cClassTrib),
  };
}

const KIND = { cbs: 'cbs', ibsUf: 'ibs_uf', ibsMun: 'ibs_mun' } as const;

/** O que o motor do DZ23 devolveu, só nos campos que a RFB conferiu (diferença aparece campo a campo no `toEqual`). */
function obtido(result: IbsCbsResult, esperado: { itens: ItemEsperado[]; totais?: TotaisEsperados }) {
  const itens = esperado.itens.map((item, index) => {
    const real = result.items[index]!;
    const linha = (kind: string) => real.lines.find((line) => line.taxKind === kind);
    const out: ItemEsperado = {};
    if (item.baseCentavos !== undefined) out.baseCentavos = real.baseCents;
    for (const key of ['cbs', 'ibsUf', 'ibsMun'] as const) {
      const alvo = item[key];
      if (!alvo) continue;
      const line = linha(KIND[key]);
      const tributo: TributoEsperado = {};
      if (alvo.aliquotaPpm !== undefined) tributo.aliquotaPpm = line?.nominalRatePpm ?? -1;
      if (alvo.reducaoPpm !== undefined) tributo.reducaoPpm = line?.rateReductionPpm ?? -1;
      if (alvo.aliquotaEfetivaPpm !== undefined) tributo.aliquotaEfetivaPpm = line?.ratePpm ?? -1;
      if (alvo.valorCentavos !== undefined) tributo.valorCentavos = line?.amountCents ?? -1;
      out[key] = tributo;
    }
    if (item.ibsCentavos !== undefined) out.ibsCentavos = (linha('ibs_uf')?.amountCents ?? 0) + (linha('ibs_mun')?.amountCents ?? 0);
    return out;
  });
  if (!esperado.totais) return { itens };
  const totais: TotaisEsperados = {};
  if (esperado.totais.baseCentavos !== undefined) totais.baseCentavos = result.totals.cbs.baseCents;
  if (esperado.totais.cbsCentavos !== undefined) totais.cbsCentavos = result.totals.cbs.amountCents;
  if (esperado.totais.ibsUfCentavos !== undefined) totais.ibsUfCentavos = result.totals.ibs_uf.amountCents;
  if (esperado.totais.ibsMunCentavos !== undefined) totais.ibsMunCentavos = result.totals.ibs_mun.amountCents;
  if (esperado.totais.ibsCentavos !== undefined) totais.ibsCentavos = result.totals.ibsCents;
  return { itens, totais };
}

const percentualEmPpm = (valor: unknown) => Math.round(Number(valor) * 10_000);

describe('F4-RFB-GABARITO: calculadora oficial da Receita Federal (regime regular, 2026) como gabarito do motor', () => {
  it('cabeçalho: repositório, versão, commit, data da cópia e aviso do que é simulado', () => {
    expect(GABARITO.origem.repositorio).toBe('https://github.com/ReceitaFederal/calculadora-rtc-regime-regular');
    expect(GABARITO.origem.versao).toBe('1.7.3');
    expect(GABARITO.origem.commit).toMatch(/^0d4b073d[0-9a-f]{32}$/u);
    expect(GABARITO.origem.copiadoEm).toBe('2026-12-11');
    for (const termo of ['Imposto Seletivo', '2027', '010', '220', '221']) expect(GABARITO.origem.aviso).toContain(termo);
  });

  it('inventário fecha: incluídos + excluídos = existentes; nada de 2027+, IS ou CST simulado entre os incluídos', () => {
    const { casosDeCalculo, reducoesPorCClassTrib } = GABARITO.inventario;
    expect(GABARITO.casos).toHaveLength(casosDeCalculo.incluidos);
    expect(GABARITO.excluidos).toHaveLength(casosDeCalculo.excluidos);
    expect(casosDeCalculo.incluidos + casosDeCalculo.excluidos).toBe(casosDeCalculo.existentes);
    expect(GABARITO.reducoes).toHaveLength(reducoesPorCClassTrib.incluidas);
    expect(GABARITO.casos.length + GABARITO.reducoes.length).toBeGreaterThanOrEqual(30);
    const ids = [...GABARITO.casos.map((caso) => caso.id), ...GABARITO.excluidos.map((caso) => caso.id)];
    expect(new Set(ids).size).toBe(ids.length);
    for (const caso of GABARITO.casos) {
      expect(caso.contexto.dataFato, caso.id).toMatch(/^2026-/u);
      expect(caso.fonte.length, caso.id).toBeGreaterThan(0);
      for (const item of caso.itens) expect(CST_SIMULADOS.has(item.cst), `${caso.id}: CST ${item.cst}`).toBe(false);
    }
    for (const reducao of GABARITO.reducoes) expect(CST_SIMULADOS.has(reducao.cst), reducao.cClassTrib).toBe(false);
    for (const fora of GABARITO.excluidos) {
      expect(fora.motivo.length, fora.id).toBeGreaterThan(20);
      expect(fora.fonte.length, fora.id).toBeGreaterThan(0);
    }
  });

  describe('casos de cálculo (base, alíquota, redução, valor por item e totais)', () => {
    it.each(GABARITO.casos.map((caso) => [caso.id, caso] as const))('%s', (_id, caso) => {
      for (const item of caso.itens) expect(officialClassification(item.cClassTrib).cst.code).toBe(item.cst);
      const itens = caso.itens.map(insumo);
      if ('recusa' in caso.esperado) {
        // A RFB recusa (exceção); o DZ23 também: insumo inválido, nunca um número.
        expect(() => calculateIbsCbs(contexto(caso), itens, resolve)).toThrow(ReformTaxError);
        try {
          calculateIbsCbs(contexto(caso), itens, resolve);
        } catch (error) {
          expect((error as ReformTaxError).code).toBe('REFORM_INPUT_INVALID');
        }
        return;
      }
      const outcome = calculateIbsCbs(contexto(caso), itens, resolve);
      if (!outcome.ok) throw new Error(`${caso.id}: o motor recusou (${outcome.code}): ${outcome.gaps.map((gap) => gap.missing).join(' | ')}`);
      expect(outcome.result.items).toHaveLength(caso.itens.length);
      expect(obtido(outcome.result, caso.esperado)).toEqual(caso.esperado.totais ? caso.esperado : { itens: caso.esperado.itens });
    });
  });

  describe('reduções por cClassTrib (pRedAliq publicado pela RFB × tabela oficial e motor do DZ23)', () => {
    it.each(GABARITO.reducoes.map((reducao) => [reducao.cClassTrib, reducao] as const))('%s', (_codigo, reducao) => {
      const classificacao = officialClassification(reducao.cClassTrib);
      expect(classificacao.cst.code).toBe(reducao.cst);
      // Tabela oficial carregada no DZ23 (IT 2025.002): um percentual para a CBS e um para o IBS (UF e município).
      expect(percentualEmPpm(classificacao.cclasstrib.attributes.p_red_cbs ?? 0)).toBe(reducao.pRedAliqCbsPpm);
      expect(percentualEmPpm(classificacao.cclasstrib.attributes.p_red_ibs ?? 0)).toBe(reducao.pRedAliqIbsUfPpm);
      expect(percentualEmPpm(classificacao.cclasstrib.attributes.p_red_ibs ?? 0)).toBe(reducao.pRedAliqIbsMunPpm);

      const item: ItemGabarito = { id: reducao.cClassTrib, cst: reducao.cst, cClassTrib: reducao.cClassTrib, ncm: reducao.ncm, nbs: reducao.nbs, valorCentavos: 20_000 };
      const outcome = calculateIbsCbs(contexto({ contexto: { dataFato: '2026-12-01', modelo: reducao.motor.modelo, uf: 'RS', municipioIbge: '4314902' } }),
        [insumo(item)], resolve);
      if (reducao.motor.recusa !== undefined) {
        // Fora do cálculo automático de propósito (CST ou grupo que o DZ23 não monta): o motor recusa com o motivo.
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.gaps.map((gap) => gap.code)).toContain(reducao.motor.recusa);
        return;
      }
      if (!outcome.ok) throw new Error(`${reducao.cClassTrib}: o motor recusou (${outcome.code}): ${outcome.gaps.map((gap) => gap.missing).join(' | ')}`);
      const reducoes = Object.fromEntries(outcome.result.items[0]!.lines.map((line) => [line.taxKind, line.rateReductionPpm]));
      expect(reducoes).toEqual({ cbs: reducao.pRedAliqCbsPpm, ibs_uf: reducao.pRedAliqIbsUfPpm, ibs_mun: reducao.pRedAliqIbsMunPpm });
    });
  });
});
