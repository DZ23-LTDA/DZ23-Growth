import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { InMemoryInventoryLocationRepository } from './in-memory-location.repository.js';
import { PostgresInventoryLocationRepository, isInventoryLocationId, translateInventoryLocationError } from './location.repository.js';
import { InventoryLocationError } from './location.types.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { InMemoryInventoryLocationOptions } from './in-memory-location.repository.js';
import type { InventoryLocationRepository } from './location.repository.js';
import type {
  InventoryActorContext,
  InventoryLocation,
  InventoryLocationEditable,
  InventoryLocationInput,
  InventoryLocationPatch,
  InventoryLocationRow,
  InventoryScope,
} from './location.types.js';

/**
 * F5-B1 (ADR-0007 §2.7): regras dos depósitos que não dependem de HTTP. Quem pode o quê é decidido na rota
 * (`plugins/inventory-locations.ts`, `inventory` ver/editar, unidade do usuário).
 *
 * - Toda escrita roda numa transação da empresa, com o evento da trilha na MESMA transação (`inventory.location.*`).
 * - Criação idempotente: a chave vira o id (HKDF de empresa + pessoa + chave) e o hash do pedido normalizado fica gravado;
 *   mesma chave e mesmos dados → o mesmo depósito (replayed); outros dados → 409.
 * - Sem trava própria: o banco é a rede (código único, um padrão de venda por unidade, padrão ativo, unidade da empresa,
 *   desativar com saldo e unidade imutável depois do 1º movimento) e o serviço traduz a recusa para o código do domínio.
 */

/* ------------------------------------------------------------------------------------------------
 * Armazenamento (Postgres ou memória)
 * ---------------------------------------------------------------------------------------------- */

