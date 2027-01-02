/**
 * F4-M1: serviço da prestação de transporte (operação de origem do CT-e, CT-e OS e CT-e Simplificado).
 *
 * - `create`: valida pela regra com fonte (`validateTransportService`), confere estabelecimento e pessoas no cadastro da
 *   empresa (RLS), grava com a trilha `fiscal.transport_service.create` na MESMA transação. Idempotente: a mesma chave
 *   com o mesmo corpo devolve a mesma prestação; outro corpo → 409 FISCAL_IDEMPOTENCY_CONFLICT.
 * - `update`: recusa se houver nota viva da prestação (409 FISCAL_ORIGIN_LOCKED — a mesma regra de "uma nota viva por
 *   origem" da D4); versão da linha conferida (409 FISCAL_TRANSPORT_CONCURRENT_UPDATE); a mesma chave repetida devolve a
 *   prestação atual.
 * - `get`/`list`: "só os seus" (vendedor) filtra pelo dono da prestação e falha fechado; prestação de outra pessoa → 404.
 * - `status`: `pronta` quando valida; `faturada` quando há CT-e vivo (em andamento ou autorizado) da prestação.
 *
 * Sem imposto aqui: o cálculo é da M2. Sem relógio: o instante vem do relógio injetado.
 */
import { createHash } from 'node:crypto';

import { accessKeyMatchesModel } from '../../../../shared/src/fiscal-document-models.js';
import { isValidAccessKey } from '../../../../shared/src/fiscal-keys.js';
import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { isCalendarDate } from '../tax-rules/tax-rule.model.js';
import {
  CTE_VALID_CFOPS,
  FOREIGN_CITY_IBGE,
  MAX_DELIVERIES,
  MAX_SERVICE_VALUE_CENTS,
  MAX_TRANSPORTED_DOCUMENTS,
  TRANSPORT_OS_SERVICES,
  TRANSPORT_PARTY_ROLES,
  TRANSPORT_SERVICE_KINDS,
  TRANSPORT_SERVICE_TYPES,
  TRANSPORT_TAKERS,
  TransportServiceError,
  UF_IBGE,
} from './transport-service.types.js';

import type { TransportServiceRepository } from './transport-service.repository.js';
import type {
  TransportProblem,
  TransportScope,
  TransportService,
  TransportServiceInput,
  TransportServiceListQuery,
  TransportServicePatch,
  TransportServiceRow,
} from './transport-service.types.js';
import type { PartyReach } from '../../parties/party-reach.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const IBGE = /^[0-9]{7}$/u;
const QUANTITY = /^\d{1,11}(\.\d{1,4})?$/u;
const KEY_PATTERN = /^[!-~]{16,128}$/u;
const MAX_TEXT = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.trim().length >= min && value.trim().length <= max;
const isCents = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const SOURCE = {
  cfopList: 'MOC CT-e 4.00 Visão Geral, item 12 (relação de CFOP válidos para CT-e)',
  cfopMatrix: 'MOC CT-e 4.00 Anexo I G049–G052 (rejeições 676/519); NT CT-e 2024.002 v1.05 G044–G046',
  city: 'MOC CT-e 4.00 Anexo I: município deve pertencer à UF (rejeição 447)',
  taker: 'MOC CT-e 4.00 Anexo I G018–G021 (rejeições 460–463)',
  receivable: 'MOC CT-e 4.00 Anexo I G047 (rejeição 531); NT CT-e 2024.002 v1.05 G043',
  limit: 'MOC CT-e 4.00 Anexo I G046 (rejeição 650)',
  key: 'Chave de acesso de NF-e (modelo 55): MOC 7.0 Visão Geral §2.2.6 e A6 (fiscal-keys.ts)',
  duplicate: 'NT CT-e 2024.002 v1.05 G019 (rejeição 527: NF-e duplicada no CT-e)',
  infDoc: 'MOC CT-e 4.00 Anexo I, campo infDoc (opcional só para redespacho intermediário e vinculado a multimodal)',
  docLimit: 'MOC CT-e 4.00 Anexo I: infNF/infNFe/infOutros até 2000 documentos',
  cargo: 'MOC CT-e 4.00 Anexo I, grupo infCarga (proPred e infQ obrigatórios)',
  os: 'MOC CT-e 4.00 Anexo I, leiaute do CT-e OS (infServico; sem infCarga/infDoc; tpServ 6, 7 ou 8)',
  simplified: 'NT CT-e 2024.002 v1.05, leiaute do CT-e Simplificado (det 1–999; infCarga/vCarga obrigatório)',
  component: 'MOC CT-e 4.00 Anexo I, campo Comp/xNome (1 a 15 caracteres)',
  dz23: '[decisão DZ23] ONB-013: total = soma exata das partes',
} as const;

