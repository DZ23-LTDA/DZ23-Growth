import { createHash, createHmac, randomUUID } from 'node:crypto';

import { EvolutionClientConfigurationError } from './evolution-instance.client.js';
import { whatsAppNumberKey } from './whatsapp-number-claims.js';

import type {
  EvolutionInstanceGateway,
  EvolutionTenantInstance,
  EvolutionTenantInstanceRepository,
  EvolutionTenantInstanceServiceOptions,
  EvolutionTenantScope,
} from './evolution-tenant-instance.types.js';

export class EvolutionTenantInstanceService {
  constructor(
    private readonly repository: EvolutionTenantInstanceRepository,
    private readonly gateway: EvolutionInstanceGateway,
    private readonly options: EvolutionTenantInstanceServiceOptions,
  ) {}

  async connect(scope: EvolutionTenantScope) {
    const namespaceSecret = this.options.instanceNamespaceSecret;
    if (!namespaceSecret) {
      throw new EvolutionTenantInstanceError('EVOLUTION_INSTANCE_NAMESPACE_SECRET_REQUIRED', 503);
    }
    let collisionNonce: string | undefined;
    let claim: { instance: EvolutionTenantInstance; ownershipConfirmed: boolean } | undefined;
    for (let attempt = 0; attempt < 2 && !claim; attempt += 1) {
      try {
        claim = await this.withScopeLock(scope, async (repository) => {
          const existing = await repository.find(scope);
          assertOperationAvailable(existing);
          const instance = existing
            ? await repository.save({ ...existing, lifecycleStatus: 'creating', updatedAt: new Date().toISOString() })
            : await saveNewInstance(repository, scope, namespaceSecret, collisionNonce);
          return { instance, ownershipConfirmed: Boolean(existing?.ownershipConfirmedAt) };
        });
      } catch (error) {
        if (attempt !== 0 || !isInstanceNameUniqueViolation(error)) throw error;
        // The failed insert aborts the current transaction. Retry the whole
        // scope-locked operation so the next save runs in a fresh transaction.
        collisionNonce = randomUUID();
      }
    }
    if (!claim) throw new EvolutionTenantInstanceError('EVOLUTION_INSTANCE_CLAIM_FAILED', 500);

    try {
      const { instance } = claim;
      const result = await this.gateway.createOrGet(instance.instanceName);
      if (!claim.ownershipConfirmed && result.conflict) {
        throw new EvolutionTenantInstanceError('EVOLUTION_INSTANCE_OWNERSHIP_CONFLICT', 409);
      }
      const ownedInstance = result.created
        ? await this.withScopeLock(scope, async (repository) => {
          const current = await requireClaim(repository, scope, instance.id);
          return repository.save({
            ...current,
            ownershipConfirmedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        })
        : instance;
      await this.gateway.setWebhook(ownedInstance.instanceName, {
        url: this.options.webhookUrl,
        ...(this.options.webhookSecret ? { secret: this.options.webhookSecret } : {}),
      });
      const now = new Date().toISOString();
      const saved = await this.withScopeLock(scope, async (repository) => {
        const current = await requireClaim(repository, scope, ownedInstance.id);
        const next = await repository.save({
          ...current,
          lifecycleStatus: 'ready',
          connectionState: result.state,
          webhookConfiguredAt: now,
          updatedAt: now,
        });
        await repository.ensureRoute(next, false);
        return next;
      });
      return { instance: saved, ...result };
    } catch (error) {
      await this.markError(scope, claim.instance.id);
      throw error;
    }
  }

  async state(scope: EvolutionTenantScope) {
    const observed = await this.observeState(scope);
    if (observed.connected && observed.exists) await this.confirmPhone(scope, observed.instance);
    return observed;
  }

  /**
   * PONTOS-W2: reserva o telefone da instância aberta para esta empresa e este caminho. Reservado, é só uma leitura no banco. Já ligado
   * em outro caminho ou empresa: erro, e a resposta automática desta instância fica desligada. Se a Evolution não disser o telefone
   * agora, a instância segue como estava e a próxima chamada tenta de novo.
   *
   * É o caminho do envio, por isso não pergunta à Evolution de novo. Quem percebe a troca de telefone é `state` e `confirmOpened`.
   */
  async confirmNumber(scope: EvolutionTenantScope): Promise<void> {
    const instance = await this.repository.find(scope);
    if (!instance || await this.repository.hasNumber(scope)) return;
    await this.confirmPhone(scope, instance);
  }

  /** A Evolution avisou que a conexão desta instância abriu: a pessoa pode ter lido o QR Code com outro telefone. */
  async confirmOpened(instanceName: string): Promise<void> {
    const scope = await this.repository.findScope(instanceName);
    const instance = scope && await this.repository.find(scope);
    if (scope && instance?.instanceName === instanceName) await this.confirmPhone(scope, instance);
  }

  /**
   * FIX-F7-W2D: reserva o telefone que a instância tem AGORA; se era outro, a reserva troca na mesma transação. O telefone é lido fora da
   * transação, então duas conferências podem chegar com leituras de momentos diferentes: quem trocou lê de novo, até a leitura bater.
   */
  private async confirmPhone(scope: EvolutionTenantScope, instance: EvolutionTenantInstance): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const phone = await this.instancePhone(instance.instanceName).catch(() => undefined);
      if (!phone || !await this.claimOrDisable(scope, instance.id, async (repository) => repository.claimNumber(scope, phone))) return;
    }
  }

