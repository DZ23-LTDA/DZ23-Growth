/**
 * F4-M1: dados SINTETICOS das prestações de transporte (empresas A e B do teste, estabelecimento em GO, pessoas com
 * endereço). Nenhum dado real; CNPJ/CPF sintéticos com DV válido; chaves de NF-e sintéticas com DV da A6.
 */
import { taxOf } from '../../shared/src/fiscal-math.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE } from '../../api/src/fiscal/tax-engine/calculation.repository.js';
import { assembleFiscalProviderRuntime } from '../../api/src/fiscal/providers/runtime.js';
import { inMemoryTransportServiceBackend } from '../../api/src/fiscal/transport/index.js';
import { chave44Sintetica } from '../fixtures/open-notas/documentos-v2.js';

import type { FiscalProviderRuntime } from '../../api/src/fiscal/providers/runtime.js';
import type {
  InMemoryTransportSeed,
  TransportActorContext,
  TransportAuditEvent,
  TransportPartySnapshot,
  TransportServiceInput,
  TransportTaxPort,
  TransportTaxResult,
} from '../../api/src/fiscal/transport/index.js';

/** Chaves do leiaute que os testes leem no corpo enviado. */
type TreeKey = 'calculo' | 'id' | 'documento' | 'emitente' | 'ide' | 'rem' | 'dest' | 'toma' | 'toma3' | 'toma4' | 'vPrest' | 'Comp' | 'imp' | 'ICMS'
  | 'IBSCBS' | 'infCTeNorm' | 'infCarga' | 'infDoc' | 'infNFe' | 'infModal' | 'infServico' | 'xDescServ' | 'det' | 'total' | 'nCT' | 'tpCTe'
  | 'vComp_cents' | 'vRec_cents' | 'vTPrest_cents' | 'vTRec_cents' | 'tipo' | 'dados';
/** Árvore JSON solta para ler o corpo enviado nos testes (sem any). */
export type Tree = { [K in TreeKey]: Tree } & Tree[];

export const TENANT = 'tenant-m1-SINTETICO';
export const COMPANY_A = 'empresa-a-m1-SINTETICO';
export const COMPANY_B = 'empresa-b-m1-SINTETICO';
export const EST_A = '0a000000-0000-4000-8000-0000000000a1';
export const EST_B = '0b000000-0000-4000-8000-0000000000b1';
export const CNPJ_EMITENTE = '11222333000181';

export const REMETENTE = '1a000000-0000-4000-8000-000000000001';
export const DESTINATARIO = '1a000000-0000-4000-8000-000000000002';
export const DESTINATARIO_2 = '1a000000-0000-4000-8000-000000000003';
export const TOMADOR_OUTRO = '1a000000-0000-4000-8000-000000000004';
export const PESSOA_B = '1b000000-0000-4000-8000-000000000001';

export const NFE_1 = chave44Sintetica('55', 101);
export const NFE_2 = chave44Sintetica('55', 102);
export const NFE_3 = chave44Sintetica('55', 103);

function party(partyId: string, name: string, cnpj: string, city: string, uf: string, companyId = COMPANY_A,
  taxpayer: TransportPartySnapshot['taxpayer'] = 'contribuinte'): TransportPartySnapshot & { tenantId: string; companyId: string } {
  return {
    tenantId: TENANT, companyId, partyId, kind: 'pj', name, tradeName: null, documentKind: 'cnpj', documentValue: cnpj,
    stateRegistration: taxpayer === 'contribuinte' ? '109876543' : null, taxpayer, email: null, phone: '62 3333-0000',
    address: { street: 'Rua SINTETICA', number: '100', complement: null, district: 'Centro', cityIbge: city, city: 'Cidade SINTETICA', uf, postalCode: '74000000', country: 'BR' },
  };
}