/* ------------------------------------------------------------------------------------------------
 * Validação (função pura; devolve a lista de problemas com a fonte)
 * ---------------------------------------------------------------------------------------------- */

function cityProblem(field: string, uf: unknown, city: unknown, out: TransportProblem[]): void {
  if (typeof city !== 'string' || !IBGE.test(city)) {
    out.push({ field, problem: 'município IBGE de 7 dígitos', source: SOURCE.city });
    return;
  }
  if (uf === 'EX') {
    if (city !== FOREIGN_CITY_IBGE) out.push({ field, problem: 'no exterior o município é 9999999', source: 'MOC CT-e 4.00 Anexo I (cMunIni/cMunFim)' });
    return;
  }
  const code = typeof uf === 'string' ? UF_IBGE[uf] : undefined;
  if (code && city.slice(0, 2) !== code) out.push({ field, problem: `o município não é da UF ${String(uf)}`, source: SOURCE.city });
}

function keysProblems(field: string, keys: unknown, out: TransportProblem[]): string[] {
  if (!Array.isArray(keys)) {
    out.push({ field, problem: 'lista de chaves de NF-e' });
    return [];
  }
  const valid: string[] = [];
  keys.forEach((key, index) => {
    if (typeof key !== 'string' || !isValidAccessKey(key) || !accessKeyMatchesModel(key, 'nfe')) {
      out.push({ field: `${field}[${index}]`, problem: 'chave de NF-e inválida (44 posições, DV, modelo 55)', source: SOURCE.key });
    } else {
      valid.push(key);
    }
  });
  return valid;
}

