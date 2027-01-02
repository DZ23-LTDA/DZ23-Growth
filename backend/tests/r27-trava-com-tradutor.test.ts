import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createDceFiscalDocumentComposer, createDceOriginReader } from '../api/src/fiscal/dce/index.js';
import { createNfgasComposer } from '../api/src/fiscal/gas/index.js';
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { createMdfeDocumentComposer, createMdfeOriginReader } from '../api/src/fiscal/manifest/index.js';
import { contractCycleOriginId } from '../api/src/fiscal/origins/index.js';
import { DOCUMENT_KINDS } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { OPEN_NOTAS_V2_ROUTE } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { createNfcomComposer } from '../api/src/fiscal/telecom/index.js';
import { TransportServiceService, createCteDocumentComposer, createCteOriginReader } from '../api/src/fiscal/transport/index.js';
import { conferirContrato } from '../scripts/simuladores/open-notas/envelope.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_SINTETICO, documentoV2 } from './fixtures/open-notas/documentos-v2.js';
import { DCE_ESTABLISHMENT_ID, DCE_ISSUER_CNPJ } from './helpers/dce-fixtures.js';
import { DCE_SCOPE, dceHarness, declarationInput } from './helpers/dce-harness.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { SINTETICO_CONNECTION_REF, SINTETICO_EST, calculations, fakeComposer, fakeQuota } from './helpers/fiscal-issuance-fakes.js';
import { COMPANY_A as COMPANY_MDFE, EST_A as EST_MDFE, TENANT as TENANT_MDFE, cargaPropriaInput, manifestCtx, mdfeHarness, seedFleet } from './helpers/manifest-fixtures.js';
import { RNTRC_SINTETICO, configFiscal, nfgasCompleta } from './helpers/open-notas-contrato.js';
import { NFE_RULE, NFSE_RULE, NOW, matrizSintetica, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { COMPANY_A as COMPANY_CTE, EST_A as EST_CTE, TENANT as TENANT_CTE, actor as transportActor, cargaInput, osInput, simplificadoInput, syntheticTransportTax,
  transportBackend } from './helpers/transport-fixtures.js';
import { BARCODE, gasHarness, telecomHarness, utilityEngine } from './helpers/utility-fixtures.js';

import type { FiscalActorContext, FiscalDocumentComposer, FiscalDocumentType, FiscalOriginReader, FiscalOriginSnapshot, FiscalProviderResolver, FiscalScope } from '../api/src/fiscal/issuance/index.js';
import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

// O arquivo entregue abre a homologação de 2027 (r27-trava-ambiente.test.ts). Aqui se prova a trava: sem linha para operação de 2027, nada passa.
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => {
  const file = (await original<{ default: Record<string, unknown> }>()).default;
  return { default: { ...file, liberacoes: [] } };
});

/*
 * JUNCAO-R27-W1: a trava (A1) e o tradutor para o contrato publicado do emissor (B0), que nunca tinham rodado juntos. Aqui o emissor é o
 * adaptador de verdade falando por HTTP com o simulador conferido contra o contrato do `open_notas_br`. Em TODO modelo e em todo caminho:
 *   - fato de 2027: 409 da trava, com o simulador sem receber NENHUM pedido (nem de capacidade) e o emissor nem escolhido;
 *   - fato de 2026: o que chega ao emissor é o corpo do contrato, nunca o envelope interno; o que ele não faz é recusado com o motivo.
 * Dados SINTETICOS, sem rede externa.
 */
const CNPJ_MATRIZ = '12345678000195';
const FACT_2026 = '2026-12-31';
const FACT_2027 = '2027-01-01';
const KEY_OF = (cnpj: string) => `onb-SINTETICO-trava-tradutor-${cnpj}`;
const SCOPE: FiscalScope = { tenantId: 'tenant-SINTETICO-trava-tradutor', companyId: 'company-SINTETICO-trava-tradutor' };

let simulator: OpenNotasSimulator;
beforeAll(async () => {
  simulator = await startOpenNotasSimulator({
    tenants: [...new Set([CNPJ_MATRIZ, CNPJ_SINTETICO, DCE_ISSUER_CNPJ])].map((cnpj) => ({ apiKey: KEY_OF(cnpj), cnpj, configFiscal: configFiscal('5208707', false) })),
  });
});
afterAll(async () => { await simulator.close(); });

