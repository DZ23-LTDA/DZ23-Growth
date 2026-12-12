/**
 * F4-M2: apoio dos testes do cálculo do transporte. Catálogo REAL (`nacionais.json` + `reforma.json`) e tabelas OFICIAIS
 * de códigos (cClassTrib, CST do IBS/CBS, CST do PIS/COFINS) pelo apoio da C5; tudo o que é da empresa (alíquota interna
 * de UF, ICMS-ST do transporte, ICMS devido a outra UF) é configuração SINTETICO da empresa de teste, nunca lei.
 */
import { bindTaxRuleResolver } from '../../api/src/fiscal/tax-engine/index.js';
import { calculateTransportTaxes } from '../../api/src/fiscal/tax-engine/transport/index.js';
import { InMemoryTaxRuleRepository } from '../../api/src/fiscal/tax-rules/index.js';
import { CATALOG_RECORDED_AT, MATRIZ, OWNER, SOURCE_SINTETICO, catalogEntries, catalogRepository, officialCodeLookup, profileFor, resolverOf } from './fiscal-cenarios.js';

import type { FiscalProfileVersion, OperationRule } from '../../api/src/fiscal/profile/fiscal-profile.types.js';
import type { TransportTaxDependencies, TransportTaxInput, TransportTaxSuccess } from '../../api/src/fiscal/tax-engine/transport/index.js';
import type { TaxGap } from '../../api/src/fiscal/tax-engine/index.js';

export { MATRIZ, OWNER };

/** Municípios IBGE (tabela oficial do IBGE; só o código). */
export const GOIANIA = '5208707';
export const ANAPOLIS = '5201108';
export const BRASILIA = '5300108';
export const SAO_PAULO = '3550308';
export const CAMPINAS = '3509502';
export const RIO = '3304557';

export const TRANSPORT_OPERATION_ID = '0c5a0000-0000-4000-8000-00000000d002';
export const KNOWN_AT = new Date('2026-12-10T15:00:00.000Z');
export const FACT_DATE = '2026-12-10';

type RuleContent = Record<string, unknown>;

/** Regra SINTETICO da empresa (escopo empresa), gravada antes do knownAt dos testes. */
export function companyTransportRule(content: RuleContent): RuleContent {
  return {
    taxKind: 'icms', scope: { kind: 'empresa', companyId: OWNER.companyId }, match: {}, ratePpm: null, baseReductionPpm: 0, mvaPpm: null,
    cst: null, csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null, source: SOURCE_SINTETICO, scenarios: ['SINTETICO-m2'],
    ...content,
  };
}

/** Alíquota interna SINTETICO de ICMS de uma UF (origem = destino), como o contador configuraria. */
export const internalRule = (uf: string, ratePpm: number, extra: RuleContent = {}): [string, RuleContent] =>
  [`empresa.icms.interna.${uf.toLowerCase()}.SINTETICO`, { match: { ufOrigin: uf, ufDestination: uf }, ratePpm, ...extra }];

/** Catálogo real + regras SINTETICO da empresa (cada par = id e conteúdo; `at` opcional para versões novas). */
export function transportRepository(rules: Array<[string, RuleContent, Date?]> = []): InMemoryTaxRuleRepository {
  const repository = catalogRepository();
  for (const [id, content, at] of rules) repository.record(id, companyTransportRule(content), at ?? CATALOG_RECORDED_AT, OWNER);
  return repository;
}

/** Catálogo SEM as regras interestaduais da RSF 22/1989 (as outras do arquivo ficam): o catálogo antes da PEND-45. */
export function repositoryWithoutInterstate(rules: Array<[string, RuleContent]> = []): InMemoryTaxRuleRepository {
  const repository = new InMemoryTaxRuleRepository();
  for (const { id, documentFile: _file, ...content } of catalogEntries()) {
    if (id.startsWith('nacional.icms.interestadual')) continue;
    repository.record(id, content, CATALOG_RECORDED_AT);
  }
  for (const [id, content] of rules) repository.record(id, companyTransportRule(content), CATALOG_RECORDED_AT, OWNER);
  return repository;
}

