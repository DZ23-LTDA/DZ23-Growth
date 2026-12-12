/**
 * F4-M3: dados SINTETICOS do MDF-e (empresas A e B do teste, estabelecimento em GO, frota e condutores sintéticos, chaves
 * de CT-e e NF-e sintéticas com DV da A6, CPFs sintéticos com DV válido). Nenhum dado real. Inclui o provedor falso com
 * eventos do MDF-e (110112/110114) e a montagem da emissão de ponta a ponta em memória (serviço da D4 + leitor de origem e
 * compositor da M3).
 */
import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../../api/src/fiscal/issuance/index.js';
import { DriverService, VehicleService } from '../../api/src/fiscal/fleet/index.js';
import {
  ManifestService,
  MdfeEventsService,
  createMdfeDocumentComposer,
  createMdfeOriginReader,
  inMemoryManifestBackend,
} from '../../api/src/fiscal/manifest/index.js';
import { chave44Sintetica } from '../fixtures/open-notas/documentos-v2.js';
import { FakeFiscalProvider, authorizedOutcome, calculations, fakeQuota, fakeResolver } from './fiscal-issuance-fakes.js';

import type { FleetActorContext, FleetAuditEvent } from '../../api/src/fiscal/fleet/index.js';
import type { FiscalActorContext, FiscalAuditEventInput, FiscalProviderResolver } from '../../api/src/fiscal/issuance/index.js';
import type { ManifestActorContext, ManifestAuditEvent, ManifestInput, InMemoryManifestSeed } from '../../api/src/fiscal/manifest/index.js';
import type { ModelCapabilities, ProviderCapabilities, ProviderContext, ProviderEventKind, ProviderEventOutcome } from '../../api/src/fiscal/providers/index.js';

export const TENANT = 'tenant-m3-SINTETICO';
export const COMPANY_A = 'empresa-a-m3-SINTETICO';
export const COMPANY_B = 'empresa-b-m3-SINTETICO';
export const EST_A = '0a000000-0000-4000-8000-0000000003a1';
export const EST_B = '0b000000-0000-4000-8000-0000000003b1';
export const CNPJ_EMITENTE = '11222333000181';

export const CONTRATANTE = '3a000000-0000-4000-8000-000000000001';
export const PROPRIETARIO_CPF = '3a000000-0000-4000-8000-000000000002';
export const PESSOA_B = '3b000000-0000-4000-8000-000000000001';

/** CPFs SINTETICOS com DV válido (nunca de pessoa real conhecida). */
export const CPF_1 = '52998224725';
export const CPF_2 = '11144477735';
export const CPF_3 = '12345678909';

export const NFE_1 = chave44Sintetica('55', 301);
export const NFE_2 = chave44Sintetica('55', 302);
export const CTE_1 = chave44Sintetica('57', 311);
export const CTE_2 = chave44Sintetica('57', 312);

export const GOIANIA = '5208707';
export const APARECIDA = '5201405';
export const BRASILIA = '5300108';

const emitter = (id: string, companyId: string) => ({
  tenantId: TENANT, companyId, establishmentId: id, cnpj: CNPJ_EMITENTE, name: 'Transportadora SINTETICA M3', stateRegistration: '101234567', uf: 'GO',
  cityIbge: GOIANIA, street: 'Av. SINTETICA', number: '1', district: 'Setor SINTETICO', postalCode: '74000000', complement: null, timeZone: 'America/Sao_Paulo',
});

function party(partyId: string, name: string, kind: 'cpf' | 'cnpj', document: string, companyId = COMPANY_A) {
  return {
    tenantId: TENANT, companyId, partyId, kind: kind === 'cpf' ? 'pf' as const : 'pj' as const, name, tradeName: null, documentKind: kind, documentValue: document,
    stateRegistration: kind === 'cnpj' ? '109876543' : null, taxpayer: 'contribuinte' as const, email: null, phone: null,
    address: { street: 'Rua SINTETICA', number: '10', complement: null, district: 'Centro', cityIbge: GOIANIA, city: 'Goiania', uf: 'GO', postalCode: '74000000', country: 'BR' },
  };
}

export function manifestSeed(overrides: Partial<InMemoryManifestSeed> = {}): InMemoryManifestSeed {
  return {
    establishments: { [EST_A]: emitter(EST_A, COMPANY_A), [EST_B]: emitter(EST_B, COMPANY_B) },
    parties: {
      [CONTRATANTE]: party(CONTRATANTE, 'Contratante SINTETICO', 'cnpj', '11444777000161'),
      [PROPRIETARIO_CPF]: party(PROPRIETARIO_CPF, 'Proprietario TAC SINTETICO', 'cpf', CPF_3),
      [PESSOA_B]: party(PESSOA_B, 'Pessoa da B SINTETICA', 'cnpj', '11444777000161', COMPANY_B),
    },
    carrier: { [EST_A]: { rntrcConfigured: true } },
    municipalities: { [GOIANIA]: 'Goiania', [APARECIDA]: 'Aparecida de Goiania', [BRASILIA]: 'Brasilia' },
    ...overrides,
  };
}