export interface InventoryLocationBackend<Tx = unknown> {
  readonly repository: InventoryLocationRepository<Tx>;
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function postgresInventoryLocationBackend(database: DatabaseService): InventoryLocationBackend<DatabaseTransaction> {
  return {
    repository: new PostgresInventoryLocationRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryInventoryLocationBackend = InventoryLocationBackend<unknown> & {
  readonly memory: { repository: InMemoryInventoryLocationRepository };
};

export function inMemoryInventoryLocationBackend(options: InMemoryInventoryLocationOptions = {}): InMemoryInventoryLocationBackend {
  const repository = new InMemoryInventoryLocationRepository(options);
  return {
    repository,
    transaction: async (_scope, work) => work(undefined),
    auditTransaction: () => undefined,
    memory: { repository },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Normalização
 * ---------------------------------------------------------------------------------------------- */

const CODE = /^[A-Z0-9][A-Z0-9_-]{0,39}$/u;
const invalid = (message?: string) => new InventoryLocationError('INVENTORY_LOCATION_INVALID', message);

function nameOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalid('Nome do depósito: informe um nome.');
  const name = value.trim();
  if (name.length > 120) throw invalid('Nome do depósito: use até 120 caracteres.');
  return name;
}

function codeOf(value: unknown): string {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!CODE.test(code)) throw invalid();
  return code;
}

function flagOf(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw invalid(`${label}: use verdadeiro ou falso.`);
  return value;
}

export function toInventoryLocation(row: InventoryLocationRow): InventoryLocation {
  return {
    id: row.id, businessUnitId: row.businessUnitId, name: row.name, code: row.code, isDefaultForSales: row.isDefaultForSales, active: row.active,
  };
}

/** JSON com as chaves em ordem: o hash do pedido não depende da ordem dos campos. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((field) => `${JSON.stringify(field)}:${canonical((value as Record<string, unknown>)[field])}`).join(',')}}`;
}

const requestHashOf = (values: object) => createHash('sha256').update(canonical(values)).digest('hex');

const ID_INFO = 'dz23:f5:inventory-location-create:v1';

/** Id do depósito criado com a chave: mesma empresa + pessoa + chave → mesmo id. */
export function idempotentInventoryLocationId(scope: InventoryScope, actorId: string, idempotencyKey: string): string {
  return deterministicUuid(ID_INFO, [scope.tenantId, scope.companyId, actorId, idempotencyKey]);
}

export type InventoryLocationCreated = { location: InventoryLocation; replayed: boolean };

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export class InventoryLocationService<Tx = unknown> {
  constructor(private readonly backend: InventoryLocationBackend<Tx>) {}

  /** Depósitos da empresa: sem unidade primeiro, depois por unidade, código e id. */
  list(scope: InventoryScope): Promise<InventoryLocation[]> {
    return this.run(scope, async (tx) => (await this.backend.repository.list(tx, scope)).map(toInventoryLocation));
  }

  /** Depósito da empresa; outra empresa ou inexistente → 404 (a mesma resposta). */
  get(scope: InventoryScope, id: string): Promise<InventoryLocation> {
    return this.run(scope, async (tx) => toInventoryLocation(await this.findRow(tx, scope, id)));
  }

  async create(ctx: InventoryActorContext, input: InventoryLocationInput, idempotencyKey: string): Promise<InventoryLocation> {
    return (await this.createWithReplay(ctx, input, idempotencyKey)).location;
  }

  async createWithReplay(ctx: InventoryActorContext, input: InventoryLocationInput, idempotencyKey: string): Promise<InventoryLocationCreated> {
    const values = this.normalizeCreate(input);
    const requestHash = requestHashOf(values);
    const id = idempotentInventoryLocationId(ctx.scope, ctx.actorId, idempotencyKey);
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const existing = await this.backend.repository.find(tx, ctx.scope, id);
        if (existing) return this.replayOf(existing, requestHash);
        if (values.businessUnitId !== null && !(await this.backend.repository.businessUnitExists(tx, ctx.scope, values.businessUnitId))) {
          throw new InventoryLocationError('INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND');
        }
        const created = await this.backend.repository.insert(tx, ctx.scope, id, { ...values, active: true, createRequestSha256: requestHash }, ctx.actorId);
        await ctx.audit({
          action: 'inventory.location.create', resource: 'inventory_locations', recordId: created.id, scope: ctx.scope,
          summary: `Depósito cadastrado: ${created.code} — ${created.name}`, after: auditView(created),
        }, this.backend.auditTransaction(tx));
        return { location: toInventoryLocation(created), replayed: false };
      });
    } catch (error) {
      const translated = translateInventoryLocationError(error);
      // Corrida com a mesma chave: o segundo esbarra na chave primária (ou no código/padrão únicos) e devolve o do
      // primeiro; com outro corpo, 409. Junção F5 onda 2 (baixo da B1): SÓ essas recusas de unicidade procuram o
      // vencedor — erro de infraestrutura (conexão, prazo, etc.) sobe como veio, nunca vira "repetição".
      if (translated instanceof InventoryLocationError
        ? !['INVENTORY_LOCATION_CODE_DUPLICATE', 'INVENTORY_LOCATION_DEFAULT_EXISTS'].includes(translated.code)
        : !isPrimaryKeyRace(translated)) {
        throw translated;
      }
      const winner = await this.backend.transaction(ctx.scope, (tx) => this.backend.repository.find(tx, ctx.scope, id)).catch(() => null);
      if (!winner) throw translated;
      return this.replayOf(winner, requestHash);
    }
  }

  async update(ctx: InventoryActorContext, id: string, patch: InventoryLocationPatch): Promise<InventoryLocation> {
    const changes = this.normalizePatch(patch);
    if (Object.keys(changes).length === 0) throw new InventoryLocationError('INVENTORY_LOCATION_PATCH_EMPTY');
    return this.run(ctx.scope, async (tx) => {
      const before = await this.findRow(tx, ctx.scope, id);
      const active = changes.active ?? before.active;
      const isDefault = changes.isDefaultForSales ?? before.isDefaultForSales;
      if (isDefault && !active) throw new InventoryLocationError('INVENTORY_LOCATION_DEFAULT_INACTIVE');
      if (before.active && !active && await this.backend.repository.hasStock(tx, ctx.scope, before.id)) {
        throw new InventoryLocationError('INVENTORY_LOCATION_HAS_STOCK');
      }
      const after = await this.backend.repository.update(tx, ctx.scope, before.id, changes, ctx.actorId);
      await ctx.audit({
        action: 'inventory.location.update', resource: 'inventory_locations', recordId: after.id, scope: ctx.scope,
        summary: `Depósito alterado: ${after.code} — ${after.name}`, before: auditView(before), after: auditView(after),
      }, this.backend.auditTransaction(tx));
      return toInventoryLocation(after);
    });
  }