export function transportDeps(repository: InMemoryTaxRuleRepository, clock?: string): TransportTaxDependencies {
  return { resolve: bindTaxRuleResolver(resolverOf(repository, clock), { ...OWNER, establishmentId: MATRIZ }), codes: officialCodeLookup() };
}

export function transportProfile(overrides: Partial<FiscalProfileVersion> = {}): FiscalProfileVersion {
  return profileFor(MATRIZ, overrides);
}

type OperationOverrides = Partial<Omit<OperationRule, 'icms' | 'pisCofins' | 'ibsCbs'>> & {
  icms?: Partial<OperationRule['icms']>; pisCofins?: Partial<OperationRule['pisCofins']>; ibsCbs?: Partial<OperationRule['ibsCbs']>;
};

/** Regra de operação "Prestação de serviço de transporte" completada pelo contador (SINTETICO). */
export function transportOperation(overrides: OperationOverrides = {}): OperationRule {
  const { icms, pisCofins, ibsCbs, ...rest } = overrides;
  return {
    id: TRANSPORT_OPERATION_ID, version: 1, defaultKey: 'prestacao_transporte', name: 'Prestação de serviço de transporte', documentType: 'cte', purpose: 'normal',
    cfopInternal: null, cfopInterstate: null, cfopExport: null,
    icms: { cst: '00', csosn: null, ratePpm: null, baseReductionPpm: 0, cBenef: null, ...icms },
    ipi: { cst: null, useTipi: false },
    pisCofins: { cst: '01', ...pisCofins },
    iss: { lc116: null, ratePpm: null, retained: null, municipalTaxCode: null },
    ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001', ...ibsCbs },
    validFrom: '2026-01-01', validTo: null, validatedBy: 'contador-SINTETICO', recordedAt: '2026-01-01T00:00:00.000000Z', supersededAt: null,
    changedBy: 'user-SINTETICO',
    ...rest,
  };
}

type InputOverrides = Partial<Omit<TransportTaxInput, 'service' | 'establishment'>> & {
  service?: Partial<TransportTaxInput['service']>; establishment?: Partial<TransportTaxInput['establishment']>;
};

/** Prestação de carga GO→GO (Goiânia → Anápolis), tomador contribuinte em GO, R$ 1.000,00 (SINTETICO). */
export function transportInput(overrides: InputOverrides = {}): TransportTaxInput {
  const { service, establishment, ...rest } = overrides;
  return {
    documentType: 'cte',
    factDate: FACT_DATE,
    knownAt: KNOWN_AT,
    establishment: { id: MATRIZ, uf: 'GO', cityIbge: GOIANIA, profile: transportProfile(), ...establishment },
    service: {
      kind: 'carga', osService: null, cfop: '5353', startUf: 'GO', startCityIbge: GOIANIA, endUf: 'GO', endCityIbge: ANAPOLIS, serviceValueCents: 100_000,
      taker: { uf: 'GO', icmsContributor: true }, deliveries: [],
      ...service,
    },
    operation: transportOperation(),
    ...rest,
  };
}

export async function calculateOk(input: TransportTaxInput, deps: TransportTaxDependencies): Promise<TransportTaxSuccess> {
  const outcome = await calculateTransportTaxes(input, deps);
  if (!outcome.ok) throw new Error(`esperava cálculo, veio recusa: ${outcome.gaps.map((gap) => `${gap.code} ${gap.message}`).join(' | ')}`);
  return outcome;
}

export async function gapsOf(input: TransportTaxInput, deps: TransportTaxDependencies): Promise<TaxGap[]> {
  const outcome = await calculateTransportTaxes(input, deps);
  if (outcome.ok) throw new Error('esperava recusa com lacunas, mas o cálculo passou');
  return outcome.gaps;
}

/** Alíquota de uma regra do catálogo (lida do arquivo, nunca escrita no teste). */
export function catalogRate(id: string): number {
  const entry = catalogEntries().find((rule) => rule.id === id) as { ratePpm?: number | null } | undefined;
  if (!entry || typeof entry.ratePpm !== 'number') throw new Error(`regra ${id} sem alíquota no catálogo`);
  return entry.ratePpm;
}
