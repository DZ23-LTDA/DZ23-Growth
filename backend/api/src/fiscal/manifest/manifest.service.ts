/**
 * F4-M3: serviço do manifesto (origem do MDF-e). Criar é idempotente (mesma chave + mesmo corpo = o mesmo manifesto;
 * mesma chave com outro corpo → 409); alterar confere a versão e recusa com MDF-e vivo (409 FISCAL_ORIGIN_LOCKED — o
 * banco confere de novo no gatilho); "só os seus" pelo dono; trilha `fiscal.manifest.*` na mesma transação (sem CPF).
 * As regras do MDF-e (com a fonte) ficam em `validateManifest`; veículos, condutores e contratantes são conferidos no
 * cadastro da empresa (frota ativa, pessoa com CPF/CNPJ).
 */
import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { isValidCnpj } from '../../../../shared/src/cnpj.js';
import { isValidAccessKey } from '../../../../shared/src/fiscal-keys.js';
import { isValidCpf } from '../../../../shared/src/person-document.js';
import {
  MANIFEST_CARGO_TYPES,
  MANIFEST_CARGO_UNITS,
  MANIFEST_CARRIER_TYPES,
  MANIFEST_EMITTER_TYPES,
  MANIFEST_INSURANCE_RESPONSIBLES,
  MANIFEST_LIMITS,
  MANIFEST_UF_IBGE,
  ManifestError,
} from './manifest.types.js';

import type { ManifestBackend, ManifestRepository } from './manifest.repository.js';
import type {
  Manifest,
  ManifestInput,
  ManifestInsurance,
  ManifestListQuery,
  ManifestPatch,
  ManifestProblem,
  ManifestRow,
  ManifestScope,
  ManifestUnloading,
} from './manifest.types.js';
import type { PartyReach } from '../../parties/party-reach.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const IBGE = /^[0-9]{7}$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const QUANTITY = /^\d{1,11}(\.\d{1,4})?$/u;
const KEY_PATTERN = /^[!-~]{16,128}$/u;

const ANEXO = 'MOC MDF-e 3.00b Anexo I';
const SRC = {
  ufs: `${ANEXO}: UFIni/UFFim da tabela do IBGE ([decisão DZ23] sem EX nesta versão)`,
  loading: `${ANEXO}: infMunCarrega 1-50; F08 (rej. 456) município da UF de carregamento; F10 (rej. 685) sem repetir`,
  route: `${ANEXO}: infPercurso 0-25 ("não é necessário repetir as UF de Início e Fim")`,
  unloading: `${ANEXO}: infMunDescarga 1-1000; F11 (rej. 612) município da UF de descarregamento; F13 (rej. 680) sem repetir`,
  noDocs: `${ANEXO}: F26 (rej. 616) município de descarregamento sem DF-e vinculado`,
  f14: `${ANEXO}: F14 (rej. 638) prestador de serviço de transporte não informa NF-e`,
  f15: `${ANEXO}: F15 (rej. 639) transportador de carga própria não informa CT-e`,
  key: `${ANEXO}: chave de acesso com DV (F05, rej. 253) e modelo do grupo (infCTe/chCTe 57, infNFe/chNFe 55)`,
  drivers: 'PL MDF-e 3.00b (mdfeModalRodoviario): condutor 1-10; Anexo I F99 (rej. 577) sem CPF repetido',
  trailers: 'PL MDF-e 3.00b (mdfeModalRodoviario): veicReboque 0-3',
  cargo: `${ANEXO}: tot/vCarga 13,2; tot/qCarga 11,4; tot/cUnid 01-KG, 02-TON`,
  prodPred: `${ANEXO}: prodPred (tpCarga 01-11, Resolução ANTT 5.849/2019; xProd 1-120; NCM 8)`,
  insurance: `${ANEXO}: F91 (rej. 698) seguro obrigatório para o prestador; F92 (rej. 699) seguradora, CNPJ, apólice e averbação`,
  f93: `${ANEXO}: F93 (rej. 542) CNPJ/CPF do responsável quando o contratante responde pelo seguro`,
  f94: `${ANEXO}: F94 (rej. 578) contratante obrigatório (o DZ23 não informa CIOT nem vale-pedágio)`,
  f21: `${ANEXO}: F21 (rej. 703) carregamento posterior com um só município de carregamento e um de descarregamento, iguais`,
  f22: `${ANEXO}: F22 (rej. 704) carregamento posterior só em operação dentro da UF`,
  f24: `${ANEXO}: F24 (rej. 707) carregamento posterior só para transportador de carga própria (tpEmit 2)`,
  f27: `${ANEXO}: F27 (rej. 706) carregamento posterior não informa documentos (usar o evento de inclusão de DF-e)`,
} as const;

