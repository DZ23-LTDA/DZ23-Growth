/**
 * F4-C3: apoio dos testes do motor do regime atual. Tudo aqui é SINTETICO (configuração de teste da empresa, nunca
 * lei), EXCETO as regras do catálogo nacional, lidas do `backend/data/regras-fiscais/nacionais.json` real: os números
 * delas (interestaduais da RSF 22/1989, PIS/COFINS, retenções) vêm do arquivo, não do teste.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { InMemoryFiscalReferenceRepository } from '../../api/src/fiscal-reference/fiscal-reference.repository.js';
import { bindTaxRuleResolver, calculateTaxes, fiscalCodeLookupFromRepository } from '../../api/src/fiscal/tax-engine/index.js';
import { createTaxRuleResolver, InMemoryTaxRuleRepository } from '../../api/src/fiscal/tax-rules/index.js';

import type { FiscalReferenceRow } from '../../api/src/fiscal-reference/fiscal-reference.repository.js';
import type { FiscalProfileVersion, OperationRule } from '../../api/src/fiscal/profile/fiscal-profile.types.js';
import type { TaxCalculationInput, TaxCalculationItemInput, TaxEngineDependencies } from '../../api/src/fiscal/tax-engine/index.js';
import type { TaxRule } from '../../api/src/fiscal/tax-rules/index.js';

export const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const NATIONAL_RULES_PATH = join(BACKEND, 'data', 'regras-fiscais', 'nacionais.json');

export const TENANT = 'tenant-SINTETICO';
export const COMPANY = 'company-SINTETICO-A';
export const ESTABLISHMENT = '0b7c2d1e-6f4a-4b3c-8d2e-1f0a9b8c7d6e';
export const OPERATION_ID = '5a1f0c3e-2b4d-4e6f-8a9b-0c1d2e3f4a5b';
export const OWNER = { tenantId: TENANT, companyId: COMPANY };
export const SCOPE = { ...OWNER, establishmentId: ESTABLISHMENT };

export const at = (iso: string) => new Date(iso);
/** Instante de gravação das regras do teste e "agora" do resolvedor. */
export const RECORDED_AT = at('2026-12-01T00:00:00Z');
export const CLOCK_NOW = at('2026-12-31T23:00:00Z');
export const KNOWN_AT = at('2026-12-20T12:00:00Z');
export const FACT_DATE = '2026-12-10';

export const SOURCE_SINTETICO = {
  act: 'Configuração SINTETICO da empresa de teste (não é lei)',
  url: '',
  article: null,
  publishedOn: null,
  capturedOn: '2026-12-01',
  documentSha256: '',
  status: 'configurada_empresa' as const,
  validatedBy: 'contador-SINTETICO',
};

type NationalEntry = Record<string, unknown> & { id: string; documentFile: string | null };

/** As regras do `nacionais.json` real (sem conferir o hash: isso é do loader e do teste de fontes). */
export function nationalRuleEntries(): NationalEntry[] {
  const file = JSON.parse(readFileSync(NATIONAL_RULES_PATH, 'utf8')) as { regras: NationalEntry[] };
  return file.regras;
}

/** Uma regra nacional do arquivo (para ler o número dela no teste, nunca escrever à mão). */
export function nationalRule(id: string): NationalEntry & { ratePpm: number | null } {
  const entry = nationalRuleEntries().find((rule) => rule.id === id);
  if (!entry) throw new Error(`regra nacional ${id} não está no nacionais.json`);
  return entry as NationalEntry & { ratePpm: number | null };
}

/** Regra da empresa SINTETICO (escopo empresa). */
export function companyRule(overrides: Record<string, unknown>) {
  return {
    taxKind: 'icms',
    scope: { kind: 'empresa', companyId: COMPANY },
    match: {},
    ratePpm: null,
    baseReductionPpm: 0,
    mvaPpm: null,
    cst: null,
    csosn: null,
    cstIbsCbs: null,
    validFrom: '2026-01-01',
    validTo: null,
    source: SOURCE_SINTETICO,
    scenarios: ['SINTETICO-c3'],
    ...overrides,
  };
}

