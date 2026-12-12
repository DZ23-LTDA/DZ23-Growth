import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { FiscalReferenceService, InMemoryFiscalReferenceRepository, readFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { ImportService, InMemoryImportRepository, inMemoryImportBackend } from '../api/src/imports/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';

import type { FiscalReferenceRow } from '../api/src/fiscal-reference/index.js';
import type { ImportContext } from '../api/src/imports/index.js';
import type { ImportFiscalChecker } from '../api/src/imports/targets/target.js';

/*
 * F2-FIX15 item 37: a importação de produtos por planilha confere o NCM (e o CEST) contra a tabela
 * oficial carregada na A5, não só o formato. Código fora da tabela vira erro da LINHA ("NCM
 * 1234.56.78 não existe na tabela oficial"); fora de vigência também; a linha com erro não reserva o
 * SKU (FIX9). Tabela ainda não carregada: só o formato, como na tela do item (B4).
 */
const scope = { tenantId: 'tenant-fix15', companyId: 'empresa-a' };
const fixtures = fileURLToPath(new URL('./fixtures/tabelas-fiscais/', import.meta.url));
const KNOWN = { ncm: '10061010', cest: '0100100' } as const;

let sampleRows: FiscalReferenceRow[] = [];
beforeAll(async () => {
  sampleRows = (await readFiscalReferenceDirectory(fixtures)).tables.flatMap((table) => table.rows);
});

function setup(rows: readonly FiscalReferenceRow[] = sampleRows) {
  const fiscal = new FiscalReferenceService({ repository: new InMemoryFiscalReferenceRepository(rows) });
  const backend = inMemoryImportBackend({ parties: new InMemoryPartiesRepository(), catalog: new InMemoryCatalogRepository(), fiscal });
  // F4-B6: o serviço fiscal não tem relógio; a importação confere no "hoje" do relógio que ela mesma recebe.
  const service = new ImportService(backend, { now: () => Date.parse('2026-12-02T12:00:00Z') });
  const context = (): ImportContext<unknown> => ({ scope, actorId: 'user-dono', audit: async () => undefined });
  return { service, context };
}

describe('F2-FIX15: NCM e CEST da planilha conferidos na tabela oficial', () => {
  it('NCM fora da tabela e CEST fora da tabela: erro da linha com o código formatado; o resto passa', async () => {
    const { service, context } = setup();
    const csv = [
      'Nome;Código (SKU);Preço de venda;NCM;CEST',
      `Arroz;SKU-1;10,00;${KNOWN.ncm};${KNOWN.cest}`,
      'Feijão;SKU-2;8,00;12345678;',
      `Óleo;SKU-3;7,00;${KNOWN.ncm};9999999`,
      'Sal;SKU-4;2,00;;',
    ].join('\n');
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'p.csv', content: Buffer.from(csv) });
    expect(preview.counts).toEqual({ total: 4, valid: 2, invalid: 2, duplicates: 0 });
    expect(preview.sampleErrors).toEqual([
      expect.stringContaining('Linha 3, coluna NCM: NCM 1234.56.78 não existe na tabela oficial'),
      expect.stringContaining('Linha 4, coluna CEST: CEST 99.999.99 não existe na tabela oficial'),
    ]);
    const rows = await service.rows(scope, preview.batchId, { page: 1, pageSize: 50 });
    expect(rows.items.map((row) => [row.rowNumber, row.status])).toEqual([[2, 'valida'], [3, 'invalida'], [4, 'invalida'], [5, 'valida']]);
    expect(rows.items[1]!.normalized).toBeNull();
  });

  it('linha com NCM inexistente não reserva o SKU (FIX9): a seguinte com o mesmo SKU entra', async () => {
    const { service, context } = setup();
    const csv = ['Nome;Código (SKU);Preço de venda;NCM', 'A;SKU-A;1,00;12345678', `B;SKU-A;1,00;${KNOWN.ncm}`].join('\n');
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'p.csv', content: Buffer.from(csv) });
    expect(preview.counts).toEqual({ total: 2, valid: 1, invalid: 1, duplicates: 0 });
  });

  it('tabela oficial ainda não carregada: só o formato (como a tela do item)', async () => {
    const { service, context } = setup([]);
    const csv = ['Nome;Código (SKU);Preço de venda;NCM', 'A;SKU-A;1,00;12345678'].join('\n');
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'p.csv', content: Buffer.from(csv) });
    expect(preview.counts).toEqual({ total: 1, valid: 1, invalid: 0, duplicates: 0 });
  });

  it('NCM fora de vigência hoje: erro da linha pedindo o código atual', async () => {
    const expired = sampleRows.map((row) => (row.type === 'ncm' && row.code === KNOWN.ncm ? { ...row, validTo: '2020-12-31' } : row));
    const { service, context } = setup(expired);
    const csv = ['Nome;Código (SKU);Preço de venda;NCM', `A;SKU-A;1,00;${KNOWN.ncm}`].join('\n');
    const preview = await service.preview(context(), { target: 'produtos', fileName: 'p.csv', content: Buffer.from(csv) });
    expect(preview.counts.invalid).toBe(1);
    expect(preview.sampleErrors[0]).toContain('Linha 2, coluna NCM: NCM 1006.10.10 não vale mais na tabela oficial');
  });
});

