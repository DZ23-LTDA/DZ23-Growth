import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { withOriginDrafts } from '../api/src/fiscal/origins/origin-composer.js';

import type { Establishment } from '../api/src/establishments/establishment.types.js';
import type { FiscalDocumentComposer, FiscalOriginSnapshot } from '../api/src/fiscal/issuance/fiscal-document.types.js';
import type { OriginFiscalPayload } from '../api/src/fiscal/origins/origin.types.js';
import type { OperationRule } from '../api/src/fiscal/profile/fiscal-profile.types.js';

/*
 * F4-FIX-O7 (item 5): (a) as origens não dependem do módulo de transporte — o `dhEmi` no fuso do estabelecimento sai de
 * um utilitário neutro do fiscal; (b) o compositor da emissão lê o estabelecimento UMA vez (o rascunho fiscal já o leu).
 * Dados SINTETICOS.
 */
const SRC = new URL('../api/src/fiscal/', import.meta.url);
const source = (path: string) => readFileSync(new URL(path, SRC), 'utf8');

describe('F4-FIX-O7 item 5a: dhEmi fora do módulo de transporte', () => {
  it('origins/ não importa nada de transport/', () => {
    for (const file of ['origins/origin-identification.ts', 'origins/origin-composer.ts']) {
      expect(source(file), file).not.toMatch(/from '\.\.\/transport\//u);
    }
  });

  it('o utilitário neutro dá o instante no fuso do estabelecimento (com o deslocamento)', async () => {
    const { dhEmiFor } = await import('../api/src/fiscal/dh-emi.js');
    expect(dhEmiFor(new Date('2026-12-11T15:04:05.678Z'), 'America/Sao_Paulo')).toBe('2026-12-11T12:04:05-03:00');
    expect(dhEmiFor(new Date('2026-12-11T15:04:05.000Z'), 'America/Manaus')).toBe('2026-12-11T11:04:05-04:00');
  });
});

describe('F4-FIX-O7 item 5b: o compositor lê o estabelecimento uma vez', () => {
  const EST = '11111111-1111-4111-8111-111111111111';
  const establishment = {
    id: EST, name: 'Matriz SINTETICO', active: true, missingFiscalData: [], uf: 'SP', cityIbge: '3550308', cnpj: '11222333000181',
    stateRegistration: '110042490114', municipalRegistration: null, timeZone: 'America/Sao_Paulo',
    address: { street: 'Rua SINTETICA', number: '10', complement: null, district: 'Centro', postalCode: '01001000' },
  } as unknown as Establishment;
  const rule = { id: 'regra-nfse', name: 'Prestação SINTETICA', documentType: 'nfse', purpose: 'normal', cfopInternal: null, cfopInterstate: null, cfopExport: null } as unknown as OperationRule;
  const origin: OriginFiscalPayload = {
    label: 'Venda SINTETICO', salesDocumentId: '22222222-2222-4222-8222-222222222222', contractId: null, contractBillingId: null, posSaleId: null,
    operationRuleId: null, operationNature: null,
    recipient: { partyId: '33333333-3333-4333-8333-333333333333', name: 'Cliente SINTETICO', kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '9', finalConsumer: true, gaps: [] },
    items: [{
      itemId: 'linha-servico', catalogItemId: 'cat-servico', group: 'servico', description: 'Serviço SINTETICO', ncm: null, cest: null, origin: 0, nbs: null,
      lc116: '0107', cclasstrib: null, indOp: null, quantity: '1', unitCents: 10_000, discountCents: 0, gaps: [],
    }],
    freightCents: 0, otherCents: 0, totalCents: 10_000, installments: [], serviceCompetenceDate: null, fiscalNotes: null,
  } as unknown as OriginFiscalPayload;
  const snapshot = { kind: 'venda', id: 'origem-sintetica', factDate: '2026-12-10', payload: { origin } } as unknown as FiscalOriginSnapshot;

  it('venda: uma leitura do estabelecimento para o rascunho e a identificação', async () => {
    let reads = 0;
    const base: FiscalDocumentComposer = { compose: async () => ({ document: { itens: [] } }) as never };
    const composer = withOriginDrafts(base, {
      establishment: async () => { reads += 1; return establishment; },
      operationRules: async () => [rule],
    });
    const composition = await composer.compose(null, {
      scope: { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' }, actorId: 'pessoa-sintetica', origin: snapshot, type: 'nfse', purpose: 'normal',
      establishmentId: EST, knownAt: new Date('2026-12-11T15:00:00.000Z'),
    });
    expect(reads).toBe(1);
    expect((composition.document as { identificacao: { dhEmi: string } }).identificacao.dhEmi).toBe('2026-12-11T12:00:00-03:00');
  });
});
