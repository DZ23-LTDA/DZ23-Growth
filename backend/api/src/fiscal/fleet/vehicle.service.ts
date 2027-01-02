/**
 * F4-M3: cadastro de veículos do MDF-e (tração e reboque), por estabelecimento. Criar é idempotente (mesma chave + mesmo
 * corpo = o mesmo veículo; outra chave com outro corpo → 409); alterar confere a versão; trilha `fiscal.fleet.*` na mesma
 * transação. Regras com fonte em `fleet.types.ts` (`validateVehicle`).
 */
import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { FleetError, normalizeVehicleInput, toVehicleView, validateVehicle } from './fleet.types.js';

import type { FleetBackend, FleetRepository } from './fleet.repository.js';
import type { FleetListQuery, FleetScope, Vehicle, VehicleInput, VehiclePatch, VehicleRow } from './fleet.types.js';
import type { PartyReach } from '../../parties/party-reach.js';

export interface FleetAuditEvent {
  action: 'fiscal.fleet.vehicle_create' | 'fiscal.fleet.vehicle_update' | 'fiscal.fleet.driver_create' | 'fiscal.fleet.driver_update';
  resource: 'transport_vehicle' | 'transport_driver';
  recordId: string;
  summary: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface FleetActorContext extends FleetScope {
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: chamada interna, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach | undefined;
  actorId: string;
  audit(event: FleetAuditEvent, tx: unknown): Promise<void>;
}

const KEY_PATTERN = /^[!-~]{16,128}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function canonicalFleetJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalFleetJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalFleetJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export const fleetSha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
export const fleetKeyHash = (kind: 'vehicle' | 'driver', key: string) => fleetSha256(`dz23:fleet-${kind}:key:v1\u0000${key}`);
export const fleetRecordId = (kind: 'vehicle' | 'driver', companyId: string, keyHash: string) => deterministicUuid(`dz23:fleet-${kind}:v1`, [companyId, keyHash]);

export function assertFleetKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) throw new FleetError('FLEET_INVALID', 'A chave de envio (idempotencyKey) tem de ter de 16 a 128 caracteres.');
}

/**
 * F4-FIX-DS-D (11): a edição exige a versão lida (expectedRowVersion), como o manifesto e a prestação (C-04). Sem ela,
 * reenviar uma edição antiga (A, depois B, depois A de novo) reaplicaria A por cima de B.
 */
export function assertFleetExpectedVersion(version: unknown): asserts version is number {
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new FleetError('FLEET_INVALID', 'Informe a versão do cadastro que você leu (expectedRowVersion), para não gravar por cima de outra edição.',
      { problems: [{ field: 'expectedRowVersion', problem: 'obrigatória' }] });
  }
}

export function isFleetId(id: unknown): id is string {
  return typeof id === 'string' && UUID.test(id);
}

function audited(row: VehicleRow): Record<string, unknown> {
  return {
    kind: row.kind, plate: row.plate, establishmentId: row.establishmentId, ownership: row.ownership, bodyType: row.bodyType, wheelType: row.wheelType,
    tareKg: row.tareKg, capacityKg: row.capacityKg, active: row.active, rowVersion: row.rowVersion,
  };
}

export class VehicleService<Tx = unknown> {
  constructor(private readonly deps: { backend: FleetBackend<Tx>; clock: { now(): Date } }) {}

  private get repository(): FleetRepository<Tx> {
    return this.deps.backend.fleet;
  }

  private async assertReferences(tx: Tx, scope: FleetScope, row: Pick<VehicleRow, 'establishmentId' | 'ownerPartyId'>, reaches?: PartyReach): Promise<void> {
    if (!(await this.repository.establishmentExists(tx, scope, row.establishmentId))) throw new FleetError('FLEET_ESTABLISHMENT_NOT_FOUND');
    if (row.ownerPartyId !== null && !(await this.repository.partyHasDocument(tx, scope, row.ownerPartyId, reaches))) {
      throw new FleetError('FLEET_OWNER_NOT_FOUND', undefined, { partyId: row.ownerPartyId });
    }
  }

  async create(ctx: FleetActorContext, input: VehicleInput & { idempotencyKey: string }): Promise<{ vehicle: Vehicle; replayed: boolean }> {
    const { idempotencyKey, ...body } = input;
    assertFleetKey(idempotencyKey);
    const problems = validateVehicle(body);
    if (problems.length > 0) throw new FleetError('FLEET_INVALID', undefined, { problems });
    const normalized = normalizeVehicleInput(body);
    const keyHash = fleetKeyHash('vehicle', idempotencyKey);
    const requestHash = fleetSha256(canonicalFleetJson(normalized));
    const scope: FleetScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    return this.deps.backend.transaction(scope, async (tx) => {
      const existing = await this.repository.findVehicleByKey(tx, scope, keyHash);
      if (existing) {
        if (existing.createRequestHash !== requestHash) throw new FleetError('FLEET_IDEMPOTENCY_CONFLICT');
        return { vehicle: toVehicleView(existing), replayed: true };
      }
      await this.assertReferences(tx, scope, normalized, ctx.reachesParty);
      const at = this.deps.clock.now().toISOString();
      const row: VehicleRow = {
        ...normalized, id: fleetRecordId('vehicle', scope.companyId, keyHash), tenantId: scope.tenantId, companyId: scope.companyId, active: true, rowVersion: 1,
        createKeyHash: keyHash, createRequestHash: requestHash, lastUpdateKeyHash: null, lastUpdateRequestHash: null, createdAt: at, updatedAt: at,
      };
      const result = await this.repository.insertVehicle(tx, scope, row, ctx.actorId);
      if (result === 'duplicate') throw new FleetError('FLEET_VEHICLE_DUPLICATED');
      if (result === 'key_conflict') {
        const concurrent = await this.repository.findVehicleByKey(tx, scope, keyHash);
        if (!concurrent || concurrent.createRequestHash !== requestHash) throw new FleetError('FLEET_IDEMPOTENCY_CONFLICT');
        return { vehicle: toVehicleView(concurrent), replayed: true };
      }
      await ctx.audit({
        action: 'fiscal.fleet.vehicle_create', resource: 'transport_vehicle', recordId: row.id,
        summary: `Veículo ${row.kind === 'tracao' ? 'de tração' : 'reboque'} ${row.plate} cadastrado.`, after: audited(row),
      }, tx);
      return { vehicle: toVehicleView(row), replayed: false };
    });
  }