  /**
   * Depósito padrão de venda da unidade (sem unidade → o da empresa). Sem padrão → 409 INVENTORY_DEFAULT_LOCATION_MISSING,
   * sem cair no depósito da empresa (ADR-0007 §2.7).
   */
  defaultForSales(scope: InventoryScope, businessUnitId: string | null): Promise<InventoryLocation> {
    return this.run(scope, async (tx) => {
      const unit = businessUnitId === null ? null : businessUnitId.toLowerCase();
      const row = (await this.backend.repository.list(tx, scope))
        .find((candidate) => candidate.isDefaultForSales && candidate.active && candidate.businessUnitId === unit);
      if (!row) throw new InventoryLocationError('INVENTORY_DEFAULT_LOCATION_MISSING');
      return toInventoryLocation(row);
    });
  }

  /* ---------------------------------------- apoio --------------------------------------------- */

  private normalizeCreate(input: InventoryLocationInput) {
    const unit = input.businessUnitId;
    // Junção F5 onda 2 (baixo da B1): id fora do formato é erro de validação (o pedido está errado), não "unidade não
    // encontrada" (que é para id bem formado de outra empresa ou inexistente).
    if (unit !== null && (typeof unit !== 'string' || !isInventoryLocationId(unit))) {
      throw new InventoryLocationError('INVENTORY_LOCATION_INVALID', 'Unidade de negócio: use um id no formato UUID, ou deixe sem unidade para um depósito da empresa.');
    }
    return {
      businessUnitId: unit === null ? null : unit.toLowerCase(),
      name: nameOf(input.name),
      code: codeOf(input.code),
      isDefaultForSales: input.isDefaultForSales === undefined ? false : flagOf(input.isDefaultForSales, 'Padrão de venda'),
    };
  }

  /** Só os campos conhecidos do patch (um campo a mais é ignorado; a rota já recusa com 400). */
  private normalizePatch(patch: InventoryLocationPatch): Partial<InventoryLocationEditable> {
    const changes: Partial<InventoryLocationEditable> = {};
    if (patch.name !== undefined) changes.name = nameOf(patch.name);
    if (patch.active !== undefined) changes.active = flagOf(patch.active, 'Ativo');
    if (patch.isDefaultForSales !== undefined) changes.isDefaultForSales = flagOf(patch.isDefaultForSales, 'Padrão de venda');
    return changes;
  }

  private replayOf(existing: InventoryLocationRow, requestHash: string): InventoryLocationCreated {
    if (existing.createRequestSha256 !== requestHash) throw new InventoryLocationError('INVENTORY_LOCATION_IDEMPOTENCY_CONFLICT');
    return { location: toInventoryLocation(existing), replayed: true };
  }

  private async findRow(tx: Tx, scope: InventoryScope, id: string): Promise<InventoryLocationRow> {
    const row = await this.backend.repository.find(tx, scope, id);
    if (!row) throw new InventoryLocationError('INVENTORY_LOCATION_NOT_FOUND');
    return row;
  }

  private async run<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      throw translateInventoryLocationError(error);
    }
  }
}

/** Unicidade da chave primária do depósito (duas criações simultâneas com a mesma chave de idempotência). */
function isPrimaryKeyRace(error: unknown): boolean {
  let current = error as { code?: string; constraint?: string; cause?: unknown } | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (current.code === '23505' && current.constraint === 'inventory_locations_pkey') return true;
    current = current.cause as typeof current;
  }
  return false;
}

function auditView(row: InventoryLocationRow): Record<string, unknown> {
  return { businessUnitId: row.businessUnitId, code: row.code, name: row.name, isDefaultForSales: row.isDefaultForSales, active: row.active };
}