/** Problemas da prestação (vazio = pode gravar). `keysInvalid` separa o erro de chave (422 FISCAL_ACCESS_KEY_INVALID). */
export function validateTransportService(input: TransportServiceInput): { problems: TransportProblem[]; invalidKeys: TransportProblem[] } {
  const out: TransportProblem[] = [];
  const keyOut: TransportProblem[] = [];
  const kind = input.kind;
  if (!(TRANSPORT_SERVICE_KINDS as readonly string[]).includes(kind)) out.push({ field: 'kind', problem: 'tipo de prestação inválido' });
  if (typeof input.establishmentId !== 'string' || !UUID.test(input.establishmentId)) out.push({ field: 'establishmentId', problem: 'id do estabelecimento' });
  if (input.modal !== 'rodoviario') out.push({ field: 'modal', problem: 'só o modal rodoviário nesta versão' });
  if (!isCalendarDate(input.factDate)) out.push({ field: 'factDate', problem: 'data do fato AAAA-MM-DD' });
  if (input.operationNature !== undefined && !MAX_TEXT(input.operationNature, 1, 60)) out.push({ field: 'operationNature', problem: '1 a 60 caracteres (ide/natOp)' });

  // UF, município e CFOP pela matriz da fonte.
  const ufs = Object.keys(UF_IBGE);
  if (!ufs.includes(input.startUf)) out.push({ field: 'startUf', problem: 'UF de início inválida' });
  if (!ufs.includes(input.endUf) && input.endUf !== 'EX') out.push({ field: 'endUf', problem: 'UF de fim inválida (ou EX para o exterior)' });
  cityProblem('startCityIbge', input.startUf, input.startCityIbge, out);
  cityProblem('endCityIbge', input.endUf, input.endCityIbge, out);
  if (typeof input.cfop !== 'string' || !CTE_VALID_CFOPS.includes(input.cfop)) {
    out.push({ field: 'cfop', problem: 'CFOP fora da relação de CFOP válidos para CT-e', source: SOURCE.cfopList });
  } else {
    const expected = input.endUf === 'EX' ? '7' : input.startUf === input.endUf ? '5' : '6';
    if (input.cfop[0] !== expected) {
      out.push({ field: 'cfop', problem: `com início em ${input.startUf} e fim em ${input.endUf} o CFOP começa por ${expected}`, source: SOURCE.cfopMatrix });
    }
  }

  // Valores.
  if (!isCents(input.serviceValueCents) || input.serviceValueCents > MAX_SERVICE_VALUE_CENTS) {
    out.push({ field: 'serviceValueCents', problem: 'centavos inteiros de 0 a 999999999 (R$ 9.999.999,99)', source: SOURCE.limit });
  }
  if (!isCents(input.receivableCents)) out.push({ field: 'receivableCents', problem: 'centavos inteiros ≥ 0' });
  else if (isCents(input.serviceValueCents) && input.receivableCents > input.serviceValueCents) {
    out.push({ field: 'receivableCents', problem: 'valor a receber maior que o valor da prestação', source: SOURCE.receivable });
  }
  const components = input.components ?? [];
  if (!Array.isArray(components) || components.length > 99) out.push({ field: 'components', problem: 'até 99 componentes' });
  else {
    components.forEach((component, index) => {
      if (!MAX_TEXT(component?.name, 1, 15)) out.push({ field: `components[${index}].name`, problem: '1 a 15 caracteres', source: SOURCE.component });
      if (!isCents(component?.valueCents)) out.push({ field: `components[${index}].valueCents`, problem: 'centavos inteiros ≥ 0' });
    });
    const sum = components.reduce((total, component) => total + (isCents(component?.valueCents) ? component.valueCents : 0), 0);
    if (components.length > 0 && isCents(input.serviceValueCents) && sum !== input.serviceValueCents) {
      out.push({ field: 'components', problem: `os componentes somam ${sum} e a prestação vale ${input.serviceValueCents}`, source: SOURCE.dz23 });
    }
  }

  // Atores e tomador.
  const parties = Array.isArray(input.parties) ? input.parties : [];
  if (!Array.isArray(input.parties)) out.push({ field: 'parties', problem: 'lista de pessoas da prestação' });
  const roles = new Map<string, number>();
  parties.forEach((party, index) => {
    if (typeof party?.partyId !== 'string' || !UUID.test(party.partyId)) out.push({ field: `parties[${index}].partyId`, problem: 'id da pessoa' });
    if (!(TRANSPORT_PARTY_ROLES as readonly string[]).includes(party?.role)) out.push({ field: `parties[${index}].role`, problem: 'papel inválido' });
    roles.set(party?.role, (roles.get(party?.role) ?? 0) + 1);
  });
  const simplified = kind === 'carga_simplificado';
  for (const [role, count] of roles) {
    // No simplificado há vários destinatários (uma entrega por destinatário); os outros papéis são únicos.
    if (count > 1 && !(simplified && role === 'destinatario')) out.push({ field: 'parties', problem: `o papel ${role} aparece mais de uma vez` });
  }
  if (!(TRANSPORT_TAKERS as readonly string[]).includes(input.taker)) out.push({ field: 'taker', problem: 'tomador inválido' });
  else if (input.taker === 'outro') {
    if (!roles.has('tomador_outro')) out.push({ field: 'taker', problem: 'tomador "outro" exige a pessoa no papel tomador_outro (grupo toma4)', source: SOURCE.taker });
  } else {
    if (!roles.has(input.taker)) out.push({ field: 'taker', problem: `tomador indicado como ${input.taker}, mas não há ${input.taker} na prestação`, source: SOURCE.taker });
    if (roles.has('tomador_outro')) out.push({ field: 'parties', problem: 'tomador_outro só quando o tomador é "outro"' });
    if (simplified && input.taker === 'destinatario' && (roles.get('destinatario') ?? 0) > 1) {
      out.push({ field: 'taker', problem: 'no simplificado com vários destinatários o tomador não pode ser "destinatário" (um único tomador)', source: SOURCE.simplified });
    }
  }

  // Por tipo.
  const allKeys: string[] = [];
  if (kind === 'pessoas_valores') {
    if (input.cargo !== null && input.cargo !== undefined) out.push({ field: 'cargo', problem: 'o CT-e OS não tem carga (infCarga)', source: SOURCE.os });
    if ((input.transportedKeys ?? []).length > 0) out.push({ field: 'transportedKeys', problem: 'o CT-e OS não tem documentos transportados (infDoc)', source: SOURCE.os });
    if ((input.deliveries ?? []).length > 0) out.push({ field: 'deliveries', problem: 'entregas só no CT-e Simplificado' });
    if (!(TRANSPORT_OS_SERVICES as readonly string[]).includes(input.osService ?? '')) out.push({ field: 'osService', problem: 'tipo do serviço do CT-e OS (pessoas, valores ou excesso de bagagem)', source: SOURCE.os });
    if (!MAX_TEXT(input.serviceDescription, 1, 30)) out.push({ field: 'serviceDescription', problem: 'descrição do serviço (1 a 30 caracteres, infServico/xDescServ)', source: SOURCE.os });
    if (input.taker !== 'outro') out.push({ field: 'taker', problem: 'no CT-e OS o tomador é a pessoa do papel tomador_outro (grupo toma)', source: SOURCE.os });
    if (parties.some((party) => party?.role !== 'tomador_outro')) out.push({ field: 'parties', problem: 'o CT-e OS só tem o tomador (sem remetente, destinatário etc.)', source: SOURCE.os });
  } else {
    if (input.osService !== undefined && input.osService !== null) out.push({ field: 'osService', problem: 'só no CT-e OS' });
    if (input.serviceDescription !== undefined && input.serviceDescription !== null) out.push({ field: 'serviceDescription', problem: 'só no CT-e OS' });
    if (!(TRANSPORT_SERVICE_TYPES as readonly string[]).includes(input.serviceType)) out.push({ field: 'serviceType', problem: 'tipo do serviço inválido' });
    const cargo = input.cargo;
    if (!cargo) out.push({ field: 'cargo', problem: 'informe a carga (produto predominante e quantidades)', source: SOURCE.cargo });
    else {
      if (!isCents(cargo.valueCents)) out.push({ field: 'cargo.valueCents', problem: 'centavos inteiros ≥ 0' });
      if (!MAX_TEXT(cargo.predominantProduct, 1, 60)) out.push({ field: 'cargo.predominantProduct', problem: '1 a 60 caracteres', source: SOURCE.cargo });
      if (!Array.isArray(cargo.quantities) || cargo.quantities.length === 0) out.push({ field: 'cargo.quantities', problem: 'ao menos uma quantidade (infQ)', source: SOURCE.cargo });
      else cargo.quantities.forEach((quantity, index) => {
        if (!['00', '01', '02', '03', '04', '05'].includes(quantity?.unit)) out.push({ field: `cargo.quantities[${index}].unit`, problem: 'unidade 00 a 05 (cUnid)', source: SOURCE.cargo });
        if (!MAX_TEXT(quantity?.type, 1, 20)) out.push({ field: `cargo.quantities[${index}].type`, problem: '1 a 20 caracteres (tpMed)' });
        if (typeof quantity?.quantityDec !== 'string' || !QUANTITY.test(quantity.quantityDec)) out.push({ field: `cargo.quantities[${index}].quantityDec`, problem: 'decimal de até 11 inteiros e 4 casas (qCarga)' });
      });
    }
    if (simplified) {
      if (input.serviceType !== 'normal' && input.serviceType !== 'subcontratacao' && input.serviceType !== 'redespacho') {
        out.push({ field: 'serviceType', problem: 'o simplificado aceita normal, subcontratação ou redespacho (tpServ 0, 1 ou 2)', source: SOURCE.simplified });
      }
      if (input.endUf === 'EX') out.push({ field: 'endUf', problem: 'o simplificado é para prestação intermunicipal ou interestadual', source: SOURCE.simplified });
      const deliveries = input.deliveries ?? [];
      if (!Array.isArray(deliveries) || deliveries.length === 0 || deliveries.length > MAX_DELIVERIES) {
        out.push({ field: 'deliveries', problem: `de 1 a ${MAX_DELIVERIES} entregas (det)`, source: SOURCE.simplified });
      } else {
        const recipients = new Set(parties.filter((party) => party?.role === 'destinatario').map((party) => party.partyId));
        let sum = 0;
        deliveries.forEach((delivery, index) => {
          if (!recipients.has(delivery?.recipientPartyId)) out.push({ field: `deliveries[${index}].recipientPartyId`, problem: 'o destinatário da entrega tem de estar na prestação' });
          if (!isCents(delivery?.valueCents)) out.push({ field: `deliveries[${index}].valueCents`, problem: 'centavos inteiros ≥ 0' });
          else sum += delivery.valueCents;
          if (delivery?.endCityIbge !== undefined && (typeof delivery.endCityIbge !== 'string' || !IBGE.test(delivery.endCityIbge))) {
            out.push({ field: `deliveries[${index}].endCityIbge`, problem: 'município IBGE de 7 dígitos', source: SOURCE.city });
          }
          const keys = keysProblems(`deliveries[${index}].transportedKeys`, delivery?.transportedKeys, keyOut);
          if (keys.length === 0 && Array.isArray(delivery?.transportedKeys) && delivery.transportedKeys.length === 0) {
            out.push({ field: `deliveries[${index}].transportedKeys`, problem: 'ao menos uma NF-e por entrega', source: SOURCE.simplified });
          }
          allKeys.push(...keys);
        });
        if (new Set(deliveries.map((delivery) => delivery?.recipientPartyId)).size !== deliveries.length) {
          out.push({ field: 'deliveries', problem: 'uma entrega por destinatário', source: SOURCE.simplified });
        }
        if (isCents(input.serviceValueCents) && sum !== input.serviceValueCents) {
          out.push({ field: 'deliveries', problem: `as entregas somam ${sum} e a prestação vale ${input.serviceValueCents}`, source: SOURCE.dz23 });
        }
        if (cargo && !isCents(cargo.valueCents)) out.push({ field: 'cargo.valueCents', problem: 'valor da carga obrigatório no simplificado', source: SOURCE.simplified });
      }
      // No simplificado as chaves vêm das entregas; a lista geral, se vier, tem de ser a mesma.
      const top = input.transportedKeys ?? [];
      if (top.length > 0 && [...top].sort().join() !== [...allKeys].sort().join()) {
        out.push({ field: 'transportedKeys', problem: 'no simplificado as chaves são as das entregas' });
      }
    } else {
      if ((input.deliveries ?? []).length > 0) out.push({ field: 'deliveries', problem: 'entregas só no CT-e Simplificado' });
      allKeys.push(...keysProblems('transportedKeys', input.transportedKeys, keyOut));
      const optional = input.serviceType === 'redespacho_intermediario' || input.serviceType === 'vinculado_multimodal';
      if (!optional && Array.isArray(input.transportedKeys) && input.transportedKeys.length === 0) {
        out.push({ field: 'transportedKeys', problem: 'informe as NF-e transportadas (infDoc)', source: SOURCE.infDoc });
      }
    }
    if (allKeys.length > MAX_TRANSPORTED_DOCUMENTS) out.push({ field: 'transportedKeys', problem: `até ${MAX_TRANSPORTED_DOCUMENTS} documentos`, source: SOURCE.docLimit });
    if (new Set(allKeys).size !== allKeys.length) out.push({ field: 'transportedKeys', problem: 'NF-e repetida na prestação', source: SOURCE.duplicate });
  }
  return { problems: out, invalidKeys: keyOut };
}