const oneOf = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === 'string' && (list as readonly string[]).includes(value);
const text = (value: unknown, min: number, max: number): value is string => typeof value === 'string' && value.trim().length >= min && value.trim().length <= max;

/** Quantidade com 4 casas ("1250.5" → "1250.5000"), como o banco guarda (numeric 15,4). */
export function normalizeManifestQuantity(quantity: string): string {
  const match = /^(\d+)(?:\.(\d{1,4}))?$/u.exec(quantity);
  return match ? `${match[1]!.replace(/^0+(?=\d)/u, '')}.${(match[2] ?? '').padEnd(4, '0')}` : quantity;
}

function keyModel(key: string): string {
  return key.slice(20, 22);
}

function cityProblems(field: string, uf: string, cities: unknown, min: number, max: number, source: string, out: ManifestProblem[]): void {
  if (!Array.isArray(cities) || cities.length < min || cities.length > max) {
    out.push({ field, problem: `de ${min} a ${max} municípios`, source });
    return;
  }
  const seen = new Set<string>();
  cities.forEach((city, index) => {
    if (typeof city !== 'string' || !IBGE.test(city)) out.push({ field: `${field}[${index}]`, problem: 'município IBGE de 7 dígitos', source });
    else if (MANIFEST_UF_IBGE[uf] && city.slice(0, 2) !== MANIFEST_UF_IBGE[uf]) out.push({ field: `${field}[${index}]`, problem: `município de ${uf}`, source });
    else if (seen.has(city)) out.push({ field: `${field}[${index}]`, problem: 'município repetido', source });
    if (typeof city === 'string') seen.add(city);
  });
}

