import { describe, expect, it, vi } from 'vitest';

import {
  CatalogApiError,
  CatalogService,
  InMemoryCatalogRepository,
  catalogFiscalNotValidOnMessage,
  inMemoryCatalogBackend,
} from '../api/src/catalog/index.js';
import { FiscalReferenceService, InMemoryFiscalReferenceRepository } from '../api/src/fiscal-reference/index.js';

import type { CatalogItemInput, InMemoryCatalogTransaction } from '../api/src/catalog/index.js';
import type { FiscalReferenceRow } from '../api/src/fiscal-reference/index.js';

/*
 * F4-B6 (REQ-F4-020, REQ-F4-029): ao salvar (e ao ler) o produto, NCM/CEST/NBS/cClassTrib que NÃO vale na data
 * vira o aviso FISCAL_CODE_NOT_VALID_ON. O cadastro não é bloqueado (quem bloqueia é a emissão, na C3). A data é o
 * dia da empresa (fuso da empresa), nunca o do servidor. Código que não existe na tabela inteira (digitação) segue
 * recusado com 422 FISCAL_CODE_UNKNOWN.
 */
const scope = { tenantId: 'tenant-b6', companyId: 'empresa-b6' };
const DEC_10 = Date.parse('2026-12-10T15:00:00.000Z');

function row(type: FiscalReferenceRow['type'], code: string, extra: Partial<FiscalReferenceRow> = {}): FiscalReferenceRow {
  return { type, code, description: `Código ${code} SINTETICO`, validFrom: '2020-01-01', validTo: null, source: 'SINTETICO', sourceVersion: 'SINTETICO-v1', ...extra };
}

function setup(options: { rows: FiscalReferenceRow[]; now?: number; timeZone?: string }) {
  const repository = new InMemoryCatalogRepository();
  const fiscal = new FiscalReferenceService({ repository: new InMemoryFiscalReferenceRepository(options.rows) });
  const timeZone = options.timeZone;
  const service = new CatalogService<InMemoryCatalogTransaction>({
    backend: inMemoryCatalogBackend(repository, timeZone ? { businessTimeZone: async () => timeZone } : {}),
    fiscal,
    tokenSecret: 'segredo-sintetico-do-teste-b6-com-32-caracteres',
    now: () => options.now ?? DEC_10,
  });
  const ctx = { scope, actorId: 'user-dono', audit: async () => undefined };
  return { service, repository, fiscal, ctx };
}

let sequence = 0;
function product(fiscalCodes: CatalogItemInput['fiscal'], overrides: Partial<CatalogItemInput> = {}): CatalogItemInput {
  sequence += 1;
  return { type: 'produto', format: 'simples', name: 'Arroz tipo 1 SINTETICO', sku: `B6-${sequence}`, unit: 'UN', salePriceCents: 2990, fiscal: fiscalCodes, ...overrides };
}

const key = () => `chave-b6-${String(++sequence).padStart(6, '0')}`;