/*
 * F4-FIX-O8 (item 14): a conferência fiscal da importação usa o "hoje" no FUSO DA EMPRESA (F4-H5), com o relógio injetado.
 * 2027-01-01T02:30Z numa empresa em America/Manaus (UTC-4) é 2026-12-31 22:30: o dia consultado é 2026-12-31 (em UTC
 * seria 2027-01-01). 2027-01-01T03:30Z separa também do padrão de Brasília (00:30 de 2027-01-01 em São Paulo).
 */
describe('F4-FIX-O8 item 14: "hoje" da conferência fiscal da importação no fuso da empresa', () => {
  function zoned(timeZone: string | null, instant: string) {
    const asked: string[] = [];
    const fiscal: ImportFiscalChecker = {
      hasTable: async () => true,
      lookup: async (_scope, input) => { asked.push(input.on); return { code: input.code, description: 'SINTETICO', valid: true }; },
    };
    class ZonedRepository extends InMemoryImportRepository {
      async businessTimeZone(): Promise<string> { return timeZone!; }
    }
    const repository = timeZone === null ? new InMemoryImportRepository() : new ZonedRepository();
    const backend = inMemoryImportBackend({ parties: new InMemoryPartiesRepository(), catalog: new InMemoryCatalogRepository(), fiscal, repository });
    const service = new ImportService(backend, { now: () => Date.parse(instant) });
    const preview = () => service.preview({ scope, actorId: 'user-dono', audit: async () => undefined },
      { target: 'produtos', fileName: 'p.csv', content: Buffer.from(['Nome;Código (SKU);Preço de venda;NCM', `A;SKU-Z;1,00;${KNOWN.ncm}`].join('\n')) });
    return { asked, preview };
  }

  it('2027-01-01T02:30:00Z em America/Manaus → confere no dia 2026-12-31 (UTC daria 2027-01-01)', async () => {
    const manaus = zoned('America/Manaus', '2027-01-01T02:30:00Z');
    await manaus.preview();
    expect(manaus.asked).toEqual(['2026-12-31']);
    const utc = zoned('Etc/UTC', '2027-01-01T02:30:00Z');
    await utc.preview();
    expect(utc.asked).toEqual(['2027-01-01']);
  });

  it('2027-01-01T03:30:00Z: Manaus ainda é 2026-12-31; o padrão (America/Sao_Paulo, empresa sem fuso gravado) já é 2027-01-01', async () => {
    const manaus = zoned('America/Manaus', '2027-01-01T03:30:00Z');
    await manaus.preview();
    expect(manaus.asked).toEqual(['2026-12-31']);
    const fallback = zoned(null, '2027-01-01T03:30:00Z');
    await fallback.preview();
    expect(fallback.asked).toEqual(['2027-01-01']);
  });
});