/** Regras do MDF-e com fonte. `invalidKeys` à parte (vira 422 FISCAL_ACCESS_KEY_INVALID); sem condutor → `driversMissing`. */
export function validateManifest(input: ManifestInput): { problems: ManifestProblem[]; invalidKeys: ManifestProblem[]; driversMissing: boolean } {
  const out: ManifestProblem[] = [];
  const invalidKeys: ManifestProblem[] = [];
  if (typeof input.establishmentId !== 'string' || !UUID.test(input.establishmentId)) out.push({ field: 'establishmentId', problem: 'id do estabelecimento' });
  if (!oneOf(MANIFEST_EMITTER_TYPES, input.emitterType)) out.push({ field: 'emitterType', problem: 'prestador_servico ou carga_propria (tpEmit 1 ou 2)', source: `${ANEXO}: ide/tpEmit` });
  if (input.carrierType !== undefined && input.carrierType !== null && !oneOf(MANIFEST_CARRIER_TYPES, input.carrierType)) {
    out.push({ field: 'carrierType', problem: 'etc, tac ou ctc (tpTransp)', source: `${ANEXO}: ide/tpTransp` });
  }
  for (const field of ['startUf', 'endUf'] as const) {
    if (typeof input[field] !== 'string' || !MANIFEST_UF_IBGE[input[field]]) out.push({ field, problem: 'UF do Brasil', source: SRC.ufs });
  }
  cityProblems('loadingCities', input.startUf, input.loadingCities, 1, MANIFEST_LIMITS.loadingCities, SRC.loading, out);

  const route = input.route ?? [];
  if (!Array.isArray(route) || route.length > MANIFEST_LIMITS.routeUfs) out.push({ field: 'route', problem: 'até 25 UFs de percurso', source: SRC.route });
  else {
    route.forEach((uf, index) => {
      if (typeof uf !== 'string' || !MANIFEST_UF_IBGE[uf]) out.push({ field: `route[${index}]`, problem: 'UF do Brasil', source: SRC.route });
      else if (uf === input.startUf || uf === input.endUf) out.push({ field: `route[${index}]`, problem: 'não repita a UF de início nem a de fim no percurso', source: SRC.route });
      else if (route.indexOf(uf) !== index) out.push({ field: `route[${index}]`, problem: 'UF repetida no percurso', source: SRC.route });
    });
  }

  if (!Array.isArray(input.unloading) || input.unloading.length < 1 || input.unloading.length > MANIFEST_LIMITS.unloadings) {
    out.push({ field: 'unloading', problem: 'de 1 a 1000 municípios de descarregamento', source: SRC.unloading });
  } else {
    cityProblems('unloading.cityIbge', input.endUf, input.unloading.map((item) => item?.cityIbge), 1, MANIFEST_LIMITS.unloadings, SRC.unloading, out);
    const allKeys = new Set<string>();
    input.unloading.forEach((item, index) => {
      const ctes = Array.isArray(item?.cteKeys) ? item.cteKeys : [];
      const nfes = Array.isArray(item?.nfeKeys) ? item.nfeKeys : [];
      if (input.laterLoading === true) {
        if (ctes.length + nfes.length > 0) out.push({ field: `unloading[${index}]`, problem: 'com carregamento posterior, os documentos entram pelo evento de inclusão de DF-e', source: SRC.f27 });
      } else if (ctes.length + nfes.length === 0) {
        out.push({ field: `unloading[${index}]`, problem: 'município de descarregamento sem documento vinculado (CT-e ou NF-e)', source: SRC.noDocs });
      }
      if (ctes.length + nfes.length > MANIFEST_LIMITS.documentsPerCity) out.push({ field: `unloading[${index}]`, problem: 'até 10000 documentos por município', source: SRC.unloading });
      if (input.emitterType === 'prestador_servico' && nfes.length > 0) out.push({ field: `unloading[${index}].nfeKeys`, problem: 'o prestador de serviço de transporte relaciona CT-e, não NF-e', source: SRC.f14 });
      if (input.emitterType === 'carga_propria' && ctes.length > 0) out.push({ field: `unloading[${index}].cteKeys`, problem: 'o transportador de carga própria relaciona NF-e, não CT-e', source: SRC.f15 });
      for (const [list, model, field] of [[ctes, '57', 'cteKeys'], [nfes, '55', 'nfeKeys']] as const) {
        list.forEach((key, position) => {
          if (typeof key !== 'string' || !isValidAccessKey(key) || keyModel(key) !== model) {
            invalidKeys.push({ field: `unloading[${index}].${field}[${position}]`, problem: `chave de 44 posições com DV válido e modelo ${model}`, source: SRC.key });
          } else if (allKeys.has(key)) {
            out.push({ field: `unloading[${index}].${field}[${position}]`, problem: 'documento repetido no manifesto ([decisão DZ23])' });
          }
          if (typeof key === 'string') allKeys.add(key);
        });
      }
    });
  }

  if (input.laterLoading !== undefined && typeof input.laterLoading !== 'boolean') out.push({ field: 'laterLoading', problem: 'sim ou não' });
  if (input.laterLoading === true) {
    if (input.emitterType !== 'carga_propria') out.push({ field: 'laterLoading', problem: 'só para transportador de carga própria', source: SRC.f24 });
    if (input.startUf !== input.endUf) out.push({ field: 'laterLoading', problem: 'UF de início igual à UF de fim', source: SRC.f22 });
    const single = Array.isArray(input.loadingCities) && input.loadingCities.length === 1 && Array.isArray(input.unloading) && input.unloading.length === 1
      && input.unloading[0]?.cityIbge === input.loadingCities[0];
    if (!single) out.push({ field: 'laterLoading', problem: 'um município de carregamento e um de descarregamento, o mesmo', source: SRC.f21 });
  }

  if (typeof input.vehicleId !== 'string' || !UUID.test(input.vehicleId)) out.push({ field: 'vehicleId', problem: 'veículo de tração da frota', source: 'PL MDF-e 3.00b: veicTracao 1-1' });
  const trailers = input.trailerIds ?? [];
  if (!Array.isArray(trailers) || trailers.length > MANIFEST_LIMITS.trailers) out.push({ field: 'trailerIds', problem: 'até 3 reboques', source: SRC.trailers });
  else trailers.forEach((id, index) => {
    if (typeof id !== 'string' || !UUID.test(id)) out.push({ field: `trailerIds[${index}]`, problem: 'reboque da frota', source: SRC.trailers });
    else if (id.toLowerCase() === input.vehicleId?.toLowerCase() || trailers.findIndex((item) => item?.toLowerCase() === id.toLowerCase()) !== index) {
      out.push({ field: `trailerIds[${index}]`, problem: 'veículo repetido', source: SRC.trailers });
    }
  });

  const drivers = Array.isArray(input.driverIds) ? input.driverIds : [];
  const driversMissing = drivers.length === 0;
  if (drivers.length > MANIFEST_LIMITS.drivers) out.push({ field: 'driverIds', problem: 'até 10 condutores', source: SRC.drivers });
  drivers.forEach((id, index) => {
    if (typeof id !== 'string' || !UUID.test(id)) out.push({ field: `driverIds[${index}]`, problem: 'condutor do cadastro', source: SRC.drivers });
    else if (drivers.findIndex((item) => item?.toLowerCase() === id.toLowerCase()) !== index) out.push({ field: `driverIds[${index}]`, problem: 'condutor repetido', source: SRC.drivers });
  });

  const contractors = input.contractorPartyIds ?? [];
  const needsContractor = input.emitterType === 'prestador_servico' || (input.emitterType === 'carga_propria' && input.carrierType != null);
  if (!Array.isArray(contractors) || contractors.length > MANIFEST_LIMITS.contractors) out.push({ field: 'contractorPartyIds', problem: 'até 20 contratantes', source: SRC.f94 });
  else {
    if (needsContractor && contractors.length === 0) out.push({ field: 'contractorPartyIds', problem: 'informe o contratante do transporte', source: SRC.f94 });
    contractors.forEach((id, index) => {
      if (typeof id !== 'string' || !UUID.test(id)) out.push({ field: `contractorPartyIds[${index}]`, problem: 'pessoa do cadastro', source: SRC.f94 });
    });
  }

  const cargo = input.cargo;
  if (!cargo || typeof cargo !== 'object') out.push({ field: 'cargo', problem: 'carga obrigatória (tot)', source: SRC.cargo });
  else {
    if (!Number.isSafeInteger(cargo.valueCents) || cargo.valueCents < 0 || cargo.valueCents > MANIFEST_LIMITS.cargoCents) {
      out.push({ field: 'cargo.valueCents', problem: 'centavos de 0 a 999999999999999', source: SRC.cargo });
    }
    if (typeof cargo.quantityDec !== 'string' || !QUANTITY.test(cargo.quantityDec) || Number(cargo.quantityDec) <= 0) {
      out.push({ field: 'cargo.quantityDec', problem: 'peso bruto maior que zero, até 11 inteiros e 4 casas', source: SRC.cargo });
    }
    if (!oneOf(MANIFEST_CARGO_UNITS, cargo.unit)) out.push({ field: 'cargo.unit', problem: 'KG ou TON', source: SRC.cargo });
    const product = cargo.predominantProduct ?? null;
    const type = cargo.cargoType ?? null;
    if (product !== null || type !== null) {
      if (!text(product, 1, 120)) out.push({ field: 'cargo.predominantProduct', problem: '1 a 120 caracteres', source: SRC.prodPred });
      if (!oneOf(MANIFEST_CARGO_TYPES, type)) out.push({ field: 'cargo.cargoType', problem: 'tipo de carga 01 a 11', source: SRC.prodPred });
    }
    if (cargo.ncm !== undefined && cargo.ncm !== null && !/^[0-9]{8}$/u.test(cargo.ncm)) out.push({ field: 'cargo.ncm', problem: 'NCM de 8 dígitos', source: SRC.prodPred });
  }

  const insurance = input.insurance ?? [];
  if (!Array.isArray(insurance) || insurance.length > MANIFEST_LIMITS.insurances) out.push({ field: 'insurance', problem: 'até 20 seguros', source: SRC.insurance });
  else {
    if (input.emitterType === 'prestador_servico' && insurance.length === 0) out.push({ field: 'insurance', problem: 'seguro da carga obrigatório para o prestador', source: SRC.insurance });
    insurance.forEach((item, index) => {
      const field = `insurance[${index}]`;
      if (!oneOf(MANIFEST_INSURANCE_RESPONSIBLES, item?.responsible)) out.push({ field: `${field}.responsible`, problem: 'emitente ou contratante', source: `${ANEXO}: seg/infResp/respSeg` });
      if (item?.responsible === 'contratante') {
        const doc = (item.responsibleDocument ?? '').replace(/\D/gu, '');
        if (!((doc.length === 14 && isValidCnpj(doc)) || (doc.length === 11 && isValidCpf(doc)))) {
          out.push({ field: `${field}.responsibleDocument`, problem: 'CNPJ ou CPF válido do contratante', source: SRC.f93 });
        }
      }
      const strict = input.emitterType === 'prestador_servico';
      if ((strict || item?.insurerName != null) && !text(item?.insurerName, 1, 30)) out.push({ field: `${field}.insurerName`, problem: 'nome da seguradora (1 a 30)', source: SRC.insurance });
      if ((strict || item?.insurerCnpj != null) && !(typeof item?.insurerCnpj === 'string' && isValidCnpj(item.insurerCnpj.replace(/\D/gu, '')))) {
        out.push({ field: `${field}.insurerCnpj`, problem: 'CNPJ válido da seguradora', source: SRC.insurance });
      }
      if ((strict || item?.policy != null) && !text(item?.policy, 1, 20)) out.push({ field: `${field}.policy`, problem: 'número da apólice (1 a 20)', source: SRC.insurance });
      const endorsements = item?.endorsements ?? [];
      if (!Array.isArray(endorsements) || endorsements.length > MANIFEST_LIMITS.endorsements || (strict && endorsements.length === 0)
        || endorsements.some((value) => !text(value, 1, 40))) {
        out.push({ field: `${field}.endorsements`, problem: 'averbações de 1 a 40 caracteres (ao menos uma para o prestador)', source: SRC.insurance });
      }
    });
  }

  if (typeof input.factDate !== 'string' || !DATE.test(input.factDate) || Number.isNaN(Date.parse(`${input.factDate}T00:00:00Z`))) {
    out.push({ field: 'factDate', problem: 'data AAAA-MM-DD' });
  }
  return { problems: out, invalidKeys, driversMissing };
}

