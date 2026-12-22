/**
 * F4-M1: emissão de CT-e de ponta a ponta SEM banco e SEM rede real — prestação (memória) → serviço de emissão da D4
 * (memória) → compositor do CT-e com o cálculo SINTETICO → adaptador v2 do `open_notas_br` → simulador local 4680.
 * Simulação nunca vale como nota (ambiente `simulacao`, autoridade `simulador`).
 */
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../../api/src/fiscal/issuance/index.js';
import { OpenNotasV2Adapter } from '../../api/src/fiscal/providers/open-notas/index.js';
import {
  TransportServiceService,
  createCteDocumentComposer,
  createCteOriginReader,
  routeFiscalOriginReaders,
} from '../../api/src/fiscal/transport/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../../scripts/simuladores/open-notas-simulador.js';
import { calculations, fakeQuota } from './fiscal-issuance-fakes.js';
import { RNTRC_SINTETICO } from './open-notas-contrato.js';
import { CNPJ_EMITENTE, COMPANY_A, TENANT, actor, syntheticTransportTax, transportBackend } from './transport-fixtures.js';

import type { FiscalActorContext, FiscalAuditEventInput, FiscalProviderResolver } from '../../api/src/fiscal/issuance/index.js';
import type { ProviderContext } from '../../api/src/fiscal/providers/index.js';
import type { TransportTaxPort } from '../../api/src/fiscal/transport/index.js';

export const SIM_API_KEY = 'onb-SINTETICO-chave-m1-transporte-0001';

export async function startTransportSimulator(): Promise<OpenNotasSimulator> {
  return startOpenNotasSimulator({ tenants: [{ apiKey: SIM_API_KEY, cnpj: CNPJ_EMITENTE }] });
}

export function simulatorContext(simulator: OpenNotasSimulator, establishmentId: string): ProviderContext {
  return {
    tenantId: TENANT, companyId: COMPANY_A, establishmentId, emitterCnpj: CNPJ_EMITENTE, environment: 'simulacao',
    // R27-B0: o emissor exige o RNTRC no pedido; o do cadastro do estabelecimento vem na credencial da chamada.
    credential: { apiKey: SIM_API_KEY, baseUrl: simulator.url, registrations: { rntrc: RNTRC_SINTETICO } },
  };
}

export function transportHarness(simulator: OpenNotasSimulator, options: { taxes?: TransportTaxPort } = {}) {
  const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
  const transport = transportBackend();
  const services = new TransportServiceService({ backend: transport, clock });
  const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const providers: FiscalProviderResolver = {
    async forIssue(_scope, input) {
      return { client: adapter, providerId: 'open_notas_br', environment: 'simulacao', context: simulatorContext(simulator, input.establishmentId) };
    },
    async forDocument(_scope, doc) {
      return { client: adapter, providerId: 'open_notas_br', environment: doc.environment, context: simulatorContext(simulator, doc.establishmentId) };
    },
  };
  const backend = inMemoryFiscalIssuanceBackend();
  const issuance = new FiscalIssuanceService({
    backend,
    origins: routeFiscalOriginReaders({ prestacao_transporte: createCteOriginReader(transport.repository) }),
    composer: createCteDocumentComposer({ taxes: options.taxes ?? syntheticTransportTax() }),
    calculations: calculations(),
    providers,
    quota: fakeQuota(),
    clock,
  });
  const audits: FiscalAuditEventInput[] = [];
  const fiscalCtx = (overrides: Partial<FiscalActorContext> = {}): FiscalActorContext => ({
    tenantId: TENANT, companyId: COMPANY_A, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false,
    audit: async (event) => { audits.push(event); }, ...overrides,
  });
  return { clock, transport, services, adapter, providers, backend, issuance, audits, fiscalCtx, transportCtx: actor() };
}
