import { describe, expect, it } from 'vitest';

import {
  EvolutionTenantInstanceService,
  opaqueInstanceName,
} from '../api/src/whatsapp/evolution-tenant-instance.service.js';

import type {
  EvolutionInstanceGateway,
  EvolutionTenantInstance,
  EvolutionTenantInstanceRepository,
  EvolutionTenantScope,
} from '../api/src/whatsapp/evolution-tenant-instance.types.js';
import type { EvolutionConnectionState } from '../api/src/whatsapp/evolution-instance.client.js';

describe('EvolutionTenantInstanceService', () => {
  const namespaceSecret = 'test-instance-namespace-secret';

  it('isolates deterministic opaque instances by tenant and company', async () => {
    const repository = new FakeRepository();
    const gateway = new FakeGateway();
    const service = createService(repository, gateway);
    const a = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');
    const b = scope('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000022');

    const connectedA = await service.connect(a);
    const connectedB = await service.connect(b);

    expect(connectedA.instance.instanceName).toBe(opaqueInstanceName(a, namespaceSecret));
    expect(connectedB.instance.instanceName).toBe(opaqueInstanceName(b, namespaceSecret));
    expect(connectedA.instance.instanceName).not.toBe(connectedB.instance.instanceName);
    expect(repository.instances).toHaveLength(2);
    expect(repository.instances.find((item) => item.tenantId === a.tenantId)?.companyId).toBe(a.companyId);
  });

  it('is idempotent on reconnect, disconnect, and delete', async () => {
    const repository = new FakeRepository();
    const gateway = new FakeGateway();
    const service = createService(repository, gateway);
    const target = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');

    const first = await service.connect(target);
    const second = await service.connect(target);
    await service.disconnect(target);
    await service.disconnect(target);
    await service.delete(target);
    await service.delete(target);

    expect(first.instance.id).toBe(second.instance.id);
    expect(repository.instances).toHaveLength(0);
    expect(gateway.deleted).toEqual([first.instance.instanceName]);
    expect(gateway.loggedOut).toEqual([first.instance.instanceName, first.instance.instanceName]);
  });

  it('creates a company-scoped inactive route and only activates it after state=open', async () => {
    const repository = new FakeRepository();
    const gateway = new FakeGateway();
    const service = createService(repository, gateway);
    const target = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');

    gateway.state = 'connecting';
    await service.connect(target);
    expect(repository.routes.at(-1)).toMatchObject({ active: false, tenantId: target.tenantId, companyId: target.companyId });
    expect(gateway.webhooks).toHaveLength(1);

    gateway.state = 'open';
    gateway.instances = [{ instanceName: repository.instances[0]!.instanceName, state: 'open', ownerPhoneNumber: '+5511987654321' }];
    const state = await service.state(target);
    expect(state.connected).toBe(true);
    expect(repository.routes.at(-1)).toMatchObject({ active: false, tenantId: target.tenantId, companyId: target.companyId });
    await service.activate(target);
    expect(repository.routes.at(-1)).toMatchObject({ active: true, tenantId: target.tenantId, companyId: target.companyId });
  });

  it('observes provider state without persisting or changing the Sofia route', async () => {
    const repository = new FakeRepository();
    const gateway = new FakeGateway();
    const service = createService(repository, gateway);
    const target = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');

    await service.connect(target);
    const savedBefore = structuredClone(repository.instances[0]);
    const routeCountBefore = repository.routes.length;
    gateway.state = 'close';
    gateway.instances = [{
      instanceName: savedBefore.instanceName,
      state: 'close',
      ownerPhoneNumber: '+595975805599',
    }];

    const observed = await service.observeState(target);

    expect(observed).toMatchObject({
      exists: true,
      connected: false,
      state: 'close',
    });
    expect(gateway.listInstancesCalls).toBe(0);
    expect(repository.instances[0]).toEqual(savedBefore);
    expect(repository.routes).toHaveLength(routeCountBefore);
  });

  it('builds a read-only cross-tenant inventory and identifies unclaimed provider instances', async () => {
    const repository = new FakeRepository();
    const gateway = new FakeGateway();
    const service = createService(repository, gateway);
    const companyA = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');
    const claimed = await service.connect(companyA);
    gateway.instances = [
      { instanceName: claimed.instance.instanceName, state: 'open' },
      { instanceName: 'legacy-unclaimed-instance', state: 'connecting' },
    ];
    const before = structuredClone(repository.instances);

    const inventory = await service.adminInventory('platform-owner-1');
    expect(repository.platformActors).toEqual(['platform-owner-1']);

    expect(inventory).toEqual(expect.arrayContaining([
      expect.objectContaining({ instanceName: claimed.instance.instanceName, providerState: 'open', ownership: 'claimed', tenantId: companyA.tenantId, companyId: companyA.companyId }),
      expect.objectContaining({ instanceName: 'legacy-unclaimed-instance', providerState: 'connecting', ownership: 'unclaimed', tenantId: null, companyId: null }),
    ]));
    expect(repository.instances).toEqual(before);
  });

  it('serializes concurrent provisioning for the same company scope', async () => {
    const repository = new FakeRepository();
    const gateway = new FakeGateway();
    gateway.delayMs = 10;
    const service = createService(repository, gateway);
    const target = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');

    const results = await Promise.allSettled([service.connect(target), service.connect(target)]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'EVOLUTION_INSTANCE_OPERATION_IN_PROGRESS', statusCode: 409 },
    });
    expect(gateway.maxConcurrentCreates).toBe(1);
    expect(repository.instances).toHaveLength(1);
  });

  it('refuses to claim a conflicting remote instance without a local ownership record', async () => {
    const repository = new FakeRepository();
    const gateway = new FakeGateway();
    gateway.conflict = true;
    const service = createService(repository, gateway);
    const target = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');

    await expect(service.connect(target)).rejects.toMatchObject({
      code: 'EVOLUTION_INSTANCE_OWNERSHIP_CONFLICT',
      statusCode: 409,
    });
    await expect(service.connect(target)).rejects.toMatchObject({
      code: 'EVOLUTION_INSTANCE_OWNERSHIP_CONFLICT',
      statusCode: 409,
    });
    expect(gateway.webhooks).toHaveLength(0);
    expect(repository.instances[0]?.ownershipConfirmedAt).toBeUndefined();
  });

  it('recovers a database name collision without claiming another tenant instance', async () => {
    const repository = new NameCollisionRepository();
    const gateway = new FakeGateway();
    const service = createService(repository, gateway);
    const target = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');

    const connected = await service.connect(target);

    expect(repository.saveAttempts).toBeGreaterThanOrEqual(2);
    expect(repository.attemptedNames.slice(0, 2)).toEqual([
      opaqueInstanceName(target, namespaceSecret),
      connected.instance.instanceName,
    ]);
    expect(connected.instance.instanceName).not.toBe(opaqueInstanceName(target, namespaceSecret));
    expect(connected.instance.instanceName).toMatch(/^dz23-[a-f0-9]{32}$/u);
    expect(gateway.createdNames).toEqual([connected.instance.instanceName]);
    expect(repository.instances).toHaveLength(1);
    expect(repository.instances[0]?.tenantId).toBe(target.tenantId);
    expect(repository.instances[0]?.companyId).toBe(target.companyId);
  });

  it('never keeps the repository transaction lock open during provider HTTP calls', async () => {
    const repository = new LockAwareRepository();
    const gateway = new FakeGateway();
    gateway.assertOutsideLock = () => expect(repository.insideLock).toBe(false);
    const service = createService(repository, gateway);
    const target = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');

    await service.connect(target);
    gateway.state = 'open';
    gateway.instances = [{ instanceName: repository.instances[0]!.instanceName, state: 'open', ownerPhoneNumber: '+5511987654321' }];
    await service.activate(target);
    await service.disconnect(target);
  });

  it('persists an error lifecycle and disables the route after a partial provider failure', async () => {
    const repository = new FakeRepository();
    const gateway = new FakeGateway();
    gateway.failWebhook = true;
    const service = createService(repository, gateway);
    const target = scope('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000011');

    await expect(service.connect(target)).rejects.toThrow('WEBHOOK_FAILED');
    expect(repository.instances[0]).toMatchObject({ lifecycleStatus: 'error', connectionState: 'close' });
    expect(repository.instances[0]?.ownershipConfirmedAt).toBeTruthy();
    expect(repository.routes.at(-1)).toMatchObject({ active: false });
  });
});