function normalizeInsurance(item: Partial<ManifestInsurance> & { responsible: ManifestInsurance['responsible'] }): ManifestInsurance {
  const digits = (value: string | null | undefined) => (value ? value.replace(/\D/gu, '') : null);
  return {
    responsible: item.responsible,
    responsibleDocument: item.responsible === 'contratante' ? digits(item.responsibleDocument) : null,
    insurerName: item.insurerName?.trim() ?? null,
    insurerCnpj: digits(item.insurerCnpj),
    policy: item.policy?.trim() ?? null,
    endorsements: (item.endorsements ?? []).map((value) => value.trim()),
  };
}

export type NormalizedManifest = Omit<ManifestRow, 'id' | 'tenantId' | 'companyId' | 'status' | 'ownerId' | 'rowVersion' | 'createdAt' | 'updatedAt'
  | 'createIdempotencyKeyHash' | 'createRequestHash' | 'lastUpdateKeyHash' | 'lastUpdateRequestHash'>;

export function normalizeManifestInput(input: ManifestInput): NormalizedManifest {
  const lower = (ids: readonly string[] | undefined) => (ids ?? []).map((id) => id.toLowerCase());
  return {
    establishmentId: input.establishmentId.toLowerCase(),
    emitterType: input.emitterType,
    carrierType: input.carrierType ?? null,
    laterLoading: input.laterLoading === true,
    startUf: input.startUf,
    endUf: input.endUf,
    route: [...(input.route ?? [])],
    loadingCities: [...input.loadingCities],
    unloading: input.unloading.map((item): ManifestUnloading => ({ cityIbge: item.cityIbge, cteKeys: [...(item.cteKeys ?? [])], nfeKeys: [...(item.nfeKeys ?? [])] })),
    vehicleId: input.vehicleId.toLowerCase(),
    trailerIds: lower(input.trailerIds),
    driverIds: lower(input.driverIds),
    contractorPartyIds: lower(input.contractorPartyIds),
    cargo: {
      valueCents: input.cargo.valueCents, quantityDec: normalizeManifestQuantity(input.cargo.quantityDec), unit: input.cargo.unit,
      predominantProduct: input.cargo.predominantProduct?.trim() ?? null, cargoType: input.cargo.cargoType ?? null, ncm: input.cargo.ncm ?? null,
    },
    insurance: (input.insurance ?? []).map(normalizeInsurance),
    factDate: input.factDate,
  };
}

