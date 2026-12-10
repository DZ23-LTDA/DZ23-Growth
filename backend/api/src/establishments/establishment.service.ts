import { createHash } from 'node:crypto';

import { isBusinessTimeZone } from '../../../shared/src/business-date.js';
import { normalizeCnpj } from '../../../shared/src/cnpj.js';
import { deterministicUuid } from '../../../shared/src/deterministic-id.js';
import { isUf, validateStateRegistration } from '../../../shared/src/state-registration.js';
import {
  PostgresEstablishmentRepository,
  PostgresFiscalDocumentsCounter,
  translateEstablishmentError,
} from './establishment.repository.js';
import { ESTABLISHMENT_REQUIRED_FIELDS, EstablishmentError } from './establishment.types.js';
import { InMemoryEstablishmentRepository, InMemoryFiscalDocumentsCounter } from './in-memory-establishment.repository.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { Uf } from '../../../shared/src/state-registration.js';
import type { EstablishmentRepository, FiscalDocumentsCounter } from './establishment.repository.js';
import type { InMemoryEstablishmentOptions } from './in-memory-establishment.repository.js';
import type {
  Establishment,
  EstablishmentAddressInput,
  EstablishmentEditable,
  EstablishmentInput,
  EstablishmentMissingField,
  EstablishmentPatch,
  EstablishmentRow,
  EstablishmentScope,
} from './establishment.types.js';

/**
 * F4-A3 (ADR-0005): regras dos estabelecimentos que não dependem de HTTP. Quem pode o quê é decidido na rota
 * (`plugins/establishments.ts`, `fiscal_setup` ver/editar).
 *
 * - Toda escrita roda numa transação da empresa, com a trava da empresa (matriz única, CNPJ único e raiz conferidos
 *   sem corrida) e o evento da trilha na MESMA transação (`fiscal_setup.establishment.*`).
 * - Criação idempotente: a chave vira o id (HKDF de empresa + pessoa + chave) e o hash do pedido normalizado fica
 *   gravado; a mesma chave com os mesmos dados devolve o mesmo (200); com outros dados, 409.
 * - A primeira unidade é a matriz; só uma matriz por empresa; matriz não é desativada; filial com a mesma raiz de
 *   CNPJ (8 primeiras posições) da matriz.
 * - O CNPJ trava depois da primeira nota do estabelecimento (porta `FiscalDocumentsCounter`).
 */

/** Código IBGE de cada UF (os 2 primeiros dígitos do código do município). */
export const UF_IBGE_CODES: Readonly<Record<Uf, string>> = Object.freeze({
  RO: '11', AC: '12', AM: '13', RR: '14', PA: '15', AP: '16', TO: '17', MA: '21', PI: '22', CE: '23', RN: '24', PB: '25', PE: '26', AL: '27',
  SE: '28', BA: '29', MG: '31', ES: '32', RJ: '33', SP: '35', PR: '41', SC: '42', RS: '43', MS: '50', MT: '51', GO: '52', DF: '53',
});

/** Raiz do CNPJ: as 8 primeiras posições (a mesma para a matriz e as filiais de uma pessoa jurídica). */
export const cnpjRoot = (cnpj: string) => cnpj.slice(0, 8);

/* ------------------------------------------------------------------------------------------------
 * Armazenamento (Postgres ou memória)
 * ---------------------------------------------------------------------------------------------- */