function createService(repository: FakeRepository, gateway: FakeGateway) {
  return new EvolutionTenantInstanceService(repository, gateway, {
    webhookUrl: 'https://api.example.com/api/webhooks/evolution/whatsapp',
    webhookSecret: 'test-secret',
    instanceNamespaceSecret: 'test-instance-namespace-secret',
  });
}

function scope(tenantId: string, companyId: string): EvolutionTenantScope {
  return { tenantId, companyId };
}

class FakeRepository implements EvolutionTenantInstanceRepository {
  readonly instances: EvolutionTenantInstance[] = [];
  readonly routes: Array<EvolutionTenantScope & { active: boolean; channelKey: string }> = [];

  async find(target: EvolutionTenantScope) {
    return this.instances.find((item) => item.tenantId === target.tenantId && item.companyId === target.companyId);
  }

  readonly platformActors: string[] = [];

  async listActive(platformActorId: string) {
    this.platformActors.push(platformActorId);
    return this.instances.filter((item) => !item.deletedAt).map((item) => ({ ...item }));
  }

  async save(instance: EvolutionTenantInstance) {
    const index = this.instances.findIndex((item) => item.tenantId === instance.tenantId && item.companyId === instance.companyId);
    if (index >= 0) this.instances[index] = instance;
    else this.instances.push(instance);
    return instance;
  }