/** Valida e lança o erro certo (sem condutor → MDFE_DRIVER_REQUIRED; chave → FISCAL_ACCESS_KEY_INVALID; resto → MDFE_INVALID). */
export function assertValidManifest(input: ManifestInput): void {
  const { problems, invalidKeys, driversMissing } = validateManifest(input);
  if (driversMissing) throw new ManifestError('MDFE_DRIVER_REQUIRED', undefined, { problems: [{ field: 'driverIds', problem: 'ao menos 1 condutor', source: SRC.drivers }] });
  if (invalidKeys.length > 0) throw new ManifestError('FISCAL_ACCESS_KEY_INVALID', undefined, { problems: invalidKeys });
  if (problems.length > 0) throw new ManifestError('MDFE_INVALID', undefined, { problems });
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export interface ManifestAuditEvent {
  action: 'fiscal.manifest.create' | 'fiscal.manifest.update';
  resource: 'fiscal_manifest';
  recordId: string;
  summary: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface ManifestActorContext extends ManifestScope {
  actorId: string;
  /** "Só os seus" em `fiscal` (a rota decide; o serviço falha fechado). */
  ownOnly: boolean;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: chamada interna, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach | undefined;
  audit(event: ManifestAuditEvent, tx: unknown): Promise<void>;
}

export function canonicalManifestJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalManifestJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalManifestJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const manifestSha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
export const manifestKeyHash = (key: string) => manifestSha256(`dz23:fiscal-manifest:key:v1\u0000${key}`);
export const manifestId = (companyId: string, keyHash: string) => deterministicUuid('dz23:fiscal-manifest:v1', [companyId, keyHash]);

function assertKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) throw new ManifestError('MDFE_INVALID', 'A chave de envio (idempotencyKey) tem de ter de 16 a 128 caracteres.');
}