/** Prestação normalizada (padrões preenchidos; chaves do simplificado = união das entregas). */
export function normalizeTransportInput(input: TransportServiceInput): Omit<TransportServiceInput, 'osService' | 'serviceDescription' | 'deliveries' | 'components' | 'operationNature'>
  & Required<Pick<TransportServiceInput, 'osService' | 'serviceDescription' | 'deliveries' | 'components' | 'operationNature'>> {
  const deliveries = (input.deliveries ?? []).map((delivery) => ({
    recipientPartyId: delivery.recipientPartyId.toLowerCase(), transportedKeys: [...delivery.transportedKeys], valueCents: delivery.valueCents,
    endCityIbge: delivery.endCityIbge ?? input.endCityIbge,
  }));
  return {
    establishmentId: input.establishmentId.toLowerCase(),
    kind: input.kind,
    cfop: input.cfop,
    operationNature: (input.operationNature ?? 'PRESTACAO DE SERVICO DE TRANSPORTE').trim(),
    modal: 'rodoviario',
    serviceType: input.kind === 'pessoas_valores' ? 'normal' : input.serviceType,
    osService: input.kind === 'pessoas_valores' ? (input.osService ?? null) : null,
    serviceDescription: input.kind === 'pessoas_valores' ? (input.serviceDescription ?? '').trim() : null,
    startUf: input.startUf,
    startCityIbge: input.startCityIbge,
    endUf: input.endUf,
    endCityIbge: input.endCityIbge,
    taker: input.taker,
    parties: input.parties.map((party) => ({ partyId: party.partyId.toLowerCase(), role: party.role })),
    serviceValueCents: input.serviceValueCents,
    receivableCents: input.receivableCents,
    components: (input.components ?? []).map((component) => ({ name: component.name.trim(), valueCents: component.valueCents })),
    cargo: input.kind === 'pessoas_valores' || !input.cargo ? null : {
      valueCents: input.cargo.valueCents, predominantProduct: input.cargo.predominantProduct.trim(),
      quantities: input.cargo.quantities.map((quantity) => ({ unit: quantity.unit, type: quantity.type.trim(), quantityDec: quantity.quantityDec })),
    },
    transportedKeys: input.kind === 'carga_simplificado' ? deliveries.flatMap((delivery) => delivery.transportedKeys) : [...(input.transportedKeys ?? [])],
    deliveries,
    factDate: input.factDate,
  };
}