/** Repositório em memória com o catálogo nacional real gravado e as regras SINTETICO da empresa. */
export function ruleRepository(companyRules: Array<[string, Record<string, unknown>]> = [], options: { national?: boolean } = {}): InMemoryTaxRuleRepository {
  const repository = new InMemoryTaxRuleRepository();
  if (options.national !== false) {
    for (const { id, documentFile: _file, ...content } of nationalRuleEntries()) repository.record(id, content, RECORDED_AT);
  }
  for (const [id, content] of companyRules) repository.record(id, companyRule(content), RECORDED_AT, OWNER);
  return repository;
}

const row = (type: FiscalReferenceRow['type'], code: string, attributes: Record<string, unknown> = {}, validFrom = '2026-01-01', validTo: string | null = null): FiscalReferenceRow => ({
  type, code, description: `${type} ${code} SINTETICO`, validFrom, validTo, source: 'fonte SINTETICO', sourceVersion: 'SINTETICO-v1',
  attributes: attributes as NonNullable<FiscalReferenceRow['attributes']>,
});

export const NCM_A = '22030000';
export const NCM_B = '84713012';
export const NCM_NT = '01012100';
export const NCM_EX = '30049099';
export const NCM_OLD = '99999901';
export const LC116_A = '0107';
export const LC116_B = '1705';

/** Tabelas SINTETICO de códigos (formas oficiais; a vigência é a do teste). */
export function referenceRows(extra: FiscalReferenceRow[] = []): FiscalReferenceRow[] {
  return [
    ...['5102', '6102', '7102', '5101', '6101', '1202', '2202', '5405', '6403'].map((code) => row('cfop', code)),
    ...['00', '10', '20', '30', '40', '41', '50', '51', '60', '70', '90'].map((code) => row('cst_icms', code)),
    ...['101', '102', '103', '201', '202', '203', '300', '400', '500', '900'].map((code) => row('csosn', code)),
    ...['50', '51', '52', '53', '54', '55', '99'].map((code) => row('cst_ipi', code)),
    ...['01', '02', '04', '05', '06', '07', '08', '09', '49', '99'].map((code) => row('cst_pis_cofins', code)),
    row('ncm', NCM_A), row('ncm', NCM_B), row('ncm', NCM_NT), row('ncm', NCM_EX),
    row('ncm', NCM_OLD, {}, '2026-01-01', '2026-07-01'),
    row('tipi', NCM_A, { aliquota_ppm: 100000, excecoes: 0, nt: false }, '2026-09-22'),
    row('tipi', NCM_B, { aliquota_ppm: 0, excecoes: 0, nt: false }, '2026-09-22'),
    row('tipi', NCM_NT, { excecoes: 0, nt: true }, '2026-09-22'),
    row('tipi', NCM_EX, { aliquota_ppm: 0, excecoes: 3, nt: false }, '2026-09-22'),
    row('lc116', LC116_A), row('lc116', LC116_B), row('cest', '0300100'),
    ...extra,
  ];
}

export function codeLookup(rows: FiscalReferenceRow[] = referenceRows()) {
  return fiscalCodeLookupFromRepository(new InMemoryFiscalReferenceRepository(rows), TENANT);
}

export function engine(repository: InMemoryTaxRuleRepository, options: { rows?: FiscalReferenceRow[]; clock?: Date } = {}): TaxEngineDependencies {
  const resolver = createTaxRuleResolver({ repository, clock: { now: () => options.clock ?? CLOCK_NOW } });
  return { resolve: bindTaxRuleResolver(resolver, SCOPE), codes: codeLookup(options.rows) };
}

export function profile(overrides: Partial<FiscalProfileVersion> = {}): FiscalProfileVersion {
  return {
    id: '7e2d4c1b-0a9f-4e8d-b7c6-5a4f3e2d1c0b',
    establishmentId: ESTABLISHMENT,
    regime: 'lucro_presumido',
    crt: '3',
    pisCofinsRegime: 'cumulativo',
    ibsCbsRegime: 'regular',
    issRetentionDefault: false,
    nfceCscConfigured: false,
    fiscalProviderOverride: null,
    emissionEnvironment: 'homologacao',
    validFrom: '2026-01-01',
    validTo: null,
    recordedAt: '2026-01-01T00:00:00.000000Z',
    supersededAt: null,
    changedBy: 'user-SINTETICO',
    reason: 'perfil SINTETICO',
    ...overrides,
  };
}

