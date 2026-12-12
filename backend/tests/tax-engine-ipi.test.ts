import { describe, expect, it } from 'vitest';

import { tipiRuleId } from '../api/src/fiscal/tax-engine/index.js';
import {
  calculate,
  engine,
  gapsOf,
  input,
  internalIcms,
  item,
  lineOf,
  NCM_A,
  NCM_B,
  NCM_EX,
  NCM_NT,
  operation,
  referenceRows,
  ruleRepository,
} from './helpers/tax-engine-fixtures.js';

/*
 * F4-C3: IPI pela TIPI (B5) quando a regra de operação manda. As linhas da TIPI aqui são SINTETICO (mesmo formato dos
 * atributos da carga real: aliquota_ppm, nt, excecoes); PEND-58 (exceção "Ex" não identificada → recusa) e PEND-50
 * (data fora da TIPI carregada → recusa).
 */

const IPI_ON = operation({ ipi: { cst: '50', useTipi: true } });
const withIcms = () => engine(ruleRepository([internalIcms('SP', 180000)]));

describe('F4-C3: IPI', () => {
  it('alíquota da TIPI na data do fato; IPI por fora soma no total; base com frete', async () => {
    const result = await calculate(input({ operation: IPI_ON, header: { freightCents: 1000, insuranceCents: 0, otherCents: 0, discountCents: 0 } }), withIcms());
    expect(lineOf(result, 'ipi')).toMatchObject({ cst: '50', baseCents: 101000, ratePpm: 100000, amountCents: 10100,
      ruleId: tipiRuleId(NCM_A, '2026-09-22'), ruleVersion: 1 });
    // Revenda a contribuinte: o IPI não entra na base do ICMS (LC 87, art. 13, § 2º).
    expect(lineOf(result, 'icms')).toMatchObject({ baseCents: 101000 });
    expect(result.totals.documentCents).toBe(101000 + 10100);
    expect(result.rules).toContainEqual({ id: `tipi:${NCM_A}:2026-09-22`, version: 1 });
  });

  it('IPI entra na base do ICMS quando o destinatário é consumidor final', async () => {
    const result = await calculate(input({ operation: IPI_ON, recipient: { finalConsumer: true } }), withIcms());
    expect(lineOf(result, 'icms')).toMatchObject({ baseCents: 110000, amountCents: 19800 });
  });

  it('IPI NT não destaca', async () => {
    const result = await calculate(input({ operation: IPI_ON, items: [item({ ncm: NCM_NT })] }), withIcms());
    expect(lineOf(result, 'ipi')).toBeUndefined();
    expect(result.items[0]!.warnings.join(' ')).toContain('"NT" na TIPI');
    expect(result.rules).toContainEqual({ id: `tipi:${NCM_NT}:2026-09-22`, version: 1 });
  });

  it('alíquota zero da TIPI gera linha zerada', async () => {
    const result = await calculate(input({ operation: IPI_ON, items: [item({ ncm: NCM_B })] }), withIcms());
    expect(lineOf(result, 'ipi')).toMatchObject({ ratePpm: 0, amountCents: 0 });
  });

  it('NCM com exceções "Ex" na TIPI e sem regra da empresa → recusa (PEND-58)', async () => {
    const gaps = await gapsOf(input({ operation: IPI_ON, items: [item({ ncm: NCM_EX })] }), withIcms());
    expect(gaps).toEqual([expect.objectContaining({ code: 'IPI_TIPI_EXCEPTION_UNIDENTIFIED', taxKind: 'ipi', message: expect.stringContaining('exceção(ões) "Ex"') })]);
  });

  it.each([['texto', 'x'], ['fração', 1.5], ['negativo', -1], ['vazio', '']])(
    'A-09: "excecoes" presente e não inteiro (%s) → lacuna IPI_TIPI_EXCEPTION_UNIDENTIFIED, nunca a alíquota geral', async (_label, excecoes) => {
      const rows = referenceRows().map((row) => (row.type === 'tipi' && row.code === NCM_A ? { ...row, attributes: { aliquota_ppm: 100000, excecoes, nt: false } } : row));
      expect(await gapsOf(input({ operation: IPI_ON }), engine(ruleRepository([internalIcms('SP', 180000)]), { rows })))
        .toEqual([expect.objectContaining({ code: 'IPI_TIPI_EXCEPTION_UNIDENTIFIED', taxKind: 'ipi' })]);
    });

  it.each([['ausente', undefined], ['nulo', null]])(
    'C11: "excecoes" %s na linha da TIPI → lacuna IPI_TIPI_EXCEPTION_UNIDENTIFIED (alíquota geral só com zero explícito)', async (_label, excecoes) => {
      const attributes = excecoes === undefined ? { aliquota_ppm: 100000, nt: false } : { aliquota_ppm: 100000, excecoes, nt: false };
      const rows = referenceRows().map((row) => (row.type === 'tipi' && row.code === NCM_A ? { ...row, attributes } : row));
      expect(await gapsOf(input({ operation: IPI_ON }), engine(ruleRepository([internalIcms('SP', 180000)]), { rows })))
        .toEqual([expect.objectContaining({ code: 'IPI_TIPI_EXCEPTION_UNIDENTIFIED', taxKind: 'ipi', message: expect.stringContaining('não informa') })]);
    });

  it('C11: "excecoes" zero explícito → alíquota geral da TIPI', async () => {
    const result = await calculate(input({ operation: IPI_ON }), withIcms());
    expect(lineOf(result, 'ipi')).toMatchObject({ ratePpm: 100000 });
  });

  it('regra de IPI da empresa (NCM de 8 dígitos) resolve a exceção e vence a TIPI', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000), ['empresa.ipi.ex.SINTETICO', { taxKind: 'ipi', match: { ncmPrefix: NCM_EX }, ratePpm: 50000 }]]));
    const result = await calculate(input({ operation: IPI_ON, items: [item({ ncm: NCM_EX })] }), deps);
    expect(lineOf(result, 'ipi')).toMatchObject({ ratePpm: 50000, amountCents: 5000, ruleId: 'empresa.ipi.ex.SINTETICO' });
  });

  it('regra de IPI da empresa sem alíquota → lacuna', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000), ['empresa.ipi.sem-aliquota.SINTETICO', { taxKind: 'ipi', match: { ncmPrefix: NCM_A } }]]));
    expect(await gapsOf(input({ operation: IPI_ON }), deps)).toEqual([expect.objectContaining({ code: 'TAX_RULE_NOT_APPLICABLE', taxKind: 'ipi' })]);
  });

  it('data do fato antes da TIPI carregada → recusa (PEND-50)', async () => {
    const gaps = await gapsOf(input({ operation: IPI_ON, factDate: '2026-09-01' }), withIcms());
    expect(gaps).toEqual([expect.objectContaining({ code: 'IPI_TIPI_NOT_FOUND', message: expect.stringContaining('PEND-50') })]);
  });

  it('TIPI não carregada → recusa', async () => {
    const deps = engine(ruleRepository([internalIcms('SP', 180000)]), { rows: referenceRows().filter((row) => row.type !== 'tipi') });
    expect(await gapsOf(input({ operation: IPI_ON }), deps)).toEqual([expect.objectContaining({ code: 'FISCAL_CODE_TABLE_MISSING', taxKind: 'ipi' })]);
  });

  it('linha da TIPI sem alíquota → recusa', async () => {
    const rows = referenceRows().map((row) => (row.type === 'tipi' && row.code === NCM_A ? { ...row, attributes: { excecoes: 0, nt: false } } : row));
    expect(await gapsOf(input({ operation: IPI_ON }), engine(ruleRepository([internalIcms('SP', 180000)]), { rows })))
      .toEqual([expect.objectContaining({ code: 'IPI_TIPI_NOT_FOUND' })]);
  });

  it('sem "usar TIPI" na regra de operação, ou CST 51 a 55, não há IPI', async () => {
    for (const ipi of [{ cst: '50', useTipi: false }, { cst: '52', useTipi: true }, { cst: '53', useTipi: true }]) {
      const result = await calculate(input({ operation: operation({ ipi }) }), withIcms());
      expect(lineOf(result, 'ipi')).toBeUndefined();
    }
  });

  it('CST 50 vazio usa 50; CST 99 não calculado', async () => {
    const result = await calculate(input({ operation: operation({ ipi: { cst: null, useTipi: true } }) }), withIcms());
    expect(lineOf(result, 'ipi')).toMatchObject({ cst: '50' });
    expect(await gapsOf(input({ operation: operation({ ipi: { cst: '99', useTipi: true } }) }), withIcms()))
      .toEqual([expect.objectContaining({ code: 'TAX_CALCULATION_UNSUPPORTED', taxKind: 'ipi' })]);
  });

  it('CST do IPI fora da tabela → recusa', async () => {
    const rows = referenceRows().filter((row) => !(row.type === 'cst_ipi' && row.code === '50'));
    expect(await gapsOf(input({ operation: IPI_ON }), engine(ruleRepository([internalIcms('SP', 180000)]), { rows })))
      .toEqual([expect.objectContaining({ code: 'FISCAL_CODE_NOT_FOUND', taxKind: 'ipi' })]);
  });

  it('NT com CST 50 avisa para conferir o CST', async () => {
    const result = await calculate(input({ operation: IPI_ON, items: [item({ ncm: NCM_NT })] }), withIcms());
    expect(result.items[0]!.warnings.join(' ')).toContain('CST 50');
  });
});