function assertValid(input: TransportServiceInput): void {
  const { problems, invalidKeys } = validateTransportService(input);
  if (invalidKeys.length > 0) throw new TransportServiceError('FISCAL_ACCESS_KEY_INVALID', undefined, { problems: invalidKeys });
  if (problems.length > 0) throw new TransportServiceError('FISCAL_TRANSPORT_INVALID', undefined, { problems });
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export interface TransportAuditEvent {
  action: 'fiscal.transport_service.create' | 'fiscal.transport_service.update';
  resource: 'transport_service';
  recordId: string;
  summary: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface TransportActorContext extends TransportScope {
  actorId: string;
  /** "Só os seus" em `fiscal` (a rota decide; o serviço falha fechado). */
  ownOnly: boolean;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: chamada interna, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach | undefined;
  audit(event: TransportAuditEvent, tx: unknown): Promise<void>;
}

export interface TransportServiceBackend<Tx = unknown> {
  readonly repository: TransportServiceRepository<Tx>;
  transaction<T>(scope: TransportScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export function canonicalTransportJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalTransportJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalTransportJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
export const transportKeyHash = (key: string) => sha256(`dz23:transport-service:key:v1\u0000${key}`);

export function transportServiceId(companyId: string, keyHash: string): string {
  return deterministicUuid('dz23:transport-service:v1', [companyId, keyHash]);
}

function assertKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    throw new TransportServiceError('FISCAL_TRANSPORT_INVALID', 'A chave de envio (idempotencyKey) tem de ter de 16 a 128 caracteres.');
  }
}

/**
 * F4-FIX-DS-C (C-04): a edição exige a versão lida (`expectedRowVersion`). Sem ela, reenviar uma edição antiga (A, depois
 * B, depois A de novo) reaplicaria A por cima de B; com ela, o reenvio velho dá 409 FISCAL_TRANSPORT_CONCURRENT_UPDATE.
 */
function assertExpectedVersion(version: unknown): asserts version is number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new TransportServiceError('FISCAL_TRANSPORT_INVALID', 'Informe a versão da prestação que você leu (expectedRowVersion), para não gravar por cima de outra edição.');
  }
}