export interface EstablishmentBackend<Tx = unknown> {
  readonly repository: EstablishmentRepository<Tx>;
  readonly documents: FiscalDocumentsCounter<Tx>;
  transaction<T>(scope: EstablishmentScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function postgresEstablishmentBackend(database: DatabaseService): EstablishmentBackend<DatabaseTransaction> {
  return {
    repository: new PostgresEstablishmentRepository(),
    documents: new PostgresFiscalDocumentsCounter(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryEstablishmentBackend = EstablishmentBackend<unknown> & {
  readonly memory: { repository: InMemoryEstablishmentRepository; documents: InMemoryFiscalDocumentsCounter };
};

export function inMemoryEstablishmentBackend(options: InMemoryEstablishmentOptions = {}): InMemoryEstablishmentBackend {
  const repository = new InMemoryEstablishmentRepository(options);
  const documents = new InMemoryFiscalDocumentsCounter();
  return {
    repository,
    documents,
    transaction: async (_scope, work) => work(undefined),
    auditTransaction: () => undefined,
    memory: { repository, documents },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Normalização e validação
 * ---------------------------------------------------------------------------------------------- */

const invalid = (message: string) => new EstablishmentError('ESTABLISHMENT_INVALID', message);

function requiredText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${label}: informe um valor.`);
  const text = value.trim();
  if (text.length > max) throw invalid(`${label}: use até ${max} caracteres.`);
  return text;
}

function optionalText(value: unknown, label: string, max: number): string | null {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return null;
  return requiredText(value, label, max);
}

function cnpjOf(value: unknown): string {
  const normalized = typeof value === 'string' ? normalizeCnpj(value) : null;
  if (!normalized) throw new EstablishmentError('ESTABLISHMENT_CNPJ_INVALID');
  return normalized;
}

function ufOf(value: unknown, label = 'UF'): Uf {
  const uf = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!isUf(uf)) throw invalid(`${label}: use a sigla de uma das 27 UFs (por exemplo, SP).`);
  return uf;
}

function cityOf(value: unknown): string {
  const city = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{7}$/u.test(city)) throw invalid('Município: use o código IBGE de 7 dígitos.');
  return city;
}

function assertCityInUf(city: string | null, uf: string | null): void {
  if (city !== null && uf !== null && isUf(uf) && city.slice(0, 2) !== UF_IBGE_CODES[uf]) {
    throw new EstablishmentError('ESTABLISHMENT_CITY_UF_MISMATCH');
  }
}

function timeZoneOf(value: unknown): string {
  if (!isBusinessTimeZone(value)) throw new EstablishmentError('ESTABLISHMENT_TIME_ZONE_INVALID');
  return value;
}

type AddressColumns = Pick<EstablishmentEditable, 'street' | 'addressNumber' | 'district' | 'postalCode' | 'complement'>;

function addressOf(value: EstablishmentAddressInput | undefined): AddressColumns {
  if (!value || typeof value !== 'object') throw invalid('Endereço: informe rua, número, bairro e CEP.');
  const postalCode = typeof value.postalCode === 'string' ? value.postalCode.replace(/[.\-\s]/gu, '') : '';
  if (!/^\d{8}$/u.test(postalCode)) throw invalid('CEP: use os 8 dígitos.');
  return {
    street: requiredText(value.street, 'Rua', 200),
    addressNumber: requiredText(value.number, 'Número', 20),
    district: requiredText(value.district, 'Bairro', 120),
    postalCode,
    complement: optionalText(value.complement, 'Complemento', 120),
  };
}

/** IE normalizada pela UF da IE; `null` limpa a IE e a UF dela. */
function stateRegistrationOf(value: unknown, uf: string | null): Pick<EstablishmentEditable, 'stateRegistration' | 'stateRegistrationUf'> {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
    return { stateRegistration: null, stateRegistrationUf: null };
  }
  if (typeof value !== 'string') throw new EstablishmentError('ESTABLISHMENT_STATE_REGISTRATION_INVALID');
  if (uf === null) throw invalid('Inscrição estadual: informe a UF do estabelecimento (ou a UF da inscrição).');
  const ieUf = ufOf(uf, 'UF da inscrição estadual');
  const result = validateStateRegistration(ieUf, value);
  if (!result.valid) throw new EstablishmentError('ESTABLISHMENT_STATE_REGISTRATION_INVALID', undefined, { reason: result.reason });
  return { stateRegistration: result.normalized, stateRegistrationUf: ieUf };
}

function missingFields(row: EstablishmentRow): EstablishmentMissingField[] {
  const values: Record<EstablishmentMissingField, string | null> = {
    cityIbge: row.cityIbge, uf: row.uf, street: row.street, number: row.addressNumber, district: row.district, postalCode: row.postalCode,
  };
  return ESTABLISHMENT_REQUIRED_FIELDS.filter((field) => values[field] === null);
}

export function toEstablishment(row: EstablishmentRow): Establishment {
  return {
    id: row.id,
    companyId: row.companyId,
    isHeadOffice: row.isHeadOffice,
    name: row.name,
    cnpj: row.cnpj,
    stateRegistration: row.stateRegistration,
    stateRegistrationUf: isUf(row.stateRegistrationUf) ? row.stateRegistrationUf : null,
    municipalRegistration: row.municipalRegistration,
    cityIbge: row.cityIbge,
    uf: isUf(row.uf) ? row.uf : null,
    address: { street: row.street, number: row.addressNumber, district: row.district, postalCode: row.postalCode, complement: row.complement },
    timeZone: row.timeZone,
    active: row.active,
    missingFiscalData: missingFields(row),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Sem rua, número, bairro, CEP e complemento na trilha (o endereço fica só no cadastro). */
function auditView(row: EstablishmentRow): Record<string, unknown> {
  return {
    isHeadOffice: row.isHeadOffice, name: row.name, cnpj: row.cnpj, stateRegistration: row.stateRegistration,
    stateRegistrationUf: row.stateRegistrationUf, municipalRegistration: row.municipalRegistration, cityIbge: row.cityIbge, uf: row.uf,
    timeZone: row.timeZone, active: row.active,
  };
}

/** JSON com as chaves em ordem: o hash do pedido não depende da ordem dos campos. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((field) => `${JSON.stringify(field)}:${canonical((value as Record<string, unknown>)[field])}`).join(',')}}`;
}

/** SHA-256 do pedido de criação já normalizado (máscara e caixa do CNPJ não mudam o hash). */
const requestHashOf = (values: object) => createHash('sha256').update(canonical(values)).digest('hex');

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export type EstablishmentAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export type EstablishmentActorContext = { scope: EstablishmentScope; actorId: string; audit: EstablishmentAuditWriter };

export type EstablishmentCreated = { establishment: Establishment; replayed: boolean };

const ID_INFO = 'dz23:f4:establishment-create:v1';

/** Id do estabelecimento criado com a chave: mesma empresa + pessoa + chave → mesmo id. */
export function idempotentEstablishmentId(scope: EstablishmentScope, actorId: string, idempotencyKey: string): string {
  return deterministicUuid(ID_INFO, [scope.tenantId, scope.companyId, actorId, idempotencyKey]);
}

export class EstablishmentService<Tx = unknown> {
  constructor(private readonly backend: EstablishmentBackend<Tx>) {}

  list(scope: EstablishmentScope): Promise<Establishment[]> {
    return this.read(scope, async (tx) => (await this.backend.repository.list(tx, scope)).map(toEstablishment));
  }

  get(scope: EstablishmentScope, id: string): Promise<Establishment> {
    return this.read(scope, async (tx) => toEstablishment(await this.findRow(tx, scope, id)));
  }

  headOffice(scope: EstablishmentScope): Promise<Establishment> {
    return this.read(scope, async (tx) => {
      const row = (await this.backend.repository.list(tx, scope)).find((candidate) => candidate.isHeadOffice);
      if (!row) throw new EstablishmentError('ESTABLISHMENT_HEAD_OFFICE_NOT_FOUND');
      return toEstablishment(row);
    });
  }

  async create(ctx: EstablishmentActorContext, input: EstablishmentInput, idempotencyKey: string): Promise<Establishment> {
    return (await this.createWithReplay(ctx, input, idempotencyKey)).establishment;
  }

  async createWithReplay(ctx: EstablishmentActorContext, input: EstablishmentInput, idempotencyKey: string): Promise<EstablishmentCreated> {
    const id = idempotentEstablishmentId(ctx.scope, ctx.actorId, idempotencyKey);
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        await this.backend.repository.lockCompany(tx, ctx.scope);
        const timeZone = input.timeZone === undefined ? await this.backend.repository.companyTimeZone(tx, ctx.scope) : timeZoneOf(input.timeZone);
        const values = this.normalizeCreate(input, timeZone);
        const requestHash = requestHashOf(values);
        const existing = await this.backend.repository.find(tx, ctx.scope, id);
        if (existing) {
          if (existing.createRequestSha256 !== requestHash) throw new EstablishmentError('ESTABLISHMENT_IDEMPOTENCY_CONFLICT');
          return { establishment: toEstablishment(existing), replayed: true };
        }

        const siblings = await this.backend.repository.list(tx, ctx.scope);
        const head = siblings.find((row) => row.isHeadOffice);
        if (values.isHeadOffice && head) throw new EstablishmentError('ESTABLISHMENT_HEAD_OFFICE_EXISTS');
        if (!values.isHeadOffice && !head) throw new EstablishmentError('ESTABLISHMENT_HEAD_OFFICE_REQUIRED');
        if (head && !values.isHeadOffice && cnpjRoot(values.cnpj) !== cnpjRoot(head.cnpj)) throw new EstablishmentError('ESTABLISHMENT_CNPJ_ROOT_MISMATCH');
        if (siblings.some((row) => row.cnpj === values.cnpj)) throw new EstablishmentError('ESTABLISHMENT_CNPJ_DUPLICATE');

        const created = await this.backend.repository.insert(tx, ctx.scope, id, { ...values, createRequestSha256: requestHash }, ctx.actorId);
        await ctx.audit({
          action: 'fiscal_setup.establishment.create', resource: 'company_establishments', recordId: created.id, scope: ctx.scope,
          summary: `${created.isHeadOffice ? 'Matriz' : 'Filial'} cadastrada: ${created.name}`, after: auditView(created),
        }, this.backend.auditTransaction(tx));
        return { establishment: toEstablishment(created), replayed: false };
      });
    } catch (error) {
      const translated = translateEstablishmentError(error);
      // Corrida com a mesma chave: o segundo esbarra na chave primária (ou na matriz/CNPJ únicos) e devolve o do
      // primeiro; com outro corpo, 409.
      const race = !(translated instanceof EstablishmentError)
        || translated.code === 'ESTABLISHMENT_CNPJ_DUPLICATE' || translated.code === 'ESTABLISHMENT_HEAD_OFFICE_EXISTS';
      if (!race) throw translated;
      const winner = await this.read(ctx.scope, (tx) => this.backend.repository.find(tx, ctx.scope, id)).catch(() => null);
      if (!winner) throw translated;
      if (winner.createRequestSha256 !== requestHashOf(this.normalizeCreate(input, input.timeZone ?? winner.timeZone))) {
        throw new EstablishmentError('ESTABLISHMENT_IDEMPOTENCY_CONFLICT');
      }
      return { establishment: toEstablishment(winner), replayed: true };
    }
  }

  update(ctx: EstablishmentActorContext, id: string, patch: EstablishmentPatch): Promise<Establishment> {
    if (Object.values(patch).every((value) => value === undefined)) return Promise.reject(new EstablishmentError('ESTABLISHMENT_PATCH_EMPTY'));
    return this.write(ctx, async (tx) => {
      await this.backend.repository.lockCompany(tx, ctx.scope);
      const before = await this.findRow(tx, ctx.scope, id);
      const changes = this.normalizePatch(before, patch);

      if (changes.active === false && before.isHeadOffice) throw new EstablishmentError('ESTABLISHMENT_HEAD_OFFICE_INACTIVE');
      if (changes.cnpj !== undefined && changes.cnpj !== before.cnpj) {
        await this.assertCnpjChange(tx, ctx.scope, before, changes.cnpj);
      } else {
        delete changes.cnpj;
      }

      const after = await this.backend.repository.update(tx, ctx.scope, before.id, changes, ctx.actorId);
      await ctx.audit({
        action: 'fiscal_setup.establishment.update', resource: 'company_establishments', recordId: after.id, scope: ctx.scope,
        summary: `Estabelecimento alterado: ${after.name}`, before: auditView(before), after: auditView(after),
      }, this.backend.auditTransaction(tx));
      return toEstablishment(after);
    });
  }

  /* ---------------------------------------- apoio --------------------------------------------- */

  private normalizeCreate(input: EstablishmentInput, timeZone: string) {
    const uf = ufOf(input.uf);
    const cityIbge = cityOf(input.cityIbge);
    assertCityInUf(cityIbge, uf);
    const ieUf = input.stateRegistrationUf === undefined || input.stateRegistrationUf === null ? uf : input.stateRegistrationUf;
    return {
      isHeadOffice: input.isHeadOffice === true,
      name: requiredText(input.name, 'Nome', 120),
      cnpj: cnpjOf(input.cnpj),
      ...stateRegistrationOf(input.stateRegistration, ieUf),
      municipalRegistration: optionalText(input.municipalRegistration, 'Inscrição municipal', 30),
      cityIbge,
      uf,
      ...addressOf(input.address),
      timeZone,
      active: true,
    };
  }

  private normalizePatch(before: EstablishmentRow, patch: EstablishmentPatch): Partial<EstablishmentEditable> {
    const changes: Partial<EstablishmentEditable> = {};
    if (patch.name !== undefined) changes.name = requiredText(patch.name, 'Nome', 120);
    if (patch.cnpj !== undefined) changes.cnpj = cnpjOf(patch.cnpj);
    if (patch.uf !== undefined) changes.uf = ufOf(patch.uf);
    if (patch.cityIbge !== undefined) changes.cityIbge = cityOf(patch.cityIbge);
    if (patch.uf !== undefined || patch.cityIbge !== undefined) assertCityInUf(changes.cityIbge ?? before.cityIbge, changes.uf ?? before.uf);
    if (patch.stateRegistration !== undefined || patch.stateRegistrationUf !== undefined) {
      const ie = patch.stateRegistration === undefined ? before.stateRegistration : patch.stateRegistration;
      // UF da IE: a informada; senão a que a IE já tinha; senão a do estabelecimento.
      const ieUf = patch.stateRegistrationUf ?? before.stateRegistrationUf ?? changes.uf ?? before.uf;
      Object.assign(changes, stateRegistrationOf(ie, ieUf));
    }
    if (patch.municipalRegistration !== undefined) changes.municipalRegistration = optionalText(patch.municipalRegistration, 'Inscrição municipal', 30);
    if (patch.address !== undefined) Object.assign(changes, addressOf(patch.address));
    if (patch.timeZone !== undefined) changes.timeZone = timeZoneOf(patch.timeZone);
    if (patch.active !== undefined) {
      if (typeof patch.active !== 'boolean') throw invalid('Ativo: use verdadeiro ou falso.');
      changes.active = patch.active;
    }
    return changes;
  }

  /** CNPJ novo: trava depois da primeira nota; mesma raiz da matriz (ou das filiais, se for a matriz); único na empresa. */
  private async assertCnpjChange(tx: Tx, scope: EstablishmentScope, before: EstablishmentRow, cnpj: string): Promise<void> {
    if ((await this.backend.documents.countIssued(tx, scope, before)) > 0) throw new EstablishmentError('ESTABLISHMENT_CNPJ_LOCKED');
    const siblings = (await this.backend.repository.list(tx, scope)).filter((row) => row.id !== before.id);
    if (siblings.some((row) => row.cnpj === cnpj)) throw new EstablishmentError('ESTABLISHMENT_CNPJ_DUPLICATE');
    const others = before.isHeadOffice ? siblings : siblings.filter((row) => row.isHeadOffice);
    if (others.some((row) => cnpjRoot(row.cnpj) !== cnpjRoot(cnpj))) throw new EstablishmentError('ESTABLISHMENT_CNPJ_ROOT_MISMATCH');
  }

  private async findRow(tx: Tx, scope: EstablishmentScope, id: string): Promise<EstablishmentRow> {
    const row = await this.backend.repository.find(tx, scope, id);
    if (!row) throw new EstablishmentError('ESTABLISHMENT_NOT_FOUND');
    return row;
  }

  private async read<T>(scope: EstablishmentScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      throw translateEstablishmentError(error);
    }
  }

  private async write<T>(ctx: EstablishmentActorContext, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(ctx.scope, work);
    } catch (error) {
      throw translateEstablishmentError(error);
    }
  }
}