describe('aviso de código fiscal fora de vigência no catálogo (F4-B6)', () => {
  it('produto com cClassTrib fora de vigência salva com aviso', async () => {
    const { service, repository, ctx } = setup({ rows: [row('ncm', '10063021'), row('cclasstrib', '000001', { validTo: '2026-06-30' })] });
    const result = await service.create(ctx, product({ ncm: '10063021', cClassTrib: '000001' }), key());
    expect(result.item.fiscal).toMatchObject({ ncm: '10063021', cClassTrib: '000001' });
    expect((await repository.list(scope, { page: 1, pageSize: 20 })).total).toBe(1);
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'FISCAL_CODE_NOT_VALID_ON', severity: 'warning', field: 'fiscal.cClassTrib' }),
    ]);
    const message = result.warnings[0]!.message;
    expect(message).toContain('cClassTrib 000001');
    expect(message).toContain('10/12/2026');
    expect(message).toContain('30/06/2026');
  });

  it('código que ainda não começou na data também avisa; vigente na data não avisa', async () => {
    const { service, ctx } = setup({ rows: [row('ncm', '10063021', { validFrom: '2027-01-01' }), row('nbs', '101011100')] });
    const result = await service.create(ctx, product({ ncm: '10063021' }, { type: 'produto' }), key());
    expect(result.warnings).toEqual([expect.objectContaining({ code: 'FISCAL_CODE_NOT_VALID_ON', field: 'fiscal.ncm' })]);
    expect(result.warnings[0]!.message).toContain('01/01/2027');
    const service2 = await service.create(ctx, product({ nbs: '101011100' }, { type: 'servico', unit: 'H' }), key());
    expect(service2.warnings).toEqual([]);
  });

  it('a data do aviso é o dia da empresa, não o do servidor', async () => {
    // 2027-01-01T02:00Z: em São Paulo ainda é 31/12/2026 (vale); em Noronha (UTC-2) já é 01/01/2027 (não vale).
    const rows = [row('ncm', '10063021', { validTo: '2026-12-31' })];
    const now = Date.parse('2027-01-01T02:00:00.000Z');
    const saoPaulo = setup({ rows, now, timeZone: 'America/Sao_Paulo' });
    const lookup = vi.spyOn(saoPaulo.fiscal, 'lookup');
    expect((await saoPaulo.service.create(saoPaulo.ctx, product({ ncm: '10063021' }), key())).warnings).toEqual([]);
    expect(lookup).toHaveBeenCalledWith({ tenantId: scope.tenantId }, expect.objectContaining({ type: 'ncm', code: '10063021', on: '2026-12-31' }));

    const noronha = setup({ rows, now, timeZone: 'America/Noronha' });
    const result = await noronha.service.create(noronha.ctx, product({ ncm: '10063021' }), key());
    expect(result.warnings.map((warning) => warning.code)).toEqual(['FISCAL_CODE_NOT_VALID_ON']);
    expect(result.warnings[0]!.message).toContain('01/01/2027');
  });

  it('sem fuso informado pelo backend (memória) vale o padrão America/Sao_Paulo', async () => {
    const rows = [row('ncm', '10063021', { validTo: '2026-12-31' })];
    const { service, ctx } = setup({ rows, now: Date.parse('2027-01-01T02:00:00.000Z') });
    expect((await service.create(ctx, product({ ncm: '10063021' }), key())).warnings).toEqual([]);
  });

  it('código que não está na tabela inteira continua recusado com 422 FISCAL_CODE_UNKNOWN', async () => {
    const { service, repository, ctx } = setup({ rows: [row('ncm', '10063021')] });
    const failure = await service.create(ctx, product({ ncm: '99999999' }), key()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CatalogApiError);
    expect(failure).toMatchObject({ code: 'FISCAL_CODE_UNKNOWN', statusCode: 422, details: { fields: [{ field: 'fiscal.ncm', code: '99999999', reason: 'not_found' }] } });
    expect((await repository.list(scope, { page: 1, pageSize: 20 })).total).toBe(0);
  });

  it('a leitura do item também avisa, e o aviso some quando o código volta a valer na data', async () => {
    const rows = [row('ncm', '10063021', { validTo: '2026-06-30' }), row('ncm', '10063021', { validFrom: '2026-07-01', sourceVersion: 'SINTETICO-v2' })];
    const { service, ctx } = setup({ rows: rows.slice(0, 1) });
    const created = await service.create(ctx, product({ ncm: '10063021' }), key());
    expect(await service.warningsFor(scope, created.item)).toEqual([expect.objectContaining({ code: 'FISCAL_CODE_NOT_VALID_ON' })]);
    const renewed = setup({ rows });
    const item = (await renewed.service.create(renewed.ctx, product({ ncm: '10063021' }), key())).item;
    expect(await renewed.service.warningsFor(scope, item)).toEqual([]);
  });

  it('editar o preço de item com código vencido salva e mantém o aviso; trocar por código inexistente recusa', async () => {
    const { service, ctx } = setup({ rows: [row('ncm', '10063021', { validTo: '2026-06-30' })] });
    const { item } = await service.create(ctx, product({ ncm: '10063021' }), key());
    const edited = await service.update(ctx, item.id, { salePriceCents: 3190, version: item.version });
    expect(edited.item.salePriceCents).toBe(3190);
    expect(edited.warnings.map((warning) => warning.code)).toEqual(['FISCAL_CODE_NOT_VALID_ON']);
    await expect(service.update(ctx, item.id, { fiscal: { ncm: '99999999' } })).rejects.toMatchObject({ code: 'FISCAL_CODE_UNKNOWN' });
  });

  it('tabela do tipo ainda não carregada segue com FISCAL_CODES_UNVERIFIED, sem aviso de vigência', async () => {
    const { service, ctx } = setup({ rows: [] });
    const result = await service.create(ctx, product({ ncm: '99999999' }), key());
    expect(result.warnings.map((warning) => warning.code)).toEqual(['FISCAL_CODES_UNVERIFIED']);
  });

  it('o aviso de vigência convive com NCM_MISSING e falha da tabela vira FISCAL_WARNINGS_UNAVAILABLE', async () => {
    const { service, fiscal, ctx } = setup({ rows: [row('cest', '0100100', { validTo: '2026-06-30' })] });
    const result = await service.create(ctx, product({ cest: '0100100' }), key());
    expect(result.warnings.map((warning) => warning.code)).toEqual(['NCM_MISSING', 'FISCAL_CODE_NOT_VALID_ON']);
    vi.spyOn(fiscal, 'lookup').mockRejectedValue(new Error('tabela fiscal fora do ar'));
    expect((await service.warningsFor(scope, result.item)).map((warning) => warning.code)).toEqual(['NCM_MISSING', 'FISCAL_WARNINGS_UNAVAILABLE']);
  });
});

describe('texto do aviso (catalog-rules)', () => {
  it('diz o código, a data consultada e a vigência em DD/MM/AAAA', () => {
    const closed = catalogFiscalNotValidOnMessage({ label: 'NCM', code: '1006.30.21', on: '2026-12-10', validFrom: '2020-01-01', validTo: '2026-06-30' });
    expect(closed).toContain('NCM 1006.30.21');
    expect(closed).toContain('10/12/2026');
    expect(closed).toContain('01/01/2020');
    expect(closed).toContain('30/06/2026');
    const open = catalogFiscalNotValidOnMessage({ label: 'cClassTrib', code: '000001', on: '2026-12-10', validFrom: '2027-01-01', validTo: null });
    expect(open).toContain('01/01/2027');
    expect(open).not.toMatch(/até/u);
  });
});