function auditView(row: TransportServiceRow): Record<string, unknown> {
  return {
    kind: row.kind, establishmentId: row.establishmentId, cfop: row.cfop, startUf: row.startUf, endUf: row.endUf, taker: row.taker,
    serviceValueCents: row.serviceValueCents, receivableCents: row.receivableCents, transportedDocuments: row.transportedKeys.length,
    deliveries: row.deliveries.length, factDate: row.factDate, rowVersion: row.rowVersion,
  };
}

export class TransportServiceService<Tx = unknown> {
  constructor(private readonly deps: { backend: TransportServiceBackend<Tx>; clock: { now(): Date } }) {}

  private get repository(): TransportServiceRepository<Tx> {
    return this.deps.backend.repository;
  }

  private async view(tx: Tx, scope: TransportScope, row: TransportServiceRow): Promise<TransportService> {
    return this.viewWith(row, await this.repository.hasLiveFiscalDocument(tx, scope, row.id));
  }

  private viewWith(row: TransportServiceRow, locked: boolean): TransportService {
    const { tenantId: _t, companyId: _c, createIdempotencyKeyHash: _k, createRequestHash: _h, lastUpdateKeyHash: _u, lastUpdateRequestHash: _r, ...rest } = row;
    return { ...rest, status: locked ? 'faturada' : row.status };
  }