let seq = 0;
const key = () => `chave-trava-tradutor-SINTETICO-${String(++seq).padStart(4, '0')}`;

function resolver(cnpj: string): FiscalProviderResolver & { chosen: number } {
  const client = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const context = (scope: FiscalScope, establishmentId: string): ProviderContext => ({
    tenantId: scope.tenantId, companyId: scope.companyId, establishmentId, emitterCnpj: cnpj, environment: 'simulacao',
    credential: { apiKey: KEY_OF(cnpj), baseUrl: simulator.url, connectionRef: SINTETICO_CONNECTION_REF, registrations: { rntrc: RNTRC_SINTETICO } },
  });
  const self = {
    chosen: 0,
    async forIssue(scope: FiscalScope, input: { establishmentId: string }) {
      self.chosen += 1;
      return { client, providerId: client.id, environment: 'simulacao' as const, context: context(scope, input.establishmentId) };
    },
    async forDocument(scope: FiscalScope, doc: { establishmentId: string }) {
      return { client, providerId: client.id, environment: 'simulacao' as const, context: context(scope, doc.establishmentId) };
    },
  };
  return self as unknown as FiscalProviderResolver & { chosen: number };
}

const actorOf = (scope: FiscalScope): FiscalActorContext => ({ ...scope, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined });

type Emission = { providers: { chosen: number }; emit: () => Promise<{ document: { status: string; rejection?: { code: string; message: string } | null } }> };

/** Fato de 2027: a trava recusa antes de escolher o emissor, e o emissor não recebe nada. */
async function expectLocked(type: FiscalDocumentType, { providers, emit }: Emission, factDate = FACT_2027) {
  const before = simulator.requests.length;
  await expect(emit(), type).rejects.toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', statusCode: 409, details: { factDate, model: type } });
  expect(simulator.requests.length, `${type}: nenhum pedido ao emissor`).toBe(before);
  expect(providers.chosen, `${type}: emissor nem escolhido`).toBe(0);
}

/** `sent`: autorizada. `refused`: o DZ23 recusa antes de sair. `refusedByIssuer`: o pedido sai certo e o emissor diz que não faz. */
type Outcome = { sent: true } | { refused: RegExp } | { refusedByIssuer: RegExp };
/** Fato de 2026: o pedido que sai é o do contrato publicado; o que o emissor não faz para antes, com o motivo. */
async function expectTranslated(type: FiscalDocumentType, { providers, emit }: Emission, outcome: Outcome) {
  const before = simulator.requests.length;
  const { document } = await emit();
  const posts = simulator.requests.slice(before).filter((request) => request.method === 'POST');
  expect(providers.chosen).toBe(1);
  if ('refused' in outcome) {
    expect(posts, `${type}: recusado antes de sair`).toEqual([]);
    expect(document.status, JSON.stringify(document.rejection)).toMatch(/^(?:erro_envio|rejeitada)$/u);
    expect(document.rejection?.message, type).toMatch(outcome.refused);
    return;
  }
  if ('refusedByIssuer' in outcome) {
    expect(document.status).toBe('erro_envio');
    expect(document.rejection?.message, type).toMatch(outcome.refusedByIssuer);
  } else expect(document.status, JSON.stringify(document.rejection)).toBe('autorizada');
  expect(posts.map((request) => request.path)).toEqual([`/v2/${OPEN_NOTAS_V2_ROUTE[type]}/documentos`]);
  const body = posts[0]!.body as Record<string, unknown>;
  expect(() => conferirContrato('POST', posts[0]!.path, body), type).not.toThrow();
  // O envelope interno, que o emissor recusava em todo modelo antes da B0, não passa no mesmo conferidor.
  expect(() => conferirContrato('POST', posts[0]!.path, { formato: 'dz23-documento-fiscal/1', documento: { det: [] }, emitente: { CNPJ: CNPJ_MATRIZ } }), type).toThrow();
}

/* ---------------------------------- os 11 modelos, um por um ---------------------------------- */

