/**
 * F4-M3: cadastro de condutores do MDF-e (empresa inteira). O CPF é a identidade do condutor (único por empresa; não
 * muda — CPF errado = condutor novo) e é dado pessoal: a resposta traz só o CPF mascarado e a trilha nunca leva o CPF
 * (nem mascarado). Regras com fonte em `fleet.types.ts` (`validateDriver`).
 */
import { isValidCpf } from '../../../../shared/src/person-document.js';
import { FleetError, toDriverView, validateDriver } from './fleet.types.js';
import { assertFleetExpectedVersion, assertFleetKey, canonicalFleetJson, fleetKeyHash, fleetRecordId, fleetSha256, isFleetId } from './vehicle.service.js';

import type { FleetBackend, FleetRepository } from './fleet.repository.js';
import type { Driver, DriverInput, DriverPatch, DriverRow, FleetListQuery, FleetScope } from './fleet.types.js';
import type { FleetActorContext } from './vehicle.service.js';

/** CPF só com os dígitos. */
export function normalizeCpfDigits(cpf: string): string {
  return typeof cpf === 'string' ? cpf.replace(/[.\-\s]/gu, '') : cpf;
}

function audited(row: Pick<DriverRow, 'name' | 'active' | 'rowVersion'>): Record<string, unknown> {
  // Nunca o CPF (nem mascarado): LGPD, classe de guarda da H5.
  return { name: row.name, active: row.active, rowVersion: row.rowVersion };
}

export class DriverService<Tx = unknown> {
  constructor(private readonly deps: { backend: FleetBackend<Tx>; clock: { now(): Date } }) {}

  private get repository(): FleetRepository<Tx> {
    return this.deps.backend.fleet;
  }

  async create(ctx: FleetActorContext, input: DriverInput & { idempotencyKey: string }): Promise<{ driver: Driver; replayed: boolean }> {
    const { idempotencyKey, ...body } = input;
    assertFleetKey(idempotencyKey);
    const problems = validateDriver(body, { cpfRequired: true }, isValidCpf);
    if (problems.length > 0) throw new FleetError('FLEET_INVALID', undefined, { problems });
    const normalized = { name: body.name.trim(), cpf: normalizeCpfDigits(body.cpf) };
    const keyHash = fleetKeyHash('driver', idempotencyKey);
    const requestHash = fleetSha256(canonicalFleetJson(normalized));
    const scope: FleetScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const existing = await this.repository.findDriverByKey(tx, scope, keyHash);
      if (existing) {
        if (existing.createRequestHash !== requestHash) throw new FleetError('FLEET_IDEMPOTENCY_CONFLICT');
        return { driver: toDriverView(existing), replayed: true };
      }
      const at = this.deps.clock.now().toISOString();
      const row: DriverRow = {
        ...normalized, id: fleetRecordId('driver', scope.companyId, keyHash), tenantId: scope.tenantId, companyId: scope.companyId, active: true, rowVersion: 1,
        createKeyHash: keyHash, createRequestHash: requestHash, lastUpdateKeyHash: null, lastUpdateRequestHash: null, createdAt: at, updatedAt: at,
      };
      const result = await this.repository.insertDriver(tx, scope, row, ctx.actorId);
      if (result === 'duplicate') throw new FleetError('FLEET_DRIVER_DUPLICATED');
      if (result === 'key_conflict') {
        const concurrent = await this.repository.findDriverByKey(tx, scope, keyHash);
        if (!concurrent || concurrent.createRequestHash !== requestHash) throw new FleetError('FLEET_IDEMPOTENCY_CONFLICT');
        return { driver: toDriverView(concurrent), replayed: true };
      }
      await ctx.audit({ action: 'fiscal.fleet.driver_create', resource: 'transport_driver', recordId: row.id, summary: 'Condutor cadastrado.', after: audited(row) }, tx);
      return { driver: toDriverView(row), replayed: false };
    });
  }

  async update(ctx: FleetActorContext, id: string, patch: DriverPatch & { expectedRowVersion: number }, idempotencyKey: string): Promise<Driver> {
    assertFleetKey(idempotencyKey);
    assertFleetExpectedVersion(patch.expectedRowVersion);
    if (!isFleetId(id)) throw new FleetError('FLEET_DRIVER_NOT_FOUND');
    if (Object.hasOwn(patch, 'cpf')) {
      throw new FleetError('FLEET_INVALID', 'O CPF do condutor não muda. Se o CPF estiver errado, cadastre o condutor de novo e desative este.',
        { problems: [{ field: 'cpf', problem: 'não muda' }] });
    }
    const problems = validateDriver({ name: patch.name }, { cpfRequired: false }, isValidCpf);
    if (problems.length > 0) throw new FleetError('FLEET_INVALID', undefined, { problems });
    const scope: FleetScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const keyHash = fleetKeyHash('driver', `update:${id.toLowerCase()}:${idempotencyKey}`);
    return this.deps.backend.transaction(scope, async (tx) => {
      const current = await this.repository.findDriver(tx, scope, id.toLowerCase(), { forUpdate: true });
      if (!current) throw new FleetError('FLEET_DRIVER_NOT_FOUND');
      const next = { name: patch.name !== undefined ? patch.name.trim() : current.name, active: patch.active ?? current.active };
      const requestHash = fleetSha256(canonicalFleetJson(next));
      if (current.lastUpdateKeyHash === keyHash) {
        if (current.lastUpdateRequestHash !== requestHash) throw new FleetError('FLEET_IDEMPOTENCY_CONFLICT');
        return toDriverView(current);
      }
      if (patch.expectedRowVersion !== current.rowVersion) throw new FleetError('FLEET_CONCURRENT_UPDATE');
      const row: DriverRow = {
        ...current, ...next, rowVersion: current.rowVersion + 1, updatedAt: this.deps.clock.now().toISOString(), lastUpdateKeyHash: keyHash, lastUpdateRequestHash: requestHash,
      };
      const saved = await this.repository.updateDriver(tx, scope, row, current.rowVersion, ctx.actorId);
      if (!saved) throw new FleetError('FLEET_CONCURRENT_UPDATE');
      await ctx.audit({
        action: 'fiscal.fleet.driver_update', resource: 'transport_driver', recordId: saved.id, summary: 'Condutor alterado.', before: audited(current), after: audited(saved),
      }, tx);
      return toDriverView(saved);
    });
  }

  async get(scope: FleetScope, id: string): Promise<Driver> {
    if (!isFleetId(id)) throw new FleetError('FLEET_DRIVER_NOT_FOUND');
    return this.deps.backend.transaction({ tenantId: scope.tenantId, companyId: scope.companyId }, async (tx) => {
      const row = await this.repository.findDriver(tx, scope, id.toLowerCase());
      if (!row) throw new FleetError('FLEET_DRIVER_NOT_FOUND');
      return toDriverView(row);
    });
  }

  async list(scope: FleetScope, query: FleetListQuery): Promise<{ items: Driver[]; total: number }> {
    const bounded = { ...query, limit: Math.min(Math.max(query.limit ?? 50, 1), 100), offset: Math.max(query.offset ?? 0, 0) };
    return this.deps.backend.transaction({ tenantId: scope.tenantId, companyId: scope.companyId }, async (tx) => {
      const { rows, total } = await this.repository.listDrivers(tx, scope, bounded);
      return { items: rows.map(toDriverView), total };
    });
  }
}