  private async assertReferences(tx: Tx, scope: TransportScope, input: { establishmentId: string; parties: Array<{ partyId: string }> }, reaches?: PartyReach): Promise<void> {
    if (!(await this.repository.establishmentExists(tx, scope, input.establishmentId))) throw new TransportServiceError('FISCAL_TRANSPORT_ESTABLISHMENT_NOT_FOUND');
    const missing = await this.repository.missingParties(tx, scope, [...new Set(input.parties.map((party) => party.partyId))], reaches);
    if (missing.length > 0) throw new TransportServiceError('FISCAL_TRANSPORT_PARTY_NOT_FOUND', undefined, { partyIds: missing });
  }

  async create(ctx: TransportActorContext, input: TransportServiceInput & { idempotencyKey: string }): Promise<{ service: TransportService; replayed: boolean }> {
    const { idempotencyKey, ...body } = input;
    assertKey(idempotencyKey);
    assertValid(body);
    const normalized = normalizeTransportInput(body);
    const keyHash = transportKeyHash(idempotencyKey);
    const requestHash = sha256(canonicalTransportJson(normalized));
    const scope: TransportScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const existing = await this.repository.findByIdempotencyKey(tx, scope, keyHash);
      if (existing) {
        if (existing.createRequestHash !== requestHash) throw new TransportServiceError('FISCAL_IDEMPOTENCY_CONFLICT');
        if (ctx.ownOnly && existing.ownerId !== ctx.actorId) throw new TransportServiceError('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
        return { service: await this.view(tx, scope, existing), replayed: true };
      }
      await this.assertReferences(tx, scope, normalized, ctx.reachesParty);
      const at = this.deps.clock.now().toISOString();
      const row: TransportServiceRow = {
        ...normalized,
        id: transportServiceId(scope.companyId, keyHash),
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        status: 'pronta',
        ownerId: ctx.actorId,
        rowVersion: 1,
        createIdempotencyKeyHash: keyHash,
        createRequestHash: requestHash,
        lastUpdateKeyHash: null,
        lastUpdateRequestHash: null,
        createdAt: at,
        updatedAt: at,
      };
      if (!(await this.repository.insert(tx, scope, row, ctx.actorId))) {
        const concurrent = await this.repository.findByIdempotencyKey(tx, scope, keyHash);
        if (!concurrent || concurrent.createRequestHash !== requestHash) throw new TransportServiceError('FISCAL_IDEMPOTENCY_CONFLICT');
        if (ctx.ownOnly && concurrent.ownerId !== ctx.actorId) throw new TransportServiceError('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
        return { service: await this.view(tx, scope, concurrent), replayed: true };
      }
      await ctx.audit({
        action: 'fiscal.transport_service.create', resource: 'transport_service', recordId: row.id,
        summary: `Prestação de transporte (${row.kind}) registrada.`, after: auditView(row),
      }, tx);
      return { service: await this.view(tx, scope, row), replayed: false };
    });
  }