export function transportSeed(overrides: Partial<InMemoryTransportSeed> = {}): InMemoryTransportSeed {
  const emitter = (id: string, companyId: string) => ({
    tenantId: TENANT, companyId, establishmentId: id, cnpj: CNPJ_EMITENTE, name: 'Transportadora SINTETICA', stateRegistration: '101234567', uf: 'GO',
    cityIbge: '5208707', street: 'Av. SINTETICA', number: '1', district: 'Setor SINTETICO', postalCode: '74000000', complement: null, timeZone: 'America/Sao_Paulo',
  });
  return {
    establishments: { [EST_A]: emitter(EST_A, COMPANY_A), [EST_B]: emitter(EST_B, COMPANY_B) },
    parties: {
      [REMETENTE]: party(REMETENTE, 'Remetente SINTETICO', '11444777000161', '5208707', 'GO'),
      [DESTINATARIO]: party(DESTINATARIO, 'Destinatario SINTETICO', '12345678000195', '5300108', 'DF', COMPANY_A, 'nao_contribuinte'),
      [DESTINATARIO_2]: party(DESTINATARIO_2, 'Destinatario 2 SINTETICO', '11222333000181', '5201405', 'GO'),
      [TOMADOR_OUTRO]: party(TOMADOR_OUTRO, 'Tomador SINTETICO', '11444777000161', '5208707', 'GO'),
      [PESSOA_B]: party(PESSOA_B, 'Pessoa da B SINTETICA', '11444777000161', '5208707', 'GO', COMPANY_B),
    },
    carrier: { [EST_A]: { rntrcConfigured: true, osRegistrationConfigured: true } },
    ...overrides,
  };
}

/** Prestação de carga GO→GO com tomador remetente e duas NF-e (CFOP 5353, SINTETICO). */
export function cargaInput(overrides: Partial<TransportServiceInput> = {}): TransportServiceInput {
  return {
    establishmentId: EST_A, kind: 'carga', cfop: '5353', modal: 'rodoviario', serviceType: 'normal',
    startUf: 'GO', startCityIbge: '5208707', endUf: 'GO', endCityIbge: '5201405', taker: 'remetente',
    parties: [{ partyId: REMETENTE, role: 'remetente' }, { partyId: DESTINATARIO_2, role: 'destinatario' }],
    serviceValueCents: 120_000, receivableCents: 120_000,
    components: [{ name: 'FRETE PESO', valueCents: 100_000 }, { name: 'PEDAGIO', valueCents: 20_000 }],
    cargo: { valueCents: 500_000, predominantProduct: 'Produtos SINTETICOS', quantities: [{ unit: '01', type: 'PESO BRUTO', quantityDec: '1250.5000' }] },
    transportedKeys: [NFE_1, NFE_2], factDate: '2026-12-10',
    ...overrides,
  };
}

export function simplificadoInput(overrides: Partial<TransportServiceInput> = {}): TransportServiceInput {
  return cargaInput({
    kind: 'carga_simplificado', cfop: '6353', endUf: 'DF', endCityIbge: '5300108', taker: 'remetente',
    parties: [{ partyId: REMETENTE, role: 'remetente' }, { partyId: DESTINATARIO, role: 'destinatario' }, { partyId: DESTINATARIO_2, role: 'destinatario' }],
    serviceValueCents: 90_001, receivableCents: 90_001, components: [],
    transportedKeys: [],
    deliveries: [
      { recipientPartyId: DESTINATARIO, transportedKeys: [NFE_1], valueCents: 60_000, endCityIbge: '5300108' },
      { recipientPartyId: DESTINATARIO_2, transportedKeys: [NFE_2, NFE_3], valueCents: 30_001, endCityIbge: '5201405' },
    ],
    ...overrides,
  });
}

export function osInput(overrides: Partial<TransportServiceInput> = {}): TransportServiceInput {
  return {
    establishmentId: EST_A, kind: 'pessoas_valores', cfop: '6353', modal: 'rodoviario', serviceType: 'normal', osService: 'transporte_pessoas',
    serviceDescription: 'Fretamento SINTETICO', startUf: 'GO', startCityIbge: '5208707', endUf: 'DF', endCityIbge: '5300108', taker: 'outro',
    parties: [{ partyId: TOMADOR_OUTRO, role: 'tomador_outro' }], serviceValueCents: 250_000, receivableCents: 250_000, components: [],
    cargo: null, transportedKeys: [], factDate: '2026-12-10',
    ...overrides,
  };
}

export function actor(companyId = COMPANY_A, actorId = 'financeiro-1', ownOnly = false): TransportActorContext & { events: TransportAuditEvent[] } {
  const events: TransportAuditEvent[] = [];
  return { tenantId: TENANT, companyId, actorId, ownOnly, events, audit: async (event) => { events.push(event); } };
}

export function transportBackend(seed = transportSeed()) {
  return inMemoryTransportServiceBackend(seed);
}