  /** Quem está com este telefone aberto na Evolution agora, tenha reservado ou não. Evolution não configurada: ninguém. */
  async openInstanceWith(scope: EvolutionTenantScope, phone: string): Promise<'propria' | 'outra' | undefined> {
    const wanted = whatsAppNumberKey(phone);
    const open = await this.gateway.listInstances().catch((error: unknown) => {
      if (error instanceof EvolutionClientConfigurationError) return [];
      throw error;
    });
    const found = open.filter((item) => item.state === 'open' && wanted !== null && whatsAppNumberKey(item.ownerPhoneNumber) === wanted);
    if (found.length === 0) return undefined;
    const own = await this.resolveOwnedInstanceName(scope);
    return found.some((item) => item.instanceName === own) ? 'propria' : 'outra';
  }

  private async instancePhone(instanceName: string): Promise<string | undefined> {
    const phone = (await this.gateway.listInstances()).find((item) => item.instanceName === instanceName)?.ownerPhoneNumber;
    return whatsAppNumberKey(phone) ? phone : undefined;
  }

  private async claimOrDisable<T>(scope: EvolutionTenantScope, instanceId: string, claim: (repository: EvolutionTenantInstanceRepository, current: EvolutionTenantInstance) => Promise<T>): Promise<T> {
    try {
      return await this.withScopeLock(scope, async (repository) => claim(repository, await requireClaim(repository, scope, instanceId)));
    } catch (error) {
      if ((error as { code?: unknown }).code === 'WHATSAPP_NUMBER_IN_USE') {
        // A transação da reserva se desfez; esta outra desliga a rota que já existia.
        await this.withScopeLock(scope, async (repository) => repository.ensureRoute(await requireClaim(repository, scope, instanceId), false));
      }
      throw error;
    }
  }

  async resolveOwnedInstanceName(scope: EvolutionTenantScope): Promise<string | undefined> {
    const instance = await this.repository.find(scope);
    return instance?.instanceName;
  }

  async adminInventory(platformActorId: string) {
    const [claims, providerInstances] = await Promise.all([
      this.repository.listActive(platformActorId),
      this.gateway.listInstances(),
    ]);
    const claimsByName = new Map(claims.map((claim) => [claim.instanceName, claim]));
    const providerNames = new Set(providerInstances.map((instance) => instance.instanceName));
    const observedAt = new Date().toISOString();

    return [
      ...providerInstances.map((providerInstance) => {
        const claim = claimsByName.get(providerInstance.instanceName);
        return {
          instanceName: providerInstance.instanceName,
          providerState: providerInstance.state,
          ownership: claim ? 'claimed' as const : 'unclaimed' as const,
          tenantId: claim?.tenantId ?? null,
          companyId: claim?.companyId ?? null,
          lifecycleStatus: claim?.lifecycleStatus ?? null,
          updatedAt: claim?.updatedAt ?? null,
          observedAt,
        };
      }),
      ...claims.filter((claim) => !providerNames.has(claim.instanceName)).map((claim) => ({
        instanceName: claim.instanceName,
        providerState: 'missing' as const,
        ownership: 'claimed' as const,
        tenantId: claim.tenantId,
        companyId: claim.companyId,
        lifecycleStatus: claim.lifecycleStatus,
        updatedAt: claim.updatedAt,
        observedAt,
      })),
    ];
  }