  async update(ctx: TransportActorContext, id: string, patch: TransportServicePatch & { expectedRowVersion: number }, idempotencyKey: string): Promise<TransportService> {
    assertKey(idempotencyKey);
    assertExpectedVersion(patch.expectedRowVersion);
    if (typeof id !== 'string' || !UUID.test(id)) throw new TransportServiceError('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
    const scope: TransportScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const keyHash = transportKeyHash(`update:${id.toLowerCase()}:${idempotencyKey}`);
    return this.deps.backend.transaction(scope, async (tx) => {
      const current = await this.repository.findById(tx, scope, id.toLowerCase(), ctx.ownOnly ? ctx.actorId : undefined, { forUpdate: true });
      if (!current) throw new TransportServiceError('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
      const { expectedRowVersion, ...changes } = patch;
      const merged: TransportServiceInput = {
        establishmentId: current.establishmentId, kind: current.kind, cfop: current.cfop, operationNature: current.operationNature, modal: current.modal,
        serviceType: current.serviceType, osService: current.osService, serviceDescription: current.serviceDescription, startUf: current.startUf,
        startCityIbge: current.startCityIbge, endUf: current.endUf, endCityIbge: current.endCityIbge, taker: current.taker, parties: current.parties,
        serviceValueCents: current.serviceValueCents, receivableCents: current.receivableCents, components: current.components, cargo: current.cargo,
        transportedKeys: current.kind === 'carga_simplificado' ? [] : current.transportedKeys, deliveries: current.deliveries, factDate: current.factDate,
        ...changes,
      };
      if (current.kind === 'carga_simplificado' && changes.transportedKeys === undefined) merged.transportedKeys = [];
      const normalized = normalizeTransportInput(merged);
      const requestHash = sha256(canonicalTransportJson(normalized));
      if (current.lastUpdateKeyHash === keyHash) {
        if (current.lastUpdateRequestHash !== requestHash) throw new TransportServiceError('FISCAL_IDEMPOTENCY_CONFLICT');
        return this.view(tx, scope, current);
      }
      if (await this.repository.hasLiveFiscalDocument(tx, scope, current.id)) throw new TransportServiceError('FISCAL_ORIGIN_LOCKED');
      if (expectedRowVersion !== current.rowVersion) throw new TransportServiceError('FISCAL_TRANSPORT_CONCURRENT_UPDATE');
      assertValid(merged);
      await this.assertReferences(tx, scope, normalized, (party) => current.parties.some((kept) => kept.partyId === party.id) || ctx.reachesParty?.(party) !== false);
      const next: TransportServiceRow = {
        ...current, ...normalized, rowVersion: current.rowVersion + 1, updatedAt: this.deps.clock.now().toISOString(),
        lastUpdateKeyHash: keyHash, lastUpdateRequestHash: requestHash,
      };
      const saved = await this.repository.update(tx, scope, next, current.rowVersion, ctx.actorId);
      if (!saved) throw new TransportServiceError('FISCAL_TRANSPORT_CONCURRENT_UPDATE');
      await ctx.audit({
        action: 'fiscal.transport_service.update', resource: 'transport_service', recordId: saved.id,
        summary: 'Prestação de transporte alterada.', before: auditView(current), after: auditView(saved),
      }, tx);
      return this.view(tx, scope, saved);
    });
  }

  async get(ctx: Pick<TransportActorContext, 'tenantId' | 'companyId' | 'actorId' | 'ownOnly'>, id: string): Promise<TransportService> {
    if (typeof id !== 'string' || !UUID.test(id)) throw new TransportServiceError('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
    const scope: TransportScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const row = await this.repository.findById(tx, scope, id.toLowerCase(), ctx.ownOnly ? ctx.actorId : undefined);
      if (!row) throw new TransportServiceError('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
      return this.view(tx, scope, row);
    });
  }

  async list(ctx: Pick<TransportActorContext, 'tenantId' | 'companyId' | 'actorId' | 'ownOnly'>, query: TransportServiceListQuery): Promise<{ items: TransportService[]; total: number }> {
    const scope: TransportScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const bounded = { ...query, limit: Math.min(Math.max(query.limit ?? 50, 1), 100), offset: Math.max(query.offset ?? 0, 0) };
    return this.deps.backend.transaction(scope, async (tx) => {
      const { rows, total } = await this.repository.list(tx, scope, bounded, ctx.ownOnly ? ctx.actorId : undefined);
      // Uma consulta para a página inteira (não uma por linha): quais prestações têm nota viva.
      const live = await this.repository.liveFiscalDocumentOrigins(tx, scope, rows.map((row) => row.id));
      return { items: rows.map((row) => this.viewWith(row, live.has(row.id))), total };
    });
  }
}