/**
 * FIX-O11: o portão do RNTRC do CT-e/MDF-e no app pergunta SEMPRE o emissor ao perfil do conjunto fiscal
 * (`app.fiscalProviders.profiles`). Nos testes do app com provedor falso, este conjunto em memória responde "sem perfil" (=
 * open_notas_br, só o cofre vale) em vez do Postgres. Passe em `buildTestApp(..., { fiscalWebhooks: openNotasEmitterRuntime() })`.
 * FIX-O15 (R-F4-31): o "tem no cofre" vem das capacidades do emissor (ONB-T29) pelo roteador do conjunto — aqui um emissor em
 * memória que só responde às capacidades: `rntrcAtEmitter` (padrão: declara) é o que ele diz do RNTRC; papéis da DC-e, nenhum.
 * Emitir, consultar etc. continuam no provedor falso da emissão (`fiscalDocuments.providers`).
 */
export function openNotasEmitterRuntime(options: { rntrcAtEmitter?: boolean } = {}): { runtime: FiscalProviderRuntime } {
  const runtime = assembleFiscalProviderRuntime({
    registry: { get: () => null, isSimulator: () => false, mode: () => 'desligado' },
    connections: { credential: async () => null },
    webhookConnections: { findConnection: async () => null },
    establishments: { find: async () => null, list: async () => [], headOfficeCnpj: async () => null },
    profiles: { current: async () => null },
  });
  const capabilitiesOnly = { loadCapabilities: async () => ({ carrierRntrcConfigured: options.rntrcAtEmitter ?? true, dceRoles: null }) };
  const router = {
    ...runtime.router,
    forIssue: async () => ({ providerId: 'open_notas_br', environment: 'simulacao', client: capabilitiesOnly, context: {} }),
  } as unknown as FiscalProviderRuntime['router'];
  return { runtime: { ...runtime, router } };
}
/**
 * Cálculo SINTETICO do transporte (configuração de teste, nunca lei): ICMS00 com 12 % sobre o valor da prestação e
 * IBS/CBS do ano-teste. Só para provar a montagem e o contrato; o cálculo real é da M2.
 */
export function syntheticTransportTax(options: { calls?: { count: number } } = {}): TransportTaxPort {
  return {
    async calculate(_tx, request): Promise<TransportTaxResult> {
      if (options.calls) options.calls.count += 1;
      const base = request.payload.service.serviceValueCents;
      const icms = taxOf(base, 120_000);
      const ibsCbs = (value: number) => ({ CST: '000', cClassTrib: '000001', gIBSCBS: { vBC_cents: value, gIBSUF: { pIBSUF_ppm: 1_000, vIBSUF_cents: taxOf(value, 1_000) },
        gIBSMun: { pIBSMun_ppm: 0, vIBSMun_cents: 0 }, vIBS_cents: taxOf(value, 1_000), gCBS: { pCBS_ppm: 9_000, vCBS_cents: taxOf(value, 9_000) } } });
      const simplified = request.type === 'cte_simplificado';
      return {
        calculation: {
          tenantId: request.scope.tenantId, companyId: request.scope.companyId, establishmentId: request.establishmentId,
          input: { prestacao: request.origin.id, versao: request.payload.service.rowVersion, marca: 'SINTETICO' }, factDate: request.origin.factDate,
          knownAt: request.knownAt, engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE, rules: [{ id: 'transporte-sintetico', version: 1 }],
          result: { items: [{ itemId: 'prestacao', taxes: [{ taxKind: 'icms', cst: '00', baseCents: base, ratePpm: 120_000, amountCents: icms, ruleId: 'transporte-sintetico',
            ruleVersion: 1, informative: false, withheld: false }] }], totals: { icms: { amountCents: icms } } },
          totalCents: icms, createdBy: request.actorId,
        },
        previewHash: 'ab'.repeat(32),
        emitterCrt: '3',
        icms: { ICMS00: { CST: '00', vBC_cents: base, pICMS_ppm: 120_000, vICMS_cents: icms } },
        ...(simplified
          ? { deliveriesIbsCbs: request.payload.service.deliveries.map((delivery) => ibsCbs(delivery.valueCents)) }
          : { ibsCbs: ibsCbs(base) }),
        totals: { documentCents: base, withheldCents: 0, expectedNetCents: base },
      };
    },
  };
}
