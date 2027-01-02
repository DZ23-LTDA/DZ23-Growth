/**
 * F4-C5: apoio dos cenários tributários (testes de tabela) e da prévia de impostos.
 *
 * - Regras do catálogo: as do `backend/data/regras-fiscais/nacionais.json` (C1/C3) E do `reforma.json` (C4), as duas
 *   carregadas juntas (como o `importar-regras-fiscais` faz desde a C5), normalizadas pelo mesmo código da C1. Os números
 *   delas vêm do arquivo, nunca do teste.
 * - Códigos fiscais: as tabelas OFICIAIS do repositório (`backend/data/tabelas-fiscais/*.csv.gz`, B1–B6), com fonte e
 *   versão do manifesto, pela mesma consulta por data do fato da produção (`fiscalCodeLookupFromRepository`).
 * - Tudo o que é da empresa (alíquota interna de UF, MVA, DIFAL, FCP, ISS do município, crédito do Simples) é
 *   configuração SINTETICO da empresa de teste, nunca lei.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { fiscalFactDate } from '../../shared/src/fiscal-dates.js';
import { InMemoryFiscalReferenceRepository } from '../../api/src/fiscal-reference/fiscal-reference.repository.js';
import { FiscalProfileError } from '../../api/src/fiscal/profile/fiscal-profile.types.js';
import { bindTaxRuleResolver, calculateTaxes, fiscalCodeLookupFromRepository } from '../../api/src/fiscal/tax-engine/index.js';
import { fiscalEngineDependencies } from '../../api/src/fiscal/tax-engine/preview.service.js';
import { InMemoryTaxRuleRepository, createTaxRuleResolver } from '../../api/src/fiscal/tax-rules/index.js';

import type { FiscalReferenceRow } from '../../api/src/fiscal-reference/fiscal-reference.repository.js';
import type { FiscalProfileVersion, OperationRule } from '../../api/src/fiscal/profile/fiscal-profile.types.js';
import type { FiscalCodeLookup, TaxCalculationInput, TaxCalculationResult } from '../../api/src/fiscal/tax-engine/index.js';
import type { FiscalPreviewContext } from '../../api/src/fiscal/tax-engine/preview.service.js';
import type { TaxRuleResolver } from '../../api/src/fiscal/tax-rules/index.js';

export const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const RULE_FILES = [join(BACKEND, 'data', 'regras-fiscais', 'nacionais.json'), join(BACKEND, 'data', 'regras-fiscais', 'reforma.json')];
export const SCENARIOS_DIR = join(BACKEND, 'tests', 'fixtures', 'fiscal-cenarios');

export const TENANT = 'tenant-SINTETICO-c5';
export const COMPANY = 'company-SINTETICO-c5-A';
export const OWNER = { tenantId: TENANT, companyId: COMPANY };
export const MATRIZ = '0c5a0000-0000-4000-8000-00000000a001';
export const FILIAL = '0c5a0000-0000-4000-8000-00000000a002';
export const OPERATION_ID = '0c5a0000-0000-4000-8000-00000000b001';
export const PROFILE_ID = '0c5a0000-0000-4000-8000-00000000c001';

/** Instante em que o catálogo (nacional + reforma) foi gravado nos testes; anterior a todo knownAt usado. */
export const CATALOG_RECORDED_AT = new Date('2026-12-01T00:00:00.000Z');
export const DEFAULT_CLOCK = '2026-12-31T23:00:00.000Z';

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

/* ------------------------------------------------------------------------------------------------
 * Catálogo de regras (os dois arquivos)
 * ---------------------------------------------------------------------------------------------- */

type RawRule = Record<string, unknown> & { id: string; documentFile?: string | null };

export function catalogEntries(): RawRule[] {
  return RULE_FILES.flatMap((path) => (JSON.parse(readFileSync(path, 'utf8')) as { regras: RawRule[] }).regras);
}

