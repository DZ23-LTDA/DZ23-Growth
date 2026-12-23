import { and, eq, isNull, sql } from 'drizzle-orm';

import { channelRouting } from '../ai/sofia/orchestrator/sofia-orchestrator.schema.js';
import { evolutionTenantInstances } from './evolution-tenant-instance.schema.js';
import { claimWhatsAppNumber, hasWhatsAppNumber, releaseWhatsAppNumber } from './whatsapp-number-claims.js';

import type { DatabaseService } from '../database/index.js';
import type { DatabaseClient } from '../database/connection/client.js';
import type { EvolutionConnectionState } from './evolution-instance.client.js';
import type {
  EvolutionTenantInstance,
  EvolutionTenantInstanceRepository,
  EvolutionTenantScope,
} from './evolution-tenant-instance.types.js';
import type { EvolutionTenantInstanceRow } from './evolution-tenant-instance.schema.js';

export class DrizzleEvolutionTenantInstanceRepository implements EvolutionTenantInstanceRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly transactionClient?: DatabaseClient,
  ) {}

  async withScopeLock<T>(
    scope: EvolutionTenantScope,
    handler: (repository: EvolutionTenantInstanceRepository) => Promise<T>,
  ): Promise<T> {
    if (this.transactionClient) return handler(this);

    return this.database.withTenantScope({
      tenantId: scope.tenantId,
      companyId: scope.companyId,
    }, async (transaction) => {
      const db = transaction as unknown as DatabaseClient;
      await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scopeLockKey(scope)}, 0))`);
      return handler(new DrizzleEvolutionTenantInstanceRepository(this.database, db));
    });
  }

  async find(scope: EvolutionTenantScope): Promise<EvolutionTenantInstance | undefined> {
    const rows = await this.scoped(scope, (client) => client.select().from(evolutionTenantInstances).where(and(
      eq(evolutionTenantInstances.tenantId, scope.tenantId),
      eq(evolutionTenantInstances.companyId, scope.companyId),
      isNull(evolutionTenantInstances.deletedAt),
    )));
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async listActive(platformActorId: string): Promise<EvolutionTenantInstance[]> {
    // Inventário do Admin Master (todas as empresas): só pela função SECURITY DEFINER estreita,
    // nunca por SELECT amplo do papel da aplicação (F0-C4), e só no escopo de plataforma: a função
    // recusa transação sem dz23.platform_actor_id (F0-C4b item 11).
    const result = await this.database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
      SELECT id, tenant_id, company_id, instance_name, lifecycle_status, connection_state, created_by,
             webhook_configured_at, ownership_confirmed_at, created_at, updated_at, deleted_at
      FROM dz23_api.list_platform_evolution_instances()
    `));
    return (result.rows as Array<Record<string, unknown>>).map((row) => fromRow({
      id: String(row.id),
      tenantId: String(row.tenant_id),
      companyId: String(row.company_id),
      instanceName: String(row.instance_name),
      lifecycleStatus: String(row.lifecycle_status),
      connectionState: String(row.connection_state),
      createdBy: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
      webhookConfiguredAt: toDate(row.webhook_configured_at),
      ownershipConfirmedAt: toDate(row.ownership_confirmed_at),
      createdAt: toDate(row.created_at) ?? new Date(0),
      updatedAt: toDate(row.updated_at) ?? new Date(0),
      deletedAt: toDate(row.deleted_at),
    } as EvolutionTenantInstanceRow));
  }

  async save(instance: EvolutionTenantInstance): Promise<EvolutionTenantInstance> {
    const rows = await this.scoped(instance, (client) => client.insert(evolutionTenantInstances).values({
      id: instance.id,
      tenantId: instance.tenantId,
      companyId: instance.companyId,
      instanceName: instance.instanceName,
      lifecycleStatus: instance.lifecycleStatus,
      connectionState: instance.connectionState,
      createdBy: instance.createdBy ?? null,
      webhookConfiguredAt: instance.webhookConfiguredAt ? new Date(instance.webhookConfiguredAt) : null,
      ownershipConfirmedAt: instance.ownershipConfirmedAt ? new Date(instance.ownershipConfirmedAt) : null,
      createdAt: new Date(instance.createdAt),
      updatedAt: new Date(instance.updatedAt),
      deletedAt: null,
    }).onConflictDoUpdate({
      target: [evolutionTenantInstances.tenantId, evolutionTenantInstances.companyId],
      set: {
        instanceName: instance.instanceName,
        lifecycleStatus: instance.lifecycleStatus,
        connectionState: instance.connectionState,
        webhookConfiguredAt: instance.webhookConfiguredAt ? new Date(instance.webhookConfiguredAt) : null,
        ownershipConfirmedAt: instance.ownershipConfirmedAt ? new Date(instance.ownershipConfirmedAt) : null,
        updatedAt: new Date(instance.updatedAt),
        deletedAt: null,
      },
    }).returning());
    if (!rows[0]) throw new Error('EVOLUTION_INSTANCE_WRITE_FAILED');
    return fromRow(rows[0]);
  }

  async softDelete(scope: EvolutionTenantScope): Promise<void> {
    await this.scoped(scope, (client) => client.update(evolutionTenantInstances).set({
      deletedAt: new Date(),
      updatedAt: new Date(),
    }).where(and(
      eq(evolutionTenantInstances.tenantId, scope.tenantId),
      eq(evolutionTenantInstances.companyId, scope.companyId),
      isNull(evolutionTenantInstances.deletedAt),
    )));
  }

  async ensureRoute(instance: EvolutionTenantInstance, active: boolean): Promise<void> {
    const now = new Date();
    await this.scoped(instance, async (client) => {
      if (!active) await releaseWhatsAppNumber(client, instance, 'evolution');
      await client.insert(channelRouting).values({
        provider: 'evolution',
        channelKey: instance.instanceName,
        displayName: 'WhatsApp Evolution',
        tenantId: instance.tenantId,
        companyId: instance.companyId,
        project: 'dz23',
        qdrantCollection: collectionName(instance),
        autoReplyEnabled: active,
        status: active ? 'active' : 'inactive',
        updatedAt: now,
      }).onConflictDoUpdate({
        target: [channelRouting.provider, channelRouting.channelKey],
        targetWhere: isNull(channelRouting.deletedAt),
        set: {
          tenantId: instance.tenantId,
          companyId: instance.companyId,
          autoReplyEnabled: active,
          status: active ? 'active' : 'inactive',
          updatedAt: now,
          deletedAt: null,
        },
      });
    });
  }

  async claimNumber(scope: EvolutionTenantScope, phone: string): Promise<boolean> {
    return this.scoped(scope, (client) => claimWhatsAppNumber(client, scope, 'evolution', phone));
  }

  async hasNumber(scope: EvolutionTenantScope): Promise<boolean> {
    return this.scoped(scope, (client) => hasWhatsAppNumber(client, scope, 'evolution'));
  }

  async findScope(instanceName: string): Promise<EvolutionTenantScope | undefined> {
    // Ainda não se sabe a empresa: a política mostra só a linha desta chave (a mesma busca que acha a rota de uma mensagem).
    const context: { keys: Record<string, string> } = { keys: { 'dz23.channel_route_provider': 'evolution', 'dz23.channel_route_key': instanceName } };
    const [row] = await this.database.withRlsContext(context, async (tx) => (await tx.execute(sql`
      SELECT tenant_id, company_id FROM public.channel_routing WHERE provider = 'evolution' AND channel_key = ${instanceName} AND deleted_at IS NULL`)).rows);
    return row && { tenantId: String(row.tenant_id), companyId: String(row.company_id) };
  }

  // Dentro de withScopeLock a transação já tem o escopo; fora dela, abre uma com o escopo.
  private async scoped<T>(scope: EvolutionTenantScope, handler: (client: DatabaseClient) => Promise<T>): Promise<T> {
    if (this.transactionClient) return handler(this.transactionClient);
    return this.database.withTenantScope(
      { tenantId: scope.tenantId, companyId: scope.companyId },
      (transaction) => handler(transaction as unknown as DatabaseClient),
    );
  }
}

function scopeLockKey(scope: EvolutionTenantScope): string {
  return `evolution:${scope.tenantId}:${scope.companyId}`;
}

function fromRow(row: EvolutionTenantInstanceRow): EvolutionTenantInstance {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    instanceName: row.instanceName,
    lifecycleStatus: row.lifecycleStatus as EvolutionTenantInstance['lifecycleStatus'],
    connectionState: row.connectionState as EvolutionConnectionState,
    ...(row.createdBy ? { createdBy: row.createdBy } : {}),
    ...(row.webhookConfiguredAt ? { webhookConfiguredAt: row.webhookConfiguredAt.toISOString() } : {}),
    ...(row.ownershipConfirmedAt ? { ownershipConfirmedAt: row.ownershipConfirmedAt.toISOString() } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
  };
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(String(value));
}

function collectionName(instance: EvolutionTenantInstance): string {
  return `dz23_${instance.tenantId}_${instance.companyId}`.replace(/[^a-zA-Z0-9_-]/gu, '_');
}
