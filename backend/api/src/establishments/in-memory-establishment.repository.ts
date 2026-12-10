import { randomUUID } from 'node:crypto';

import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../shared/src/business-date.js';
import { normalizeCnpj } from '../../../shared/src/cnpj.js';
import { EstablishmentError } from './establishment.types.js';
import { isEstablishmentId } from './establishment.repository.js';

import type { EstablishmentRepository, FiscalDocumentsCounter } from './establishment.repository.js';
import type { EstablishmentEditable, EstablishmentNewRow, EstablishmentRow, EstablishmentScope } from './establishment.types.js';

/**
 * F4-A3: estabelecimentos em memória (app de teste sem banco). Repete as recusas do banco que o serviço não confere
 * antes (CNPJ único na empresa, uma matriz por empresa, matriz ativa) com os mesmos códigos.
 */
export type InMemoryEstablishmentOptions = {
  now?: () => Date;
  /** Fuso da empresa (companies.timezone). Padrão: America/Sao_Paulo. */
  companyTimeZone?: (scope: EstablishmentScope) => string;
};

/** Linha semeada direto (como a migração faz): só o que o teste precisa; o resto em branco. */
export type EstablishmentSeed = Partial<Omit<EstablishmentRow, 'tenantId' | 'companyId'>> & Pick<EstablishmentRow, 'name' | 'cnpj' | 'isHeadOffice' | 'timeZone'>;

const key = (scope: EstablishmentScope) => `${scope.tenantId}\u0000${scope.companyId}`;

export class InMemoryEstablishmentRepository implements EstablishmentRepository<unknown> {
  private readonly rows = new Map<string, EstablishmentRow>();
  private readonly now: () => Date;
  private readonly timeZoneOf: (scope: EstablishmentScope) => string;

  constructor(options: InMemoryEstablishmentOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.timeZoneOf = options.companyTimeZone ?? (() => DEFAULT_BUSINESS_TIME_ZONE);
  }

  async list(_tx: unknown, scope: EstablishmentScope): Promise<EstablishmentRow[]> {
    return [...this.rows.values()]
      .filter((row) => key(row) === key(scope))
      .sort((a, b) => Number(b.isHeadOffice) - Number(a.isHeadOffice) || a.name.localeCompare(b.name) || a.cnpj.localeCompare(b.cnpj))
      .map((row) => ({ ...row }));
  }

  async find(_tx: unknown, scope: EstablishmentScope, id: string): Promise<EstablishmentRow | null> {
    if (!isEstablishmentId(id)) return null;
    const row = this.rows.get(id.toLowerCase());
    return row && key(row) === key(scope) ? { ...row } : null;
  }

  async insert(_tx: unknown, scope: EstablishmentScope, id: string, values: EstablishmentNewRow, actorId: string): Promise<EstablishmentRow> {
    const normalizedId = id.toLowerCase();
    if (this.rows.has(normalizedId)) throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'company_establishments_pkey' });
    this.assertConstraints(scope, normalizedId, values);
    const at = this.now().toISOString();
    const row: EstablishmentRow = {
      ...values, id: normalizedId, tenantId: scope.tenantId, companyId: scope.companyId, legacySource: null, createdAt: at, updatedAt: at,
      createdBy: actorId, updatedBy: actorId,
    };
    this.rows.set(normalizedId, row);
    return { ...row };
  }

  async update(_tx: unknown, scope: EstablishmentScope, id: string, values: Partial<EstablishmentEditable>, actorId: string): Promise<EstablishmentRow> {
    const current = await this.find(undefined, scope, id);
    if (!current) throw new EstablishmentError('ESTABLISHMENT_NOT_FOUND');
    const defined = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<EstablishmentEditable>;
    const next: EstablishmentRow = { ...current, ...defined, updatedAt: this.now().toISOString(), updatedBy: actorId };
    this.assertConstraints(scope, current.id, next);
    this.rows.set(current.id, next);
    return { ...next };
  }

  async lockCompany(): Promise<void> {
    // Memória: uma operação por vez (JavaScript), nada a travar.
  }

  async companyTimeZone(_tx: unknown, scope: EstablishmentScope): Promise<string> {
    return this.timeZoneOf(scope);
  }

  /** Grava direto, como a migração (cadastro possivelmente incompleto). Para testes. */
  async seed(scope: EstablishmentScope, seed: EstablishmentSeed): Promise<EstablishmentRow> {
    const id = (seed.id ?? randomUUID()).toLowerCase();
    const at = this.now().toISOString();
    const row: EstablishmentRow = {
      stateRegistration: null, stateRegistrationUf: null, municipalRegistration: null, cityIbge: null, uf: null, street: null, addressNumber: null,
      district: null, postalCode: null, complement: null, active: true, createRequestSha256: null, legacySource: 'company_settings', createdAt: at,
      updatedAt: at, createdBy: 'system:migracao-f4-a3', updatedBy: 'system:migracao-f4-a3',
      ...seed, id, tenantId: scope.tenantId, companyId: scope.companyId,
    };
    this.assertConstraints(scope, id, row);
    this.rows.set(id, row);
    return { ...row };
  }

  private assertConstraints(scope: EstablishmentScope, id: string, row: Pick<EstablishmentRow, 'cnpj' | 'isHeadOffice' | 'active'>): void {
    if (normalizeCnpj(row.cnpj) !== row.cnpj) throw new EstablishmentError('ESTABLISHMENT_CNPJ_INVALID');
    if (row.isHeadOffice && !row.active) throw new EstablishmentError('ESTABLISHMENT_HEAD_OFFICE_INACTIVE');
    for (const other of this.rows.values()) {
      if (other.id === id || key(other) !== key(scope)) continue;
      if (other.cnpj === row.cnpj) throw new EstablishmentError('ESTABLISHMENT_CNPJ_DUPLICATE');
      if (other.isHeadOffice && row.isHeadOffice) throw new EstablishmentError('ESTABLISHMENT_HEAD_OFFICE_EXISTS');
    }
  }
}

/** Notas emitidas por estabelecimento, semeadas pelo teste (a D4 troca pela tabela de documentos v2). */
export class InMemoryFiscalDocumentsCounter implements FiscalDocumentsCounter<unknown> {
  private readonly issued = new Map<string, number>();

  record(scope: EstablishmentScope, establishmentId: string): void {
    const id = `${key(scope)}\u0000${establishmentId.toLowerCase()}`;
    this.issued.set(id, (this.issued.get(id) ?? 0) + 1);
  }

  async countIssued(_tx: unknown, scope: EstablishmentScope, establishment: Pick<EstablishmentRow, 'id'>): Promise<number> {
    return this.issued.get(`${key(scope)}\u0000${establishment.id.toLowerCase()}`) ?? 0;
  }
}