export function catalogEntry(id: string): RawRule & { taxKind: string; ratePpm: number | null } {
  const entry = catalogEntries().find((rule) => rule.id === id);
  if (!entry) throw new Error(`regra ${id} não está em nacionais.json nem em reforma.json`);
  return entry as RawRule & { taxKind: string; ratePpm: number | null };
}

/** O catálogo com o início da cobrança de CBS e IBS em outro dia: só as vigências dos dois arquivos mudam (o período que fica vazio some). */
export function catalogStartingOn(day: string): RawRule[] {
  const current = catalogEntry('nacional.cbs.referencia-2027').validFrom;
  return catalogEntries().map((rule) => ({ ...rule, validFrom: rule.validFrom === current ? day : rule.validFrom, validTo: rule.validTo === current ? day : rule.validTo }))
    .filter((rule) => rule.validTo === null || (rule.validFrom as string) < (rule.validTo as string));
}

export function catalogRepository(entries: RawRule[] = catalogEntries()): InMemoryTaxRuleRepository {
  const repository = new InMemoryTaxRuleRepository();
  for (const { id, documentFile: _file, ...content } of entries) repository.record(id, content, CATALOG_RECORDED_AT);
  return repository;
}

export function resolverOf(repository: InMemoryTaxRuleRepository, clock: string = DEFAULT_CLOCK): TaxRuleResolver {
  const now = new Date(clock);
  return createTaxRuleResolver({ repository, clock: { now: () => new Date(now.getTime()) } });
}

/* ------------------------------------------------------------------------------------------------
 * Tabelas oficiais de códigos (B1–B6)
 * ---------------------------------------------------------------------------------------------- */

const CODE_TABLES = ['cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cenq', 'cst_pis_cofins', 'ncm', 'cest', 'tipi', 'lc116', 'nbs', 'cclasstrib', 'cst_ibscbs'] as const;

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ';') {
      out.push(field);
      field = '';
    } else field += char;
  }
  out.push(field);
  return out;
}

let rowsCache: FiscalReferenceRow[] | null = null;

/** Todas as linhas das tabelas oficiais usadas pelo motor, com a fonte e a versão do manifesto. */
export function officialReferenceRows(): FiscalReferenceRow[] {
  if (rowsCache) return rowsCache;
  const manifest = JSON.parse(readFileSync(join(BACKEND, 'data', 'tabelas-fiscais', 'manifesto.json'), 'utf8')) as {
    tabelas: Array<{ tipo: string; source: string; source_version: string }>;
  };
  const rows: FiscalReferenceRow[] = [];
  for (const type of CODE_TABLES) {
    const meta = manifest.tabelas.find((table) => table.tipo === type);
    if (!meta) throw new Error(`tabela ${type} fora do manifesto`);
    const lines = gunzipSync(readFileSync(join(BACKEND, 'data', 'tabelas-fiscais', `${type}.csv.gz`))).toString('utf8').split('\n');
    const header = splitCsvLine(lines[0]!.replace(/\r$/u, ''));
    const col = (name: string) => header.indexOf(name);
    for (const raw of lines.slice(1)) {
      const line = raw.replace(/\r$/u, '');
      if (line.trim() === '') continue;
      const fields = splitCsvLine(line);
      const attributes = col('attributes') >= 0 && fields[col('attributes')] ? JSON.parse(fields[col('attributes')]!) as Record<string, unknown> : {};
      const parent = col('parent_code') >= 0 ? fields[col('parent_code')] ?? '' : '';
      rows.push({
        type, code: fields[col('code')]!, description: fields[col('description')] ?? '', validFrom: fields[col('valid_from')]!,
        validTo: fields[col('valid_to')] ? fields[col('valid_to')]! : null, source: meta.source, sourceVersion: meta.source_version,
        attributes: attributes as NonNullable<FiscalReferenceRow['attributes']>, parentCode: parent === '' ? null : parent,
      });
    }
  }
  rowsCache = rows;
  return rows;
}

let lookupCache: FiscalCodeLookup | null = null;