describe('trava + tradutor: todo modelo', () => {
  function anyModel(type: FiscalDocumentType, factDate: string, issuedAt: string): Emission {
    const composer = fakeComposer();
    const document = type === 'nfgas' ? nfgasCompleta(documentoV2(type)) : documentoV2(type);
    const withDocument: FiscalDocumentComposer = { compose: async (tx, input) => ({ ...await composer.compose(tx, input), document }) };
    const origins: FiscalOriginReader = { async read(_tx, _scope, origin, actor) {
      return { kind: origin.kind, id: origin.id, ownerUserId: actor.actorId, factDate, recipientPartyId: null, referencedDocumentId: null, payload: {} };
    } };
    const providers = resolver(CNPJ_SINTETICO);
    const service = new FiscalIssuanceService({ backend: inMemoryFiscalIssuanceBackend(), origins, composer: withDocument, calculations: calculations(), providers, quota: fakeQuota(),
      clock: { now: () => new Date(issuedAt) } });
    return { providers, emit: () => service.issue(actorOf(SCOPE), { origin: { kind: 'manual', id: randomUUID() }, type, establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey: key() }) };
  }

  it.each([...DOCUMENT_KINDS])('%s: 01/01/2027 travado, sem um pedido sequer', async (type) => {
    await expectLocked(type, anyModel(type, FACT_2027, '2027-01-01T12:00:00.000Z'));
  });

  it.each([...DOCUMENT_KINDS])('%s: operação de 31/12/2026 emitida em 01/01/2027 travada, sem um pedido sequer (R-27-25)', async (type) => {
    await expectLocked(type, anyModel(type, FACT_2026, '2027-01-01T12:00:00.000Z'), FACT_2026);
  });

  it.each([...DOCUMENT_KINDS])('%s: 31/12/2026 sai no formato do contrato (a NFS-e municipal é recusada: o emissor não a tem)', async (type) => {
    await expectTranslated(type, anyModel(type, FACT_2026, '2026-12-31T12:00:00.000Z'), type === 'nfse' ? { refused: /NFS-e municipal ainda não tem emissor/u } : { sent: true });
  });
});

/* ---------------------------------- os caminhos, com as peças reais ---------------------------------- */

describe('trava + tradutor: venda, caixa, contrato e OS', () => {
  async function env() {
    const providers = resolver(CNPJ_MATRIZ);
    const h = await salesFiscalHarness(SCOPE, { providers });
    h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
    /** 2026: prévia e emissão, como a tela faz. 2027: sem prévia (a regra de 2027 não está carregada); a trava responde antes dela. */
    const via = (origin: { kind: 'venda' | 'contrato_ciclo' | 'pdv'; id: string }, type: FiscalDocumentType, year: 2026 | 2027): Emission => ({ providers, emit: async () => {
      const previewHash = year === 2027 ? 'a'.repeat(64) : (await h.service.preview(h.actor(), origin, { type })).previewHash;
      return h.service.issue(h.actor(), origin, { type, previewHash, idempotencyKey: key() });
    } });
    const saleOn = async (issueDate: string, itemId: string, rule: string, extra: Record<string, unknown> = {}) => {
      const prepared = await h.sales.prepareConfirmedSale(h.salesContext(), { idempotencyKey: key(), origin: 'manual', partyId: h.cliente.id, issueDate,
        items: [{ itemId, quantity: '1', unitPriceCents: 100_000 }], fiscalOperationRuleId: rule, ...extra } as Parameters<typeof h.sales.prepareConfirmedSale>[1]);
      return h.store.transaction(SCOPE, (tx) => h.sales.confirmPreparedSaleInTransaction(tx, h.salesContext(), prepared));
    };
    return { h, via, saleOn };
  }

  it('venda → NF-e', async () => {
    const { h, via, saleOn } = await env();
    await expectLocked('nfe', via({ kind: 'venda', id: (await saleOn(FACT_2027, h.mesa.id, NFE_RULE)).id }, 'nfe', 2027));
    await expectTranslated('nfe', via({ kind: 'venda', id: (await saleOn(FACT_2026, h.mesa.id, NFE_RULE)).id }, 'nfe', 2026), { sent: true });
  });

  it('OS faturada e contrato → NFS-e municipal: 2027 travada; 2026 recusada com o motivo, sem sair', async () => {
    for (const make of ['os', 'contrato'] as const) {
      for (const year of [2027, 2026] as const) {
        const { h, via, saleOn } = await env();
        let origin: { kind: 'venda' | 'contrato_ciclo'; id: string };
        if (make === 'os') {
          origin = { kind: 'venda', id: (await saleOn(year === 2027 ? FACT_2027 : FACT_2026, h.suporte.id, NFSE_RULE, { origin: 'ordem_servico', serviceOrderId: randomUUID() })).id };
        } else {
          const { contract, billing } = await h.contractCycle(year === 2027 ? '2027-01' : '2026-12');
          origin = { kind: 'contrato_ciclo', id: contractCycleOriginId(contract.id, billing.id) };
        }
        if (year === 2027) await expectLocked('nfse', via(origin, 'nfse', year));
        else await expectTranslated('nfse', via(origin, 'nfse', year), { refused: /NFS-e municipal ainda não tem emissor/u });
      }
    }
  });

  it('caixa → NFC-e', async () => {
    const { posMirrorSaleId } = await import('../api/src/pos/pos-sales.bridge.js');
    for (const [year, issueDate] of [[2027, FACT_2027], [2026, FACT_2026]] as const) {
      const { h, via } = await env();
      const posSaleId = randomUUID();
      await h.posSale(posSaleId, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }], h.cliente.id);
      const mirror = (await h.salesRepository.get(SCOPE, posMirrorSaleId(SCOPE, posSaleId)))!;
      h.salesRepository.get = async () => ({ ...mirror, issueDate });
      h.posMoments.delete(posSaleId); // sem a hora no caixa, vale o dia do espelho
      if (year === 2027) await expectLocked('nfce', via({ kind: 'pdv', id: posSaleId }, 'nfce', year));
      else await expectTranslated('nfce', via({ kind: 'pdv', id: posSaleId }, 'nfce', year), { sent: true });
    }
  });
});