  async observeState(scope: EvolutionTenantScope) {
    const instance = await this.repository.find(scope);
    if (!instance) {
      return {
        instance: newInstance(scope, this.options.instanceNamespaceSecret),
        state: 'close' as const,
        connected: false,
        exists: false,
      };
    }
    // The connection-state endpoint is scoped to the claimed instance and is
    // the source of truth for this status request. Do not call
    // /instance/fetchInstances here: that provider-wide inventory is slower,
    // contains other tenants' instances, and is only needed by adminInventory.
    const state = await this.gateway.getConnectionState(instance.instanceName);
    return {
      instance,
      state,
      connected: state === 'open',
      exists: true,
      // Phone discovery is intentionally not part of the hot status path.
      // Keep the response contract stable; undefined is omitted by JSON.
      connectedPhoneNumber: undefined as string | undefined,
    };
  }

  async activate(scope: EvolutionTenantScope) {
    const instance = await this.repository.find(scope);
    if (!instance) throw new EvolutionTenantInstanceError('EVOLUTION_INSTANCE_NOT_FOUND', 404);
    const state = await this.gateway.getConnectionState(instance.instanceName);
    const phone = state === 'open' ? await this.instancePhone(instance.instanceName) : undefined;
    return this.claimOrDisable(scope, instance.id, async (repository, current) => {
      if (state !== 'open') {
        await repository.ensureRoute(current, false);
        throw new EvolutionTenantInstanceError('EVOLUTION_INSTANCE_NOT_CONNECTED', 409);
      }
      if (!phone) {
        throw new EvolutionTenantInstanceError('EVOLUTION_NUMBER_UNKNOWN', 409, 'Não deu para confirmar qual número está ligado. Espere um instante e tente de novo.');
      }
      await repository.claimNumber(scope, phone);
      const saved = await repository.save({ ...current, connectionState: state, updatedAt: new Date().toISOString() });
      await repository.ensureRoute(saved, true);
      return { instanceName: saved.instanceName, active: true as const };
    });
  }

  async disconnect(scope: EvolutionTenantScope) {
    const claim = await this.withScopeLock(scope, async (repository) => {
      const instance = await repository.find(scope);
      if (!instance) return { instanceName: opaqueInstanceName(scope, this.options.instanceNamespaceSecret), disconnected: true as const };
      assertOperationAvailable(instance);
      const saved = await repository.save({ ...instance, lifecycleStatus: 'disconnecting', updatedAt: new Date().toISOString() });
      await repository.ensureRoute(saved, false);
      return { instance: saved };
    });
    const claimedInstance = claim.instance;
    if (!claimedInstance) {
      return { instanceName: claim.instanceName, disconnected: true as const };
    }
    try {
      await this.gateway.logout(claimedInstance.instanceName);
      return this.withScopeLock(scope, async (repository) => {
        const current = await requireClaim(repository, scope, claimedInstance.id);
        const saved = await repository.save({
          ...current,
          lifecycleStatus: 'disconnected',
          connectionState: 'close',
          updatedAt: new Date().toISOString(),
        });
        return { instanceName: saved.instanceName, disconnected: true as const };
      });
    } catch (error) {
      await this.markError(scope, claimedInstance.id);
      throw error;
    }
  }

  async delete(scope: EvolutionTenantScope) {
    const claim = await this.withScopeLock(scope, async (repository) => {
      const instance = await repository.find(scope);
      if (!instance) return { instanceName: opaqueInstanceName(scope, this.options.instanceNamespaceSecret), deleted: true as const };
      assertOperationAvailable(instance);
      const saved = await repository.save({
        ...instance,
        lifecycleStatus: 'deleting',
        updatedAt: new Date().toISOString(),
      });
      await repository.ensureRoute({ ...saved, connectionState: 'close' }, false);
      return { instance: saved };
    });
    const claimedInstance = claim.instance;
    if (!claimedInstance) {
      return { instanceName: claim.instanceName, deleted: true as const };
    }
    try {
      await this.gateway.deleteInstance(claimedInstance.instanceName);
      return this.withScopeLock(scope, async (repository) => {
        const current = await requireClaim(repository, scope, claimedInstance.id);
        await repository.save({
          ...current,
          lifecycleStatus: 'deleted',
          connectionState: 'close',
          updatedAt: new Date().toISOString(),
        });
        await repository.softDelete(scope);
        return { instanceName: current.instanceName, deleted: true as const };
      });
    } catch (error) {
      await this.markError(scope, claimedInstance.id);
      throw error;
    }
  }