/** Consulta de código pela data do fato sobre as tabelas oficiais (mesmo adaptador da produção). */
export function officialCodeLookup(): FiscalCodeLookup {
  lookupCache ??= fiscalCodeLookupFromRepository(new InMemoryFiscalReferenceRepository(officialReferenceRows()), TENANT);
  return lookupCache;
}

/* ------------------------------------------------------------------------------------------------
 * Perfil, regra de operação e contexto da prévia (SINTETICO)
 * ---------------------------------------------------------------------------------------------- */

export function profileFor(establishmentId: string, overrides: Partial<FiscalProfileVersion> = {}): FiscalProfileVersion {
  return {
    id: PROFILE_ID,
    establishmentId,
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
    changedBy: 'usuario-SINTETICO',
    reason: 'perfil SINTETICO',
    ...overrides,
  };
}

type OperationOverrides = Partial<Omit<OperationRule, 'icms' | 'ipi' | 'pisCofins' | 'iss' | 'ibsCbs'>> & {
  icms?: Partial<OperationRule['icms']>; ipi?: Partial<OperationRule['ipi']>; pisCofins?: Partial<OperationRule['pisCofins']>;
  iss?: Partial<OperationRule['iss']>; ibsCbs?: Partial<OperationRule['ibsCbs']>;
};

export function operationFor(overrides: OperationOverrides = {}): OperationRule {
  const { icms, ipi, pisCofins, iss, ibsCbs, ...rest } = overrides;
  return {
    id: OPERATION_ID,
    version: 1,
    defaultKey: null,
    name: 'Operação SINTETICO',
    documentType: 'nfe',
    purpose: 'normal',
    cfopInternal: '5102',
    cfopInterstate: '6102',
    cfopExport: '7102',
    icms: { cst: '00', csosn: null, ratePpm: null, baseReductionPpm: 0, cBenef: null, ...icms },
    ipi: { cst: null, useTipi: false, ...ipi },
    pisCofins: { cst: '01', ...pisCofins },
    iss: { lc116: null, ratePpm: null, retained: null, municipalTaxCode: null, ...iss },
    ibsCbs: { cstIbsCbs: null, cclasstrib: null, ...ibsCbs },
    validFrom: '2026-01-01',
    validTo: null,
    validatedBy: 'contador-SINTETICO',
    recordedAt: '2026-01-01T00:00:00.000000Z',
    supersededAt: null,
    changedBy: 'usuario-SINTETICO',
    ...rest,
  };
}

export interface FakeContextState {
  establishments: Map<string, { id: string; uf: string | null; cityIbge: string | null; active: boolean; companyId: string }>;
  profiles: Map<string, FiscalProfileVersion>;
  operations: Map<string, OperationRule>;
  calls: number;
}