/**
 * F4-FIX-DS-C (C-04): a edição exige a versão lida (`expectedRowVersion`). Sem ela, reenviar uma edição antiga (A, depois
 * B, depois A de novo) reaplicaria A por cima de B; com ela, o reenvio velho dá 409 MDFE_CONCURRENT_UPDATE.
 */
function assertExpectedVersion(version: unknown): asserts version is number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new ManifestError('MDFE_INVALID', 'Informe a versão do manifesto que você leu (expectedRowVersion), para não gravar por cima de outra edição.');
  }
}

/** Trilha sem dado pessoal: contagens e totais (nunca CPF, nunca nome do condutor). */
function audited(row: NormalizedManifest & { rowVersion: number }): Record<string, unknown> {
  return {
    establishmentId: row.establishmentId, emitterType: row.emitterType, laterLoading: row.laterLoading, startUf: row.startUf, endUf: row.endUf, route: row.route,
    loadingCities: row.loadingCities.length, unloadings: row.unloading.length,
    documents: row.unloading.reduce((total, item) => total + item.cteKeys.length + item.nfeKeys.length, 0), vehicleId: row.vehicleId,
    trailers: row.trailerIds.length, drivers: row.driverIds.length, cargoValueCents: row.cargo.valueCents, factDate: row.factDate, rowVersion: row.rowVersion,
  };
}

export class ManifestService<Tx = unknown> {
  constructor(private readonly deps: { backend: ManifestBackend<Tx>; clock: { now(): Date } }) {}

  private get repository(): ManifestRepository<Tx> {
    return this.deps.backend.repository;
  }

  private async view(tx: Tx, scope: ManifestScope, row: ManifestRow): Promise<Manifest> {
    return this.viewWith(row, await this.repository.hasLiveFiscalDocument(tx, scope, row.id));
  }

  private viewWith(row: ManifestRow, emitted: boolean): Manifest {
    const { tenantId: _t, companyId: _c, createIdempotencyKeyHash: _k, createRequestHash: _h, lastUpdateKeyHash: _u, lastUpdateRequestHash: _r, ...rest } = row;
    return { ...rest, status: emitted ? 'emitido' : row.status };
  }