export type AuditTrail = Array<FleetAuditEvent | ManifestAuditEvent | FiscalAuditEventInput>;

export function fleetCtx(trail: AuditTrail = [], companyId = COMPANY_A, actorId = 'financeiro-1'): FleetActorContext {
  return { tenantId: TENANT, companyId, actorId, audit: async (event) => { trail.push(event); } };
}

export function manifestCtx(trail: AuditTrail = [], options: { companyId?: string; actorId?: string; ownOnly?: boolean } = {}): ManifestActorContext {
  return {
    tenantId: TENANT, companyId: options.companyId ?? COMPANY_A, actorId: options.actorId ?? 'financeiro-1', ownOnly: options.ownOnly ?? false,
    audit: async (event) => { trail.push(event); },
  };
}

export function fiscalCtx(trail: AuditTrail = [], overrides: Partial<FiscalActorContext> = {}): FiscalActorContext {
  return {
    tenantId: TENANT, companyId: COMPANY_A, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false,
    audit: async (event) => { trail.push(event); }, ...overrides,
  };
}

/** Frota SINTETICA da empresa A: tração própria, reboque e três condutores. */
export async function seedFleet(backend: ReturnType<typeof inMemoryManifestBackend>, trail: AuditTrail = []) {
  const clock = { now: () => new Date('2026-12-10T12:00:00.000Z') };
  const vehicles = new VehicleService({ backend: { fleet: backend.fleet, transaction: backend.transaction }, clock });
  const drivers = new DriverService({ backend: { fleet: backend.fleet, transaction: backend.transaction }, clock });
  const ctx = fleetCtx(trail);
  const tractor = (await vehicles.create(ctx, {
    idempotencyKey: 'veiculo-tracao-m3-SINTETICO', establishmentId: EST_A, kind: 'tracao', plate: 'SIM1A23', renavam: '12345678901', tareKg: 8_000,
    capacityKg: 20_000, bodyType: '02', wheelType: '03', ownership: 'proprio', uf: 'GO',
  })).vehicle;
  const trailer = (await vehicles.create(ctx, {
    idempotencyKey: 'veiculo-reboque-m3-SINTETICO', establishmentId: EST_A, kind: 'reboque', plate: 'REB2B34', tareKg: 6_000, capacityKg: 30_000,
    bodyType: '02', ownership: 'proprio', uf: 'GO',
  })).vehicle;
  const driver1 = (await drivers.create(ctx, { idempotencyKey: 'condutor-1-m3-SINTETICO', name: 'Condutor Um SINTETICO', cpf: CPF_1 })).driver;
  const driver2 = (await drivers.create(ctx, { idempotencyKey: 'condutor-2-m3-SINTETICO', name: 'Condutor Dois SINTETICO', cpf: CPF_2 })).driver;
  const driver3 = (await drivers.create(ctx, { idempotencyKey: 'condutor-3-m3-SINTETICO', name: 'Condutor Tres SINTETICO', cpf: CPF_3 })).driver;
  return { vehicles, drivers, tractor, trailer, driver1, driver2, driver3 };
}

/** Manifesto de carga própria GO→DF: duas NF-e em Brasília, um condutor (SINTETICO). */
export function cargaPropriaInput(ids: { tractor: string; driver: string }, overrides: Partial<ManifestInput> = {}): ManifestInput {
  return {
    establishmentId: EST_A, emitterType: 'carga_propria', startUf: 'GO', endUf: 'DF', route: [], loadingCities: [GOIANIA],
    unloading: [{ cityIbge: BRASILIA, cteKeys: [], nfeKeys: [NFE_1, NFE_2] }], vehicleId: ids.tractor, trailerIds: [], driverIds: [ids.driver],
    contractorPartyIds: [], cargo: { valueCents: 1_500_000, quantityDec: '12500.5', unit: 'KG', predominantProduct: 'Produtos SINTETICOS', cargoType: '05', ncm: null },
    insurance: [], factDate: '2026-12-10', ...overrides,
  };
}

/** Manifesto de carga própria com carregamento posterior (indCarregaPosterior = 1): Goiânia → Goiânia, sem documentos (F21–F27). */
export function carregamentoPosteriorInput(ids: { tractor: string; driver: string }, overrides: Partial<ManifestInput> = {}): ManifestInput {
  return cargaPropriaInput(ids, {
    laterLoading: true, startUf: 'GO', endUf: 'GO', loadingCities: [GOIANIA], unloading: [{ cityIbge: GOIANIA, cteKeys: [], nfeKeys: [] }], ...overrides,
  });
}