/** Contexto da prévia em memória (estabelecimento, perfil e regra de operação), por empresa. */
export function fakePreviewContext(state: Partial<FakeContextState> = {}, companyId: string = COMPANY): FiscalPreviewContext & { state: FakeContextState } {
  const full: FakeContextState = {
    establishments: state.establishments ?? new Map([
      [MATRIZ, { id: MATRIZ, uf: 'SP', cityIbge: '3550308', active: true, companyId }],
      [FILIAL, { id: FILIAL, uf: 'SP', cityIbge: '3550308', active: true, companyId }],
    ]),
    profiles: state.profiles ?? new Map([[MATRIZ, profileFor(MATRIZ)], [FILIAL, profileFor(FILIAL)]]),
    operations: state.operations ?? new Map([[OPERATION_ID, operationFor({ ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } })]]),
    calls: 0,
  };
  return {
    state: full,
    async establishment(scope, id) {
      full.calls += 1;
      const found = full.establishments.get(id.toLowerCase());
      return found && found.companyId === scope.companyId ? { id: found.id, uf: found.uf, cityIbge: found.cityIbge, active: found.active } : null;
    },
    async profileAt(_scope, establishmentId) {
      const profile = full.profiles.get(establishmentId.toLowerCase());
      if (!profile) throw new FiscalProfileError('FISCAL_PROFILE_MISSING');
      return profile;
    },
    async operationRuleAt(_scope, ruleId) {
      const rule = full.operations.get(ruleId.toLowerCase());
      if (!rule) throw new FiscalProfileError('FISCAL_OPERATION_RULE_NOT_FOUND');
      return rule;
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Cenários (um JSON por cenário)
 * ---------------------------------------------------------------------------------------------- */

export interface ScenarioSource { act: string; article: string; url: string }
export interface ScenarioRule {
  id: string;
  oficial?: boolean;
  sintetico?: boolean;
  taxKind: string;
  ratePpm?: number | null;
  scope?: { kind: 'empresa' } | { kind: 'estabelecimento'; establishment: 'matriz' | 'filial' };
  match?: Record<string, unknown>;
  mvaPpm?: number | null;
  baseReductionPpm?: number;
  /** Etiquetas `efeito:*` da regra. */
  etiquetas?: string[];
  /** Por que a empresa decidiu assim. */
  motivo?: string | null;
  validFrom?: string;
  validTo?: string | null;
  versoes?: Array<{ gravadaEm: string; ratePpm: number }>;
}
export interface ScenarioLine {
  tipo: string; cst: string | null; base: number; aliquotaPpm: number; valor: number; informativo: boolean; retido: boolean; regra: string;
}
export interface ScenarioExpected {
  /** Data do fato gerador que o cenário espera (quando ela sai de `emitidoEm`). */
  dataFato?: string;
  itens: Array<{ itemId: string; cfop: string | null; rateio?: { freightCents: number; discountCents: number }; impostos: ScenarioLine[] }>;
  /** `porFora` e `aPagar`: só quando há CBS e IBS cobrados (o motor não manda os campos nos outros casos). */
  totais: { produtos: number; documento: number; porFora?: number; aPagar?: number; retido: number; liquidoEsperado: number; impostos: Record<string, number> };
  /** Versão do motor; ausente = v1. */
  motor?: string;
  avisos?: string[];
}
export interface ScenarioRefusal { code: string; taxKind: string | null; itemId: string | null; contem: string }
export interface Scenario {
  arquivo: string;
  id: string;
  rotulo: string;
  titulo: string;
  porque: string;
  fonte: ScenarioSource[];
  estabelecimento?: 'matriz' | 'filial';
  relogio?: string;
  regras: ScenarioRule[];
  perfil?: Partial<FiscalProfileVersion>;
  operacao?: OperationOverrides;
  entrada: {
    documentType: 'nfe' | 'nfce' | 'nfse';
    purpose?: OperationRule['purpose'];
    factDate?: string;
    emitidoEm?: { instante: string; fuso: string };
    knownAt: string;
    emitter: { uf: string; cityIbge: string };
    recipient: { kind: 'pj' | 'pf' | 'exterior'; uf: string; cityIbge: string | null; icmsTaxpayer: '1' | '2' | '9'; finalConsumer: boolean };
    header?: Record<string, unknown>;
    items: Array<Record<string, unknown> & { itemId: string }>;
  };
  reforma?: { selectiveTaxTrigger?: boolean; originalFactDate?: string | null };
  esperado?: ScenarioExpected;
  recusa?: ScenarioRefusal[];
  outrasConsultas?: Array<{ descricao: string; knownAt?: string; estabelecimento?: 'matriz' | 'filial'; esperado: ScenarioExpected }>;
}

export function loadScenarios(): Scenario[] {
  return readdirSync(SCENARIOS_DIR).filter((name) => name.endsWith('.json')).sort()
    .map((name) => ({ arquivo: name, ...(JSON.parse(readFileSync(join(SCENARIOS_DIR, name), 'utf8')) as Omit<Scenario, 'arquivo'>) }));
}

export const establishmentOf = (which: 'matriz' | 'filial' | undefined) => (which === 'filial' ? FILIAL : MATRIZ);

/** Grava as regras SINTETICO do cenário (escopo empresa ou estabelecimento) no repositório. */
export function recordScenarioRules(repository: InMemoryTaxRuleRepository, rules: readonly ScenarioRule[], owner: { tenantId: string; companyId: string } = OWNER): void {
  for (const rule of rules) {
    if (rule.oficial) continue;
    const scope = rule.scope?.kind === 'estabelecimento'
      ? { kind: 'estabelecimento', establishmentId: establishmentOf(rule.scope.establishment) }
      : { kind: 'empresa', companyId: owner.companyId };
    const base = {
      taxKind: rule.taxKind, scope, match: rule.match ?? {}, ratePpm: rule.ratePpm ?? null, baseReductionPpm: rule.baseReductionPpm ?? 0,
      mvaPpm: rule.mvaPpm ?? null, cst: null, csosn: null, cstIbsCbs: null, validFrom: rule.validFrom ?? '2026-01-01', validTo: rule.validTo ?? null,
      source: SOURCE_SINTETICO, scenarios: ['SINTETICO-c5', ...(rule.etiquetas ?? [])], ...(rule.motivo ? { notes: rule.motivo } : {}),
    };
    const versions = rule.versoes ?? [{ gravadaEm: CATALOG_RECORDED_AT.toISOString(), ratePpm: rule.ratePpm ?? 0 }];
    for (const version of versions) {
      repository.record(rule.id, { ...base, ratePpm: rule.versoes ? version.ratePpm : base.ratePpm }, new Date(version.gravadaEm), owner);
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * O cenário no motor
 * ---------------------------------------------------------------------------------------------- */

/** Data do fato do cenário: a escrita nele ou a da emissão no fuso do estabelecimento. */
export function factDateOf(scenario: Scenario): string {
  if (scenario.entrada.factDate) return scenario.entrada.factDate;
  if (!scenario.entrada.emitidoEm) return '2026-12-10';
  return fiscalFactDate({ kind: scenario.entrada.documentType, issuedAt: new Date(scenario.entrada.emitidoEm.instante), timeZone: scenario.entrada.emitidoEm.fuso });
}

export function scenarioInput(scenario: Scenario, options: { knownAt?: string; establishment?: 'matriz' | 'filial' } = {}): TaxCalculationInput {
  const establishmentId = establishmentOf(options.establishment ?? scenario.estabelecimento);
  const goods = scenario.entrada.documentType !== 'nfse';
  return {
    documentType: scenario.entrada.documentType,
    purpose: scenario.entrada.purpose ?? 'normal',
    factDate: factDateOf(scenario),
    knownAt: new Date(options.knownAt ?? scenario.entrada.knownAt),
    emitter: { establishmentId, ...scenario.entrada.emitter, profile: profileFor(establishmentId, scenario.perfil) },
    recipient: scenario.entrada.recipient,
    operation: operationFor(scenario.operacao),
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0, ...scenario.entrada.header } as TaxCalculationInput['header'],
    items: scenario.entrada.items.map((item) => ({
      description: 'Item SINTETICO', ncm: null, cest: null, origin: goods ? 0 : null, nbs: null, lc116: null, cclasstrib: null, indOp: null,
      quantity: '1', unitCents: 0, discountCents: 0, ...item,
    })) as TaxCalculationInput['items'],
  };
}

/** Roda o cenário no motor com as mesmas dependências da prévia e da emissão. */
export async function runScenario(scenario: Scenario, options: { knownAt?: string; establishment?: 'matriz' | 'filial' } = {}): Promise<TaxCalculationResult> {
  const repository = catalogRepository();
  recordScenarioRules(repository, scenario.regras);
  const establishmentId = establishmentOf(options.establishment ?? scenario.estabelecimento);
  const resolve = bindTaxRuleResolver(resolverOf(repository, scenario.relogio), { tenantId: TENANT, companyId: COMPANY, establishmentId });
  const dependencies = fiscalEngineDependencies({ resolve, codes: officialCodeLookup() }, {
    selectiveTaxTrigger: () => scenario.reforma?.selectiveTaxTrigger ?? false,
    originalFactDate: scenario.reforma?.originalFactDate ?? null,
  });
  return calculateTaxes(scenarioInput(scenario, options), dependencies);
}