  /** Estabelecimento, frota ativa (tração do mesmo estabelecimento, reboques), condutores ativos e contratantes. */
  private async assertReferences(tx: Tx, scope: ManifestScope, manifest: NormalizedManifest, reaches?: PartyReach): Promise<void> {
    if (!(await this.repository.establishmentExists(tx, scope, manifest.establishmentId))) throw new ManifestError('MDFE_ESTABLISHMENT_NOT_FOUND');
    const fleet = this.deps.backend.fleet;
    const vehicles = await fleet.vehiclesByIds(tx, scope, [manifest.vehicleId, ...manifest.trailerIds]);
    const tractor = vehicles.find((vehicle) => vehicle.id === manifest.vehicleId);
    if (!tractor || !tractor.active || tractor.kind !== 'tracao' || tractor.establishmentId !== manifest.establishmentId) {
      throw new ManifestError('MDFE_VEHICLE_NOT_FOUND', 'O veículo de tração não está ativo na frota deste estabelecimento. Confira o cadastro de veículos.',
        { vehicleId: manifest.vehicleId });
    }
    const badTrailers = manifest.trailerIds.filter((id) => {
      const trailer = vehicles.find((vehicle) => vehicle.id === id);
      return !trailer || !trailer.active || trailer.kind !== 'reboque';
    });
    if (badTrailers.length > 0) throw new ManifestError('MDFE_VEHICLE_NOT_FOUND', 'Um reboque não está ativo na frota desta empresa. Confira o cadastro de veículos.', { trailerIds: badTrailers });
    const drivers = await fleet.driversByIds(tx, scope, manifest.driverIds);
    const missingDrivers = manifest.driverIds.filter((id) => !drivers.some((driver) => driver.id === id && driver.active));
    if (missingDrivers.length > 0) throw new ManifestError('MDFE_DRIVER_NOT_FOUND', undefined, { driverIds: missingDrivers });
    const cpfs = drivers.map((driver) => driver.cpf);
    if (new Set(cpfs).size !== cpfs.length) {
      throw new ManifestError('MDFE_INVALID', undefined, { problems: [{ field: 'driverIds', problem: 'CPF de condutor repetido', source: SRC.drivers }] });
    }
    const missingParties = await this.repository.missingParties(tx, scope, manifest.contractorPartyIds, reaches);
    if (missingParties.length > 0) throw new ManifestError('MDFE_PARTY_NOT_FOUND', undefined, { partyIds: missingParties });
  }