  async update(ctx: FleetActorContext, id: string, patch: VehiclePatch & { expectedRowVersion: number }, idempotencyKey: string): Promise<Vehicle> {
    assertFleetKey(idempotencyKey);
    assertFleetExpectedVersion(patch.expectedRowVersion);
    if (!isFleetId(id)) throw new FleetError('FLEET_VEHICLE_NOT_FOUND');
    const scope: FleetScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const keyHash = fleetKeyHash('vehicle', `update:${id.toLowerCase()}:${idempotencyKey}`);
    return this.deps.backend.transaction(scope, async (tx) => {
      const current = await this.repository.findVehicle(tx, scope, id.toLowerCase(), { forUpdate: true });
      if (!current) throw new FleetError('FLEET_VEHICLE_NOT_FOUND');
      const { expectedRowVersion, active, ...changes } = patch;
      const merged: VehicleInput = {
        establishmentId: current.establishmentId, kind: current.kind, plate: current.plate, renavam: current.renavam, tareKg: current.tareKg,
        capacityKg: current.capacityKg, capacityM3: current.capacityM3, bodyType: current.bodyType, wheelType: current.wheelType, ownership: current.ownership,
        ownerPartyId: current.ownerPartyId, ownerRntrc: current.ownerRntrc, ownerType: current.ownerType, uf: current.uf, ...changes,
      };
      const problems = validateVehicle(merged);
      if (problems.length > 0) throw new FleetError('FLEET_INVALID', undefined, { problems });
      const normalized = normalizeVehicleInput(merged);
      const nextActive = active ?? current.active;
      const requestHash = fleetSha256(canonicalFleetJson({ ...normalized, active: nextActive }));
      if (current.lastUpdateKeyHash === keyHash) {
        if (current.lastUpdateRequestHash !== requestHash) throw new FleetError('FLEET_IDEMPOTENCY_CONFLICT');
        return toVehicleView(current);
      }
      if (expectedRowVersion !== current.rowVersion) throw new FleetError('FLEET_CONCURRENT_UPDATE');
      await this.assertReferences(tx, scope, normalized, (party) => party.id === current.ownerPartyId || ctx.reachesParty?.(party) !== false);
      const next: VehicleRow = {
        ...current, ...normalized, active: nextActive, rowVersion: current.rowVersion + 1, updatedAt: this.deps.clock.now().toISOString(),
        lastUpdateKeyHash: keyHash, lastUpdateRequestHash: requestHash,
      };
      const saved = await this.repository.updateVehicle(tx, scope, next, current.rowVersion, ctx.actorId);
      if (saved === 'duplicate') throw new FleetError('FLEET_VEHICLE_DUPLICATED');
      if (!saved) throw new FleetError('FLEET_CONCURRENT_UPDATE');
      await ctx.audit({
        action: 'fiscal.fleet.vehicle_update', resource: 'transport_vehicle', recordId: saved.id, summary: `Veículo ${saved.plate} alterado.`,
        before: audited(current), after: audited(saved),
      }, tx);
      return toVehicleView(saved);
    });
  }

  async get(scope: FleetScope, id: string): Promise<Vehicle> {
    if (!isFleetId(id)) throw new FleetError('FLEET_VEHICLE_NOT_FOUND');
    return this.deps.backend.transaction({ tenantId: scope.tenantId, companyId: scope.companyId }, async (tx) => {
      const row = await this.repository.findVehicle(tx, scope, id.toLowerCase());
      if (!row) throw new FleetError('FLEET_VEHICLE_NOT_FOUND');
      return toVehicleView(row);
    });
  }

  async list(scope: FleetScope, query: FleetListQuery): Promise<{ items: Vehicle[]; total: number }> {
    const bounded = { ...query, limit: Math.min(Math.max(query.limit ?? 50, 1), 100), offset: Math.max(query.offset ?? 0, 0) };
    return this.deps.backend.transaction({ tenantId: scope.tenantId, companyId: scope.companyId }, async (tx) => {
      const { rows, total } = await this.repository.listVehicles(tx, scope, bounded);
      return { items: rows.map(toVehicleView), total };
    });
  }
}