type OperationOverrides = Partial<Omit<OperationRule, 'icms' | 'ipi' | 'pisCofins' | 'iss' | 'ibsCbs'>> & {
  icms?: Partial<OperationRule['icms']>; ipi?: Partial<OperationRule['ipi']>; pisCofins?: Partial<OperationRule['pisCofins']>;
  iss?: Partial<OperationRule['iss']>;
};

export function operation(overrides: OperationOverrides = {}): OperationRule {
  const { icms, ipi, pisCofins, iss, ...rest } = overrides;
  return {
    id: OPERATION_ID,
    version: 1,
    defaultKey: null,
    name: 'Venda SINTETICO',
    documentType: 'nfe',
    purpose: 'normal',
    cfopInternal: '5102',
    cfopInterstate: '6102',
    cfopExport: '7102',
    icms: { cst: '00', csosn: null, ratePpm: null, baseReductionPpm: 0, cBenef: null, ...icms },
    ipi: { cst: null, useTipi: false, ...ipi },
    pisCofins: { cst: '01', ...pisCofins },
    iss: { lc116: null, ratePpm: null, retained: null, municipalTaxCode: null, ...iss },
    ibsCbs: { cstIbsCbs: null, cclasstrib: null },
    validFrom: '2026-01-01',
    validTo: null,
    validatedBy: 'contador-SINTETICO',
    recordedAt: '2026-01-01T00:00:00.000000Z',
    supersededAt: null,
    changedBy: 'user-SINTETICO',
    ...rest,
  };
}

export function item(overrides: Partial<TaxCalculationItemInput> = {}): TaxCalculationItemInput {
  return {
    itemId: 'item-1',
    description: 'Produto SINTETICO',
    ncm: NCM_A,
    cest: null,
    origin: 0,
    nbs: null,
    lc116: null,
    cclasstrib: null,
    indOp: null,
    quantity: '1',
    unitCents: 100000,
    discountCents: 0,
    ...overrides,
  };
}

type InputOverrides = Partial<Omit<TaxCalculationInput, 'emitter' | 'recipient' | 'header'>> & {
  emitter?: Partial<TaxCalculationInput['emitter']>; recipient?: Partial<TaxCalculationInput['recipient']>; header?: Partial<TaxCalculationInput['header']>;
};

export function input(overrides: InputOverrides = {}): TaxCalculationInput {
  const { emitter, recipient, header, ...rest } = overrides;
  return {
    documentType: 'nfe',
    purpose: 'normal',
    factDate: FACT_DATE,
    knownAt: KNOWN_AT,
    emitter: { establishmentId: ESTABLISHMENT, uf: 'SP', cityIbge: '3550308', profile: profile(), ...emitter },
    recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false, ...recipient },
    operation: operation(),
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0, ...header },
    items: [item()],
    ...rest,
  };
}

/** Regra SINTETICO da alíquota interna de ICMS de uma UF (origem = destino). */
export const internalIcms = (uf: string, ratePpm: number, extra: Record<string, unknown> = {}): [string, Record<string, unknown>] =>
  [`empresa.icms.interna.${uf.toLowerCase()}.SINTETICO`, { taxKind: 'icms', match: { ufOrigin: uf, ufDestination: uf }, ratePpm, ...extra }];

export async function calculate(taxInput: TaxCalculationInput, dependencies: TaxEngineDependencies) {
  return calculateTaxes(taxInput, dependencies);
}

/** Lacunas da recusa (ou falha se calculou). */
export async function gapsOf(taxInput: TaxCalculationInput, dependencies: TaxEngineDependencies) {
  try {
    await calculateTaxes(taxInput, dependencies);
  } catch (error) {
    const typed = error as { code?: string; gaps?: Array<{ code: string; message: string; itemId: string | null; taxKind: string | null }> };
    if (typed.code === 'TAX_CALCULATION_GAPS') return typed.gaps!;
    throw error;
  }
  throw new Error('esperava recusa com lacunas, mas o cálculo passou');
}

export const lineOf = (result: Awaited<ReturnType<typeof calculateTaxes>>, taxKind: string, itemIndex = 0) =>
  result.items[itemIndex]!.taxes.find((tax) => tax.taxKind === taxKind);

export type { TaxRule };