  async create(ctx: ManifestActorContext, input: ManifestInput & { idempotencyKey: string }): Promise<{ manifest: Manifest; replayed: boolean }> {
    const { idempotencyKey, ...body } = input;
    assertKey(idempotencyKey);
    assertValidManifest(body);
    const normalized = normalizeManifestInput(body);
    const keyHash = manifestKeyHash(idempotencyKey);
    const requestHash = manifestSha256(canonicalManifestJson(normalized));
    const scope: ManifestScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const existing = await this.repository.findByIdempotencyKey(tx, scope, keyHash);
      if (existing) {
        if (existing.createRequestHash !== requestHash) throw new ManifestError('FISCAL_IDEMPOTENCY_CONFLICT');
        if (ctx.ownOnly && existing.ownerId !== ctx.actorId) throw new ManifestError('MDFE_MANIFEST_NOT_FOUND');
        return { manifest: await this.view(tx, scope, existing), replayed: true };
      }
      await this.assertReferences(tx, scope, normalized, ctx.reachesParty);
      const at = this.deps.clock.now().toISOString();
      const row: ManifestRow = {
        ...normalized, id: manifestId(scope.companyId, keyHash), tenantId: scope.tenantId, companyId: scope.companyId, status: 'pronto', ownerId: ctx.actorId,
        rowVersion: 1, createIdempotencyKeyHash: keyHash, createRequestHash: requestHash, lastUpdateKeyHash: null, lastUpdateRequestHash: null, createdAt: at, updatedAt: at,
      };
      if (!(await this.repository.insert(tx, scope, row, ctx.actorId))) {
        const concurrent = await this.repository.findByIdempotencyKey(tx, scope, keyHash);
        if (!concurrent || concurrent.createRequestHash !== requestHash) throw new ManifestError('FISCAL_IDEMPOTENCY_CONFLICT');
        if (ctx.ownOnly && concurrent.ownerId !== ctx.actorId) throw new ManifestError('MDFE_MANIFEST_NOT_FOUND');
        return { manifest: await this.view(tx, scope, concurrent), replayed: true };
      }
      await ctx.audit({ action: 'fiscal.manifest.create', resource: 'fiscal_manifest', recordId: row.id, summary: 'Manifesto (origem do MDF-e) registrado.', after: audited(row) }, tx);
      return { manifest: await this.view(tx, scope, row), replayed: false };
    });
  }

  async update(ctx: ManifestActorContext, id: string, patch: ManifestPatch & { expectedRowVersion: number }, idempotencyKey: string): Promise<Manifest> {
    assertKey(idempotencyKey);
    assertExpectedVersion(patch.expectedRowVersion);
    if (typeof id !== 'string' || !UUID.test(id)) throw new ManifestError('MDFE_MANIFEST_NOT_FOUND');
    const scope: ManifestScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const keyHash = manifestKeyHash(`update:${id.toLowerCase()}:${idempotencyKey}`);
    return this.deps.backend.transaction(scope, async (tx) => {
      const current = await this.repository.findById(tx, scope, id.toLowerCase(), ctx.ownOnly ? ctx.actorId : undefined, { forUpdate: true });
      if (!current) throw new ManifestError('MDFE_MANIFEST_NOT_FOUND');
      const { expectedRowVersion, ...changes } = patch;
      const merged: ManifestInput = {
        establishmentId: current.establishmentId, emitterType: current.emitterType, carrierType: current.carrierType, laterLoading: current.laterLoading,
        startUf: current.startUf, endUf: current.endUf,
        route: current.route, loadingCities: current.loadingCities, unloading: current.unloading, vehicleId: current.vehicleId, trailerIds: current.trailerIds,
        driverIds: current.driverIds, contractorPartyIds: current.contractorPartyIds, cargo: current.cargo, insurance: current.insurance, factDate: current.factDate,
        ...changes,
      };
      const requestHash = manifestSha256(canonicalManifestJson(normalizeManifestInputSafe(merged)));
      if (current.lastUpdateKeyHash === keyHash) {
        if (current.lastUpdateRequestHash !== requestHash) throw new ManifestError('FISCAL_IDEMPOTENCY_CONFLICT');
        return this.view(tx, scope, current);
      }
      if (await this.repository.hasLiveFiscalDocument(tx, scope, current.id)) throw new ManifestError('FISCAL_ORIGIN_LOCKED');
      if (expectedRowVersion !== current.rowVersion) throw new ManifestError('MDFE_CONCURRENT_UPDATE');
      assertValidManifest(merged);
      const normalized = normalizeManifestInput(merged);
      await this.assertReferences(tx, scope, normalized, (party) => current.contractorPartyIds.includes(party.id) || ctx.reachesParty?.(party) !== false);
      const next: ManifestRow = {
        ...current, ...normalized, rowVersion: current.rowVersion + 1, updatedAt: this.deps.clock.now().toISOString(), lastUpdateKeyHash: keyHash, lastUpdateRequestHash: requestHash,
      };
      const saved = await this.repository.update(tx, scope, next, current.rowVersion, ctx.actorId);
      if (!saved) throw new ManifestError('MDFE_CONCURRENT_UPDATE');
      await ctx.audit({
        action: 'fiscal.manifest.update', resource: 'fiscal_manifest', recordId: saved.id, summary: 'Manifesto alterado.', before: audited(current), after: audited(saved),
      }, tx);
      return this.view(tx, scope, saved);
    });
  }

  async get(ctx: Pick<ManifestActorContext, 'tenantId' | 'companyId' | 'actorId' | 'ownOnly'>, id: string): Promise<Manifest> {
    if (typeof id !== 'string' || !UUID.test(id)) throw new ManifestError('MDFE_MANIFEST_NOT_FOUND');
    const scope: ManifestScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const row = await this.repository.findById(tx, scope, id.toLowerCase(), ctx.ownOnly ? ctx.actorId : undefined);
      if (!row) throw new ManifestError('MDFE_MANIFEST_NOT_FOUND');
      return this.view(tx, scope, row);
    });
  }

  async list(ctx: Pick<ManifestActorContext, 'tenantId' | 'companyId' | 'actorId' | 'ownOnly'>, query: ManifestListQuery): Promise<{ items: Manifest[]; total: number }> {
    const scope: ManifestScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const bounded = { ...query, limit: Math.min(Math.max(query.limit ?? 50, 1), 100), offset: Math.max(query.offset ?? 0, 0) };
    return this.deps.backend.transaction(scope, async (tx) => {
      const { rows, total } = await this.repository.list(tx, scope, bounded, ctx.ownOnly ? ctx.actorId : undefined);
      // Uma consulta para a página inteira (não uma por linha): quais manifestos têm MDF-e vivo.
      const live = await this.repository.liveFiscalDocumentOrigins(tx, scope, rows.map((row) => row.id));
      return { items: rows.map((row) => this.viewWith(row, live.has(row.id))), total };
    });
  }
}

/** Para o hash do pedido de edição: normaliza sem lançar (a validação vem logo depois). */
function normalizeManifestInputSafe(input: ManifestInput): unknown {
  try {
    return normalizeManifestInput(input);
  } catch {
    return input;
  }
}
