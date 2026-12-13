import { describe, expect, it } from 'vitest';

import { buildOriginDraft } from '../api/src/fiscal/origins/origin-composer.js';
import { DEFAULT_OPERATION_RULES } from '../api/src/fiscal/profile/index.js';

import type { Establishment } from '../api/src/establishments/establishment.types.js';
import type { FiscalOriginSnapshot } from '../api/src/fiscal/issuance/fiscal-document.types.js';
import type { OriginDraftDependencies } from '../api/src/fiscal/origins/origin-composer.js';
import type { OriginFiscalPayload, OriginItem } from '../api/src/fiscal/origins/origin.types.js';
import type { OperationRule } from '../api/src/fiscal/profile/fiscal-profile.types.js';

/*
 * FIX-DS-A: compositor do rascunho fiscal da origem (`buildOriginDraft`), sem banco.
 *   A-04: NFS-e Nacional usa a regra de operação de NFS-e quando não há regra própria do modelo (o motor trata os dois
 *         como serviço); com regra própria de NFS-e Nacional, vale a própria.
 *   C-09: o limite de R$ 10.000,00 da NFC-e sem consumidor identificado (Ajuste SINIEF 19/16, cl. 4ª, VII, "a") olha o
 *         valor da nota: itens + frete + outras despesas.
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const EST = '11111111-1111-4111-8111-111111111111';

const establishment = { id: EST, name: 'Matriz SINTETICO', active: true, missingFiscalData: [], uf: 'SP', cityIbge: '3550308' } as unknown as Establishment;

function rule(id: string, documentType: OperationRule['documentType']): OperationRule {
  return { id, name: `Regra ${id}`, documentType, purpose: 'normal', cfopInternal: '5102', cfopInterstate: '6102', cfopExport: null } as unknown as OperationRule;
}

function item(group: OriginItem['group'], overrides: Partial<OriginItem> = {}): OriginItem {
  return {
    itemId: `linha-${group}`, catalogItemId: `cat-${group}`, group, description: `Item ${group} SINTETICO`, ncm: group === 'produto' ? '22030000' : null,
    cest: null, origin: 0, nbs: null, lc116: group === 'servico' ? '0107' : null, cclasstrib: null, indOp: null, quantity: '1', unitCents: 10_000,
    discountCents: 0, gaps: [], ...overrides,
  };
}

function snapshot(kind: FiscalOriginSnapshot['kind'], payload: Partial<OriginFiscalPayload>): FiscalOriginSnapshot {
  const origin: OriginFiscalPayload = {
    label: 'Venda SINTETICO', salesDocumentId: '22222222-2222-4222-8222-222222222222', contractId: null, contractBillingId: null, posSaleId: null,
    operationRuleId: null, operationNature: null,
    recipient: { partyId: '33333333-3333-4333-8333-333333333333', name: 'Cliente SINTETICO', kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '9', finalConsumer: true, gaps: [] },
    items: [item('servico')], freightCents: 0, otherCents: 0, totalCents: 10_000, installments: [], serviceCompetenceDate: null, fiscalNotes: null, ...payload,
  };
  return { kind, id: 'origem-sintetica', factDate: '2026-12-10', payload: { origin } } as unknown as FiscalOriginSnapshot;
}

const deps = (rules: OperationRule[]): OriginDraftDependencies => ({
  establishment: async () => establishment,
  operationRules: async () => rules,
});

async function gapsOf(promise: Promise<unknown>): Promise<Array<{ code: string }>> {
  try {
    await promise;
  } catch (error) {
    return ((error as { details?: { gaps?: Array<{ code: string }> } }).details?.gaps) ?? [];
  }
  throw new Error('era para recusar');
}

describe('A-04: NFS-e Nacional com a regra de operação de NFS-e', () => {
  it('sem regra de NFS-e Nacional, usa a ÚNICA regra de NFS-e vigente', async () => {
    const draft = await buildOriginDraft(deps([rule('nfse-1', 'nfse'), rule('nfe-1', 'nfe')]), SCOPE, snapshot('venda', {}), 'nfse_nacional', EST);
    expect(draft.operationRuleId).toBe('nfse-1');
  });

  it('regra de NFS-e escolhida na venda vale para a NFS-e Nacional', async () => {
    const draft = await buildOriginDraft(deps([rule('nfse-1', 'nfse'), rule('nfse-2', 'nfse')]), SCOPE, snapshot('venda', { operationRuleId: 'nfse-2' }), 'nfse_nacional', EST);
    expect(draft.operationRuleId).toBe('nfse-2');
  });

  it('com regra própria de NFS-e Nacional, vale a própria (a de NFS-e municipal não cria ambiguidade)', async () => {
    const draft = await buildOriginDraft(deps([rule('nfse-1', 'nfse'), rule('nac-1', 'nfse_nacional')]), SCOPE, snapshot('venda', {}), 'nfse_nacional', EST);
    expect(draft.operationRuleId).toBe('nac-1');
  });

  it('regra de NF-e continua recusada para a NFS-e Nacional', async () => {
    expect(await gapsOf(buildOriginDraft(deps([rule('nfe-1', 'nfe')]), SCOPE, snapshot('venda', { operationRuleId: 'nfe-1' }), 'nfse_nacional', EST)))
      .toEqual([expect.objectContaining({ code: 'OPERATION_RULE_MISSING' })]);
  });
});

describe('F4-FIX-DS-D (M2): empresa nova só com as regras padrão', () => {
  // As regras padrão como a empresa nova as tem (o mesmo conteúdo do backfill e da instalação).
  const defaults = DEFAULT_OPERATION_RULES.map((entry) => ({
    id: entry.key, name: entry.name, documentType: entry.documentType, purpose: entry.purpose,
    cfopInternal: entry.cfopInternal, cfopInterstate: entry.cfopInterstate, cfopExport: entry.cfopExport,
  }) as unknown as OperationRule);

  it('venda de balcão (PDV) gera a NFC-e com a regra padrão "Venda ao consumidor", sem lacuna de regra', async () => {
    const pdv = snapshot('pdv', { recipient: null, items: [item('produto')] });
    await expect(buildOriginDraft(deps(defaults), SCOPE, pdv, 'nfce', EST)).resolves.toMatchObject({ operationRuleId: 'venda_consumidor' });
  });

  it('NFS-e Nacional usa a regra padrão de prestação de serviço', async () => {
    await expect(buildOriginDraft(deps(defaults), SCOPE, snapshot('venda', {}), 'nfse_nacional', EST)).resolves.toMatchObject({ operationRuleId: 'prestacao_servico' });
  });
});

describe('C-09: NFC-e sem consumidor identificado e o limite de R$ 10.000,00', () => {
  const pdv = (freightCents: number, otherCents = 0) => snapshot('pdv', { recipient: null, items: [item('produto', { unitCents: 999_000 })], freightCents, otherCents });

  it('itens R$ 9.990,00 + frete R$ 20,00 sem cliente → CONSUMER_IDENTIFICATION_REQUIRED', async () => {
    expect(await gapsOf(buildOriginDraft(deps([rule('nfce-1', 'nfce')]), SCOPE, pdv(2_000), 'nfce', EST)))
      .toEqual([expect.objectContaining({ code: 'CONSUMER_IDENTIFICATION_REQUIRED' })]);
  });

  it('itens R$ 9.990,00 + outras despesas R$ 10,00 sem cliente → CONSUMER_IDENTIFICATION_REQUIRED', async () => {
    expect(await gapsOf(buildOriginDraft(deps([rule('nfce-1', 'nfce')]), SCOPE, pdv(0, 1_000), 'nfce', EST)))
      .toEqual([expect.objectContaining({ code: 'CONSUMER_IDENTIFICATION_REQUIRED' })]);
  });

  it('itens R$ 9.990,00 + frete R$ 9,99 (nota de R$ 9.999,99) passa sem identificar', async () => {
    await expect(buildOriginDraft(deps([rule('nfce-1', 'nfce')]), SCOPE, pdv(999), 'nfce', EST)).resolves.toMatchObject({ operationRuleId: 'nfce-1' });
  });
});