/** Manifesto de prestador de serviço GO→GO com dois CT-e, seguro e contratante (SINTETICO). */
export function prestadorInput(ids: { tractor: string; driver: string; trailer?: string }, overrides: Partial<ManifestInput> = {}): ManifestInput {
  return {
    establishmentId: EST_A, emitterType: 'prestador_servico', carrierType: 'etc', startUf: 'GO', endUf: 'GO', route: [], loadingCities: [GOIANIA],
    unloading: [{ cityIbge: APARECIDA, cteKeys: [CTE_1, CTE_2], nfeKeys: [] }], vehicleId: ids.tractor, trailerIds: ids.trailer ? [ids.trailer] : [],
    driverIds: [ids.driver], contractorPartyIds: [CONTRATANTE],
    cargo: { valueCents: 900_000, quantityDec: '8000', unit: 'KG', predominantProduct: 'Carga geral SINTETICA', cargoType: '05', ncm: null },
    insurance: [{ responsible: 'emitente', insurerName: 'Seguradora SINTETICA', insurerCnpj: '11222333000181', policy: 'AP-0001', endorsements: ['AV-0001'] }],
    factDate: '2026-12-10', ...overrides,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Provedor falso com eventos do MDF-e
 * ---------------------------------------------------------------------------------------------- */

const mdfeCapabilities = (events: ProviderEventKind[]): ModelCapabilities => ({ events, voidNumbers: { available: false, until: null }, received: false, contingency: ['offline'], pdf: true });

export class FakeMdfeProvider extends FakeFiscalProvider {
  readonly events: Array<{ kind: ProviderEventKind; idempotencyKey: string; data: Readonly<Record<string, unknown>>; reference: string }> = [];
  eventScript: (kind: ProviderEventKind, call: number) => ProviderEventOutcome = (kind) => registeredEvent(kind);
  openManifests: Array<{ reference: string; accessKey: string; issuedAt: string }> | null = null;
  supportedEvents: ProviderEventKind[] = ['cancelamento', 'encerramento', 'inclusao_condutor', 'inclusao_dfe'];

  override capabilities(): ProviderCapabilities {
    return { ...super.capabilities(), byModel: { mdfe: mdfeCapabilities(this.supportedEvents) } };
  }

  async registerEvent(_ctx: ProviderContext, req: { type: string; reference: string; kind: ProviderEventKind; idempotencyKey: string; data: Readonly<Record<string, unknown>> }): Promise<ProviderEventOutcome> {
    this.events.push({ kind: req.kind, idempotencyKey: req.idempotencyKey, data: req.data, reference: req.reference });
    return this.eventScript(req.kind, this.events.filter((event) => event.kind === req.kind).length);
  }
}

/** A porta opcional `listOpenManifests` só existe quando o teste liga. */
export function withOpenManifests(provider: FakeMdfeProvider, list: Array<{ reference: string; accessKey: string; issuedAt: string }>): FakeMdfeProvider {
  (provider as unknown as { listOpenManifests: (ctx: ProviderContext, req: { cnpj: string }) => Promise<typeof list> }).listOpenManifests = async () => list;
  return provider;
}

let protocolSeq = 0;
export function registeredEvent(kind: ProviderEventKind): ProviderEventOutcome {
  protocolSeq += 1;
  const tp = kind === 'encerramento' ? '110112' : kind === 'inclusao_condutor' ? '110114' : '110111';
  const protocol = `9${String(500_000 + protocolSeq).padStart(14, '0')}`;
  return { status: 'registrado', protocol, sequence: 1, registeredAt: '2026-12-11T10:00:00-03:00', raw: { estado: 'registrado', prova: { tpEvento: tp, nProt: protocol, cStat: '135' }, marca: 'SINTETICO' } };
}

/* ------------------------------------------------------------------------------------------------
 * Emissão em memória: manifesto → D4 → compositor do MDF-e → provedor falso
 * ---------------------------------------------------------------------------------------------- */

export function mdfeHarness(options: { provider?: FakeMdfeProvider; providers?: FiscalProviderResolver; now?: Date; seed?: InMemoryManifestSeed } = {}) {
  let now = options.now ?? new Date('2026-12-10T15:00:00.000Z');
  const clock = { now: () => new Date(now.getTime()) };
  const setNow = (value: Date) => { now = value; };
  const manifests = inMemoryManifestBackend(options.seed ?? manifestSeed(), {
    establishments: { [EST_A]: { tenantId: TENANT, companyId: COMPANY_A }, [EST_B]: { tenantId: TENANT, companyId: COMPANY_B } },
    partiesWithDocument: { [PROPRIETARIO_CPF]: { tenantId: TENANT, companyId: COMPANY_A }, [CONTRATANTE]: { tenantId: TENANT, companyId: COMPANY_A } },
  });
  const backend = inMemoryFiscalIssuanceBackend();
  manifests.repository.documents = backend.repository;
  const provider = options.provider ?? new FakeMdfeProvider();
  let issued = 0;
  provider.issueScript = (_reference, type) => authorizedOutcome(type, (issued += 1));
  const providers = options.providers ?? fakeResolver(provider);
  const issuance = new FiscalIssuanceService({
    backend, origins: createMdfeOriginReader(manifests), composer: createMdfeDocumentComposer(), calculations: calculations(), providers, quota: fakeQuota(), clock,
  });
  const service = new ManifestService({ backend: manifests, clock });
  const events = new MdfeEventsService({ backend, manifests, providers, clock });
  return { clock, setNow, manifests, backend, provider, providers, issuance, service, events };
}