describe('trava + tradutor: transporte, manifesto, declaração, NFCom e NFGas', () => {
  function direct(scope: FiscalScope, cnpj: string, origins: FiscalOriginReader, composer: FiscalDocumentComposer) {
    return (origin: { kind: FiscalOriginSnapshot['kind']; id: string }, type: FiscalDocumentType, establishmentId: string): Emission => {
      const providers = resolver(cnpj);
      const issuance = new FiscalIssuanceService({ backend: inMemoryFiscalIssuanceBackend(), origins, composer, calculations: calculations(), providers, quota: fakeQuota(), clock: { now: () => new Date(NOW) } });
      return { providers, emit: async () => {
        const snapshot = await origins.read(undefined, scope, origin, { actorId: 'dono-1' });
        const previewHash = snapshot.factDate >= FACT_2027 ? 'a'.repeat(64)
          : (await composer.compose(undefined, { scope, actorId: 'dono-1', origin: snapshot, type, purpose: 'normal', establishmentId, knownAt: new Date(NOW) })).previewHash;
        return issuance.issue(actorOf(scope), { origin, type, establishmentId, previewHash, idempotencyKey: key() });
      } };
    };
  }

  it('CT-e, CT-e Simplificado e CT-e OS (o de pessoas para na falta do TAF)', async () => {
    const backend = transportBackend();
    const services = new TransportServiceService({ backend, clock: { now: () => new Date(NOW) } });
    const emission = direct({ tenantId: TENANT_CTE, companyId: COMPANY_CTE }, CNPJ_SINTETICO, createCteOriginReader(backend.repository), createCteDocumentComposer({ taxes: syntheticTransportTax() }));
    for (const [type, input, outcome] of [['cte', cargaInput, { sent: true }], ['cte_simplificado', simplificadoInput, { sent: true }], ['cteos', osInput, { refused: /TAF/u }]] as const) {
      const create = async (factDate: string) => (await services.create(transportActor(), { ...input({ factDate }), idempotencyKey: key() })).service.id;
      await expectLocked(type, emission({ kind: 'prestacao_transporte', id: await create(FACT_2027) }, type, EST_CTE));
      await expectTranslated(type, emission({ kind: 'prestacao_transporte', id: await create(FACT_2026) }, type, EST_CTE), outcome);
    }
  });

  it('MDF-e de carga própria', async () => {
    const harness = mdfeHarness();
    const fleet = await seedFleet(harness.manifests);
    const emission = direct({ tenantId: TENANT_MDFE, companyId: COMPANY_MDFE }, CNPJ_SINTETICO, createMdfeOriginReader(harness.manifests), createMdfeDocumentComposer());
    const create = async (factDate: string) => (await harness.service.create(manifestCtx(), {
      ...cargaPropriaInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id }, { factDate }), idempotencyKey: key() })).manifest.id;
    await expectLocked('mdfe', emission({ kind: 'manifesto', id: await create(FACT_2027) }, 'mdfe', EST_MDFE));
    await expectTranslated('mdfe', emission({ kind: 'manifesto', id: await create(FACT_2026) }, 'mdfe', EST_MDFE), { sent: true });
  });

  it('DC-e: com NCM sai; sem NCM é recusada antes', async () => {
    const dce = dceHarness();
    const emission = direct(DCE_SCOPE, DCE_ISSUER_CNPJ, createDceOriginReader({ backend: dce.backend }),
      createDceFiscalDocumentComposer({ capabilities: dce.capabilities, environment: { environmentFor: async () => 'simulacao' } }));
    const items = declarationInput().items.map((item) => ({ ...item, ncm: item.ncm ?? '69120000' }));
    const create = async (factDate: string, extra = {}) => (await dce.service.create(dce.actor(), declarationInput({ factDate, ...extra }))).id;
    await expectLocked('dce', emission({ kind: 'declaracao_conteudo', id: await create(FACT_2027, { items }) }, 'dce', DCE_ESTABLISHMENT_ID));
    await expectTranslated('dce', emission({ kind: 'declaracao_conteudo', id: await create(FACT_2026, { items }) }, 'dce', DCE_ESTABLISHMENT_ID), { sent: true });
    await expectTranslated('dce', emission({ kind: 'declaracao_conteudo', id: await create(FACT_2026) }, 'dce', DCE_ESTABLISHMENT_ID), { refused: /NCM/u });
  });

  it('NFCom de São Paulo e NFGas sem os dados novos: 2027 travadas; 2026 recusadas com o motivo', async () => {
    for (const [competence, locked] of [['2027-01', true], ['2026-12', false]] as const) {
      const telecom = await telecomHarness(SCOPE);
      const cycle = await telecom.cycle(competence, [{ itemId: telecom.internet.id, quantity: '1', unitPriceCents: 9_990 }]);
      telecom.setup(cycle);
      const nfcom = direct(SCOPE, CNPJ_MATRIZ, telecom.reader, createNfcomComposer({ drafts: telecom.drafts, engine: utilityEngine(SCOPE, telecom.context) }))(cycle.origin, 'nfcom', MATRIZ);
      if (locked) await expectLocked('nfcom', nfcom);
      else await expectTranslated('nfcom', nfcom, { refusedByIssuer: /não diz qual autorizador atende/u });

      const gas = await gasHarness(SCOPE);
      const billed = await gas.cycle(competence, '50.5000');
      gas.repository.seedBillingCode(SCOPE, billed.sale.id, BARCODE);
      const unit = gas.repository.seedUnit(SCOPE, { contractId: billed.contract.id, productId: gas.gas.id, unitCode: 'INST-0001', installationType: '1', consumptionClass: '03',
        classDescription: null, serviceAddressCityIbge: '3550308', cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-1' } });
      gas.repository.seedReading(SCOPE, { unitId: unit.id, previousReadOn: locked ? '2026-12-01' : '2026-11-01', previousDec: '1200.0000', readOn: locked ? '2027-01-02' : '2026-12-02', currentDec: '1250.5000',
        correctionFactorDec: null, nextReadOn: locked ? '2027-02-01' : '2027-01-02' });
      const nfgas = direct(SCOPE, CNPJ_MATRIZ, gas.reader, createNfgasComposer({ drafts: gas.drafts, engine: utilityEngine(SCOPE, gas.context) }))(billed.origin, 'nfgas', MATRIZ);
      if (locked) await expectLocked('nfgas', nfgas);
      else await expectTranslated('nfgas', nfgas, { refused: /coordenada|latGPS|banco|histórico/iu });
    }
  });
});
