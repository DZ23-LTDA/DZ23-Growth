import { beforeEach, describe, expect, it } from 'vitest';

import {
  contractCycleOriginId,
  createContractOriginReader,
  inMemoryFiscalOriginSources,
  parseContractCycleOriginId,
} from '../api/src/fiscal/origins/index.js';
import { salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { FiscalOriginEnricher } from '../api/src/fiscal/origins/index.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * F4-H1: nota a partir do CICLO (competência) do contrato recorrente — origem `contrato_ciclo`, id `<contrato>:<ciclo>`.
 * Valores da venda gerada pela cobrança; data do fato e competência = 1º dia da competência; dono = dono do contrato.
 * Dados SINTETICOS (Suporte técnico, LC 116 01.07, R$ 1.500,00; ISS 2% da regra de operação SINTETICA).
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-h1', companyId: 'company-SINTETICO-h1-A' };
let h: SalesFiscalHarness;

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
});

describe('F4-H1: nota do ciclo do contrato', () => {
  it('ciclo de contrato gera NFS-e com a competência do ciclo', async () => {
    const { contract, billing, sale } = await h.contractCycle('2026-11');
    const origin = { kind: 'contrato_ciclo' as const, id: contractCycleOriginId(contract.id, billing.id) };
    const preview = await h.service.preview(h.actor(), origin, { type: 'nfse' });
    expect(preview).toMatchObject({ factDate: '2026-11-01', serviceCompetenceDate: '2026-11-01',
      origin: { kind: 'contrato_ciclo', id: origin.id, label: `Contrato nº ${contract.number} — competência 2026-11` } });
    expect(preview.preview.totals.iss.amountCents).toBe(3000);
    const issued = await h.service.issue(h.actor(), origin, { type: 'nfse', previewHash: preview.previewHash, idempotencyKey: 'chave-contrato-h1-SINTETICO-01' });
    expect(issued.document).toMatchObject({ type: 'nfse', status: 'autorizada', factDate: '2026-11-01', originOwnerId: contract.ownerId,
      origin: { kind: 'contrato_ciclo', id: origin.id } });
    expect(h.links.rows).toEqual([expect.objectContaining({ originKind: 'contrato_ciclo', salesDocumentId: sale.id, contractId: contract.id,
      contractBillingId: billing.id, posSaleId: null })]);
    // A venda gerada pela cobrança mostra a nota (pelo vínculo) e fica travada.
    expect((await h.sales.fiscalView(SCOPE, sale)).live.map((document) => document.id)).toEqual([issued.document.id]);
    expect(await failure(h.sales.cancel(h.salesContext(), sale.id, { reason: 'SINTETICO' }))).toMatchObject({ code: 'SALE_LOCKED_BY_FISCAL_DOCUMENT' });
  });

  it('ciclo sem cobrança gerada (cancelada) → 409 CONTRACT_CYCLE_NOT_BILLED; id fora do formato → 404', async () => {
    const { contract, billing } = await h.contractCycle('2026-11');
    await h.contracts.transaction((tx) => h.contracts.updateBilling(tx, SCOPE, billing.id, { status: 'cancelada' }, 'sistema'));
    expect(await failure(h.service.preview(h.actor(), { kind: 'contrato_ciclo', id: contractCycleOriginId(contract.id, billing.id) }, { type: 'nfse' })))
      .toMatchObject({ code: 'CONTRACT_CYCLE_NOT_BILLED', statusCode: 409 });
    expect(await failure(h.service.preview(h.actor(), { kind: 'contrato_ciclo', id: contract.id }, { type: 'nfse' })))
      .toMatchObject({ code: 'FISCAL_ORIGIN_NOT_FOUND', statusCode: 404 });
    expect(parseContractCycleOriginId(`${contract.id}:${billing.id}:x`)).toBeNull();
  });

  it('F4-FIX-DS-D (item 10): cobrança cancelada enquanto a emissão esperava a trava da venda → CONTRACT_CYCLE_NOT_BILLED', async () => {
    const { contract, billing } = await h.contractCycle('2026-11');
    const sources = inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts });
    // A venda é lida (no Postgres, com a trava) entre a 1ª leitura da cobrança e a releitura: o cancelamento entra aí.
    const racing = {
      ...sources,
      sale: async (tx: unknown, scope: typeof SCOPE, id: string) => {
        await h.contracts.transaction((inner) => h.contracts.updateBilling(inner, SCOPE, billing.id, { status: 'cancelada' }, 'sistema'));
        return sources.sale(tx, scope, id);
      },
    };
    const reader = createContractOriginReader(racing, { enrichers: [] });
    expect(await failure(reader.read(undefined, SCOPE, { kind: 'contrato_ciclo', id: contractCycleOriginId(contract.id, billing.id) }, { actorId: 'user-dono' })))
      .toMatchObject({ code: 'CONTRACT_CYCLE_NOT_BILLED', statusCode: 409 });
  });

  it('enriquecedores do ciclo (junção da M5/M6) acrescentam dados em payload.enrichments', async () => {
    const { contract, billing } = await h.contractCycle('2026-11');
    const seen: string[] = [];
    const enricher: FiscalOriginEnricher = {
      name: 'telecom-SINTETICO',
      async enrich(_tx, _scope, input) {
        seen.push(input.billing.competence);
        return { periodo: input.billing.competence };
      },
    };
    const reader = createContractOriginReader(inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts }),
      { enrichers: [enricher] });
    const snapshot = await reader.read(undefined, SCOPE, { kind: 'contrato_ciclo', id: contractCycleOriginId(contract.id, billing.id) }, { actorId: 'user-dono' });
    expect(seen).toEqual(['2026-11']);
    expect(snapshot.payload).toMatchObject({ enrichments: { 'telecom-SINTETICO': { periodo: '2026-11' } } });
  });
});