  async softDelete(target: EvolutionTenantScope) {
    const index = this.instances.findIndex((item) => item.tenantId === target.tenantId && item.companyId === target.companyId);
    if (index >= 0) this.instances.splice(index, 1);
  }

  async ensureRoute(instance: EvolutionTenantInstance, active: boolean) {
    this.routes.push({
      tenantId: instance.tenantId,
      companyId: instance.companyId,
      active,
      channelKey: instance.instanceName,
    });
    if (!active) this.numbers.delete(instance.companyId);
  }

  readonly numbers = new Map<string, string>();
  async claimNumber(target: EvolutionTenantScope, phone: string) { const before = this.numbers.get(target.companyId); this.numbers.set(target.companyId, phone); return before !== undefined && before !== phone; }
  async hasNumber(target: EvolutionTenantScope) { return this.numbers.has(target.companyId); }
  async findScope(instanceName: string) { return this.instances.find((item) => item.instanceName === instanceName); }
}

class NameCollisionRepository extends FakeRepository {
  saveAttempts = 0;
  readonly attemptedNames: string[] = [];

  override async save(instance: EvolutionTenantInstance) {
    this.saveAttempts += 1;
    this.attemptedNames.push(instance.instanceName);
    if (this.saveAttempts === 1) {
      const error = Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'uq_evolution_tenant_instances_name_active',
      });
      throw { cause: error };
    }
    return super.save(instance);
  }
}

class LockAwareRepository extends FakeRepository {
  insideLock = false;

  async withScopeLock<T>(
    _target: EvolutionTenantScope,
    handler: (repository: EvolutionTenantInstanceRepository) => Promise<T>,
  ): Promise<T> {
    this.insideLock = true;
    try {
      return await handler(this);
    } finally {
      this.insideLock = false;
    }
  }
}

class FakeGateway implements EvolutionInstanceGateway {
  state: EvolutionConnectionState = 'connecting';
  instances: Array<{ instanceName: string; state: EvolutionConnectionState; ownerPhoneNumber?: string }> = [];
  delayMs = 0;
  maxConcurrentCreates = 0;
  conflict = false;
  failWebhook = false;
  assertOutsideLock?: () => void;
  private concurrentCreates = 0;
  readonly deleted: string[] = [];
  readonly loggedOut: string[] = [];
  readonly webhooks: string[] = [];
  readonly createdNames: string[] = [];
  listInstancesCalls = 0;

  async createOrGet(instanceName: string) {
    this.assertOutsideLock?.();
    this.createdNames.push(instanceName);
    this.concurrentCreates += 1;
    this.maxConcurrentCreates = Math.max(this.maxConcurrentCreates, this.concurrentCreates);
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    this.concurrentCreates -= 1;
    return { state: this.state, conflict: this.conflict, created: !this.conflict };
  }

  async getConnectionState() {
    this.assertOutsideLock?.();
    return this.state;
  }

  async listInstances() {
    this.assertOutsideLock?.();
    this.listInstancesCalls += 1;
    return this.instances.map((item) => ({ ...item }));
  }

  async logout(instanceName: string) {
    this.assertOutsideLock?.();
    this.loggedOut.push(instanceName);
  }

  async deleteInstance(instanceName: string) {
    this.assertOutsideLock?.();
    this.deleted.push(instanceName);
  }

  async setWebhook(instanceName: string) {
    this.assertOutsideLock?.();
    if (this.failWebhook) throw new Error('WEBHOOK_FAILED');
    this.webhooks.push(instanceName);
  }
}
