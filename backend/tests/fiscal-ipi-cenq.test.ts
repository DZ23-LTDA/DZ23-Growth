import { describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { normalizeOperationRuleInput } from '../api/src/fiscal/profile/operation-rule.service.js';
import { dz23TaxLineDetailOf } from '../api/src/fiscal/issuance/tax-composer.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { focusNfeInputOf } from '../api/src/fiscal/providers/focus/translate/nfe.js';
import { toFocusPayload } from '../api/src/fiscal/providers/focus/focus-payload.mapper.js';
import { FiscalTranslationError } from '../api/src/fiscal/providers/translation/dz23-document.js';
import { nfeViewOf } from '../api/src/fiscal/providers/translation/nfe-view.js';
import { conferir, Recusa } from '../scripts/simuladores/open-notas/envelope.js';
import { conferenciasNfe } from '../scripts/simuladores/open-notas/modelos/nfe.js';
import { focusRequiredFieldProblems } from '../scripts/simuladores/focus-nfe-simulador.js';
import { dz23Documento } from './fixtures/dz23-documento-fiscal.js';
import {
  calculate,
  engine,
  gapsOf,
  input,
  internalIcms,
  lineOf,
  operation,
  referenceRows,
  ruleRepository,
} from './helpers/tax-engine-fixtures.js';

import type { FiscalReferenceRow } from '../api/src/fiscal-reference/index.js';
import type { DocumentKind } from '../api/src/fiscal/providers/index.js';
import type { Dz23FiscalDocument } from '../api/src/fiscal/providers/translation/dz23-document.js';

/*
 * F4 (tradutor, ONB-T13): IPI com o código de enquadramento legal (cEnq) — regra de operação → motor → documento do DZ23 →
 * tradutores (open_notas_br v2 e Focus) → simuladores. Fonte: MOC 7.0 Visão Geral, Tabela 8-6; Anexo I, campo O06 (cEnq)
 * e regra O06-10 (rejeição 388: CST 02/52 → 301-399; 04/54 → 001-099; 05/55 → 101-199); vNF com o vIPI (W16-10).
 * Dados SINTETICOS.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do corpo traduzido no teste
const REF = 'R'.repeat(31) + '1';

const cenqRow = (code: string, grupo: string): FiscalReferenceRow => ({
  type: 'cenq', code, description: `cEnq ${code} SINTETICO`, validFrom: '2020-11-01', validTo: null, source: 'fonte SINTETICO', sourceVersion: 'SINTETICO-v1',
  attributes: { grupo },
});
const rows = () => referenceRows([cenqRow('999', 'Outros'), cenqRow('301', 'Isenção'), cenqRow('101', 'Suspensão')]);
const withIcms = () => engine(ruleRepository([internalIcms('SP', 180000)]), { rows: rows() });
const baseRule = { name: 'Venda industrial SINTETICO', documentType: 'nfe' as const, purpose: 'normal' as const, validFrom: '2026-01-01', cfopInternal: '5101' };

function failure(run: () => unknown): FiscalTranslationError {
  try {
    run();
  } catch (error) {
    if (error instanceof FiscalTranslationError) return error;
    throw error;
  }
  throw new Error('esperava FiscalTranslationError');
}

/** NF-e com IPI CST 50 no item 1 (linha do motor com o cEnq no detalhe), totais e pagamento acertados. */
function docWithIpi(options: { cEnq?: string | null; untaxedCst?: string } = {}): Json {
  const doc = dz23Documento() as Json;
  if (options.untaxedCst) {
    doc.operacao.impostos.ipi = { cst: options.untaxedCst, ...(options.cEnq ? { cEnq: options.cEnq } : {}) };
    return doc;
  }
  const base = 100_800;
  const value = taxOf(base, 100_000);
  doc.itens[0].impostos.push({ tipo: 'ipi', cst: '50', baseCents: base, aliquotaPpm: 100_000, valorCents: value, informativo: false, retido: false,
    regra: 'tipi.SINTETICO@v1', ...(options.cEnq ? { detalhe: { cEnq: options.cEnq } } : {}) });
  doc.operacao.impostos.ipi = { cst: '50', ...(options.cEnq ? { cEnq: options.cEnq } : {}) };
  doc.totais.documentoCents += value;
  doc.totais.liquidoEsperadoCents += value;
  doc.totais.impostos.ipi = { baseCents: base, valorCents: value };
  doc.identificacao.pagamentos[0].valorCents += value;
  return doc;
}

const envelope = (doc: Json, model: DocumentKind = 'nfe') =>
  toOpenNotasV2(translateDz23ToOpenNotasV2(doc, model), model, { reference: REF, replaces: null, environment: 'simulacao' }) as unknown as Json;

describe('regra de operação: ipi.cEnq', () => {
  it('guarda o cEnq de 3 dígitos; sem ele, o IPI continua só com cst e useTipi', () => {
    expect(normalizeOperationRuleInput({ ...baseRule, ipi: { cst: '52', useTipi: false, cEnq: '301' } }).taxes.ipi).toEqual({ cst: '52', useTipi: false, cEnq: '301' });
    expect(normalizeOperationRuleInput({ ...baseRule, ipi: { cst: '50', useTipi: true } }).taxes.ipi).toEqual({ cst: '50', useTipi: true });
    expect(normalizeOperationRuleInput({ ...baseRule, ipi: { cst: '50', useTipi: true, cEnq: null } }).taxes.ipi).toEqual({ cst: '50', useTipi: true });
  });

  it('recusa forma errada e cEnq fora da faixa do CST (rejeição 388)', () => {
    expect(() => normalizeOperationRuleInput({ ...baseRule, ipi: { cst: '50', useTipi: true, cEnq: '99' } })).toThrow(/cEnq.*3 dígitos/u);
    expect(() => normalizeOperationRuleInput({ ...baseRule, ipi: { cst: '52', useTipi: false, cEnq: '999' } })).toThrow(/CST 52 do IPI pede cEnq de 301 a 399/u);
  });
});

describe('motor: cEnq conferido na tabela e levado ao detalhe da linha do IPI', () => {
  it('CST 50 com cEnq 999: a linha do IPI leva o cEnq no detalhe; o documento do DZ23 também', async () => {
    const result = await calculate(input({ operation: operation({ ipi: { cst: '50', useTipi: true, cEnq: '999' } }) }), withIcms());
    expect(lineOf(result, 'ipi')).toMatchObject({ cst: '50', detail: { legalFrameworkCode: '999' } });
    expect(dz23TaxLineDetailOf({ legalFrameworkCode: '999' })).toEqual({ cEnq: '999' });
  });

  it('sem cEnq na regra, calcula como antes (sem detalhe): o tradutor é quem recusa a NF-e', async () => {
    const result = await calculate(input({ operation: operation({ ipi: { cst: '50', useTipi: true } }) }), withIcms());
    expect(lineOf(result, 'ipi')!.detail).toBeUndefined();
  });

  it('cEnq fora da tabela oficial → lacuna; cEnq fora da faixa do CST → lacuna', async () => {
    expect(await gapsOf(input({ operation: operation({ ipi: { cst: '50', useTipi: true, cEnq: '998' } }) }), withIcms()))
      .toEqual([expect.objectContaining({ code: 'FISCAL_CODE_NOT_FOUND', taxKind: 'ipi' })]);
    expect(await gapsOf(input({ operation: operation({ ipi: { cst: '52', useTipi: false, cEnq: '101' } }) }), withIcms()))
      .toEqual([expect.objectContaining({ code: 'TAX_SETUP_MISSING', taxKind: 'ipi', message: expect.stringContaining('301 a 399') })]);
  });
});

describe('tradutores: IPITrib / IPINT com o cEnq', () => {
  it('open_notas_br v2: IPI{cEnq, IPITrib} no item, vIPI no total e no vNF (passa nas conferências do contrato)', () => {
    const body = envelope(docWithIpi({ cEnq: '999' }));
    const item = body.documento.det[0];
    expect(item.imposto.IPI).toEqual({ cEnq: '999', IPITrib: { CST: '50', vBC_cents: 100_800, pIPI_ppm: 100_000, vIPI_cents: taxOf(100_800, 100_000) } });
    expect(body.documento.det[1].imposto.IPI).toBeUndefined();
    expect(body.documento.total.ICMSTot.vIPI_cents).toBe(taxOf(100_800, 100_000));
    expect(body.documento.total.ICMSTot.vNF_cents).toBe((docWithIpi({ cEnq: '999' }) as Json).totais.documentoCents);
  });

  it('CST 51-55 (sem destaque): IPI{cEnq, IPINT{CST}} em todos os itens', () => {
    const body = envelope(docWithIpi({ untaxedCst: '52', cEnq: '301' }));
    for (const item of body.documento.det) expect(item.imposto.IPI).toEqual({ cEnq: '301', IPINT: { CST: '52' } });
  });

  it('sem cEnq: recusa com o campo e o que fazer; cEnq fora da faixa do CST: recusa', () => {
    expect(failure(() => translateDz23ToOpenNotasV2(docWithIpi(), 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'itens[0].impostos.ipi' });
    expect(failure(() => translateDz23ToOpenNotasV2(docWithIpi({ untaxedCst: '53' }), 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING' });
    expect(failure(() => translateDz23ToOpenNotasV2(docWithIpi({ untaxedCst: '52', cEnq: '999' }), 'nfe')).message).toMatch(/301 a 399/u);
  });

  it('Focus: ipi_situacao_tributaria, base, alíquota, valor, ipi_codigo_enquadramento_legal e valor_ipi (tabela oficial de campos)', async () => {
    const view = nfeViewOf(docWithIpi({ cEnq: '999' }) as unknown as Dz23FiscalDocument, 'nfe');
    const payload = toFocusPayload(await focusNfeInputOf(view, { cityName: async () => 'Sao Paulo', rntrc: null })) as Json;
    expect(payload.items[0]).toMatchObject({ ipi_situacao_tributaria: '50', ipi_base_calculo: '1008.00', ipi_aliquota: '10.0000', ipi_valor: '100.80',
      ipi_codigo_enquadramento_legal: '999' });
    expect(payload.items[1].ipi_situacao_tributaria).toBeUndefined();
    expect(payload.valor_ipi).toBe('100.80');
    const untaxed = toFocusPayload(await focusNfeInputOf(nfeViewOf(docWithIpi({ untaxedCst: '52', cEnq: '301' }) as unknown as Dz23FiscalDocument, 'nfe'),
      { cityName: async () => 'Sao Paulo', rntrc: null })) as Json;
    expect(untaxed.items[0]).toMatchObject({ ipi_situacao_tributaria: '52', ipi_codigo_enquadramento_legal: '301' });
  });
});

describe('simuladores: cEnq com 3 dígitos e na faixa do CST', () => {
  it('open_notas_br: recusa IPI sem cEnq, com cEnq fora do formato ou fora da faixa do CST (REGRA_LEIAUTE)', () => {
    const body = envelope(docWithIpi({ cEnq: '999' }));
    expect(() => conferir(body.documento, conferenciasNfe('nfe'), body.emitente)).not.toThrow();
    const semCEnq = structuredClone(body);
    delete semCEnq.documento.det[0].imposto.IPI.cEnq;
    expect(() => conferir(semCEnq.documento, conferenciasNfe('nfe'), body.emitente)).toThrow(Recusa);
    const foraDaFaixa = envelope(docWithIpi({ untaxedCst: '52', cEnq: '301' }));
    foraDaFaixa.documento.det[0].imposto.IPI.cEnq = '101';
    let error: unknown;
    try {
      conferir(foraDaFaixa.documento, conferenciasNfe('nfe'), foraDaFaixa.emitente);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ codigo: 'REGRA_LEIAUTE' });
  });

  it('Focus: item com IPI sem ipi_codigo_enquadramento_legal ou fora da faixa → problema', () => {
    const body = { items: [{ ipi_situacao_tributaria: '52', ipi_codigo_enquadramento_legal: '999' }, { ipi_situacao_tributaria: '50' }] };
    const problems = focusRequiredFieldProblems('nfe', body).filter((problem) => problem.campo.includes('ipi'));
    expect(problems.map((problem) => problem.campo)).toEqual(['items[0].ipi_codigo_enquadramento_legal', 'items[1].ipi_codigo_enquadramento_legal']);
  });
});