  private async withScopeLock<T>(
    scope: EvolutionTenantScope,
    operation: (repository: EvolutionTenantInstanceRepository) => Promise<T>,
  ): Promise<T> {
    return scopeMutex.run(scope, async () => {
      if (this.repository.withScopeLock) {
        return this.repository.withScopeLock(scope, operation);
      }
      return operation(this.repository);
    });
  }

  private async markError(scope: EvolutionTenantScope, instanceId: string): Promise<void> {
    try {
      await this.withScopeLock(scope, async (repository) => {
        const current = await repository.find(scope);
        if (!current || current.id !== instanceId) return;
        const saved = await repository.save({
          ...current,
          lifecycleStatus: 'error',
          connectionState: 'close',
          updatedAt: new Date().toISOString(),
        });
        await repository.ensureRoute(saved, false);
      });
    } catch {
      // Preserve the provider error; reconciliation can recover a stale operation.
    }
  }
}

async function saveNewInstance(
  repository: EvolutionTenantInstanceRepository,
  scope: EvolutionTenantScope,
  namespaceSecret: string,
  nonce?: string,
): Promise<EvolutionTenantInstance> {
  return repository.save(newInstance(scope, namespaceSecret, nonce));
}

function isInstanceNameUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as {
    code?: unknown;
    constraint?: unknown;
    detail?: unknown;
    cause?: unknown;
  };
  if (value.code === '23505') {
    const marker = `${String(value.constraint ?? '')} ${String(value.detail ?? '')}`.toLowerCase();
    if (marker.includes('instance_name') || marker.includes('name_active')) return true;
  }
  return value.cause !== error && isInstanceNameUniqueViolation(value.cause);
}

function newInstance(scope: EvolutionTenantScope, namespaceSecret?: string, nonce?: string): EvolutionTenantInstance {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    ...scope,
    instanceName: opaqueInstanceName(scope, namespaceSecret, nonce),
    lifecycleStatus: 'creating',
    connectionState: 'close',
    ...(scope.actorId ? { createdBy: scope.actorId } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export class EvolutionTenantInstanceError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message = code) {
    super(message);
    this.name = 'EvolutionTenantInstanceError';
  }
}

class ScopeMutex {
  private readonly pending = new Map<string, Promise<void>>();

  async run<T>(scope: EvolutionTenantScope, operation: () => Promise<T>): Promise<T> {
    const key = `${scope.tenantId}:${scope.companyId}`;
    const previous = this.pending.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    this.pending.set(key, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.pending.get(key) === queued) this.pending.delete(key);
    }
  }
}

const scopeMutex = new ScopeMutex();

const OPERATION_LEASE_MS = 60_000;

function assertOperationAvailable(instance: EvolutionTenantInstance | undefined): void {
  if (!instance) return;
  const inProgress = instance.lifecycleStatus === 'creating'
    || instance.lifecycleStatus === 'disconnecting'
    || instance.lifecycleStatus === 'deleting';
  const updatedAt = Date.parse(instance.updatedAt);
  if (inProgress && Number.isFinite(updatedAt) && Date.now() - updatedAt < OPERATION_LEASE_MS) {
    throw new EvolutionTenantInstanceError('EVOLUTION_INSTANCE_OPERATION_IN_PROGRESS', 409);
  }
}

async function requireClaim(
  repository: EvolutionTenantInstanceRepository,
  scope: EvolutionTenantScope,
  instanceId: string,
): Promise<EvolutionTenantInstance> {
  const current = await repository.find(scope);
  if (!current || current.id !== instanceId) {
    throw new EvolutionTenantInstanceError('EVOLUTION_INSTANCE_CLAIM_LOST', 409);
  }
  return current;
}

export function opaqueInstanceName(scope: EvolutionTenantScope, namespaceSecret?: string, nonce?: string): string {
  const scopedValue = `${scope.tenantId}:${scope.companyId}${nonce ? `:${nonce}` : ''}`;
  const digest = namespaceSecret
    ? createHmac('sha256', namespaceSecret).update('dz23:evolution:v2:').update(scopedValue).digest('hex').slice(0, 32)
    : createHash('sha256').update('dz23:evolution:v1:').update(scopedValue).digest('hex').slice(0, 32);
  return `dz23-${digest}`;
}
