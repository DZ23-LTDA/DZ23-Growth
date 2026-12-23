import { InMemoryWhatsAppNumbers } from './whatsapp-number-claims.js';

import type {
  EvolutionTenantInstance,
  EvolutionTenantInstanceRepository,
  EvolutionTenantScope,
} from './evolution-tenant-instance.types.js';

export class InMemoryEvolutionTenantInstanceRepository implements EvolutionTenantInstanceRepository {
  readonly instances: EvolutionTenantInstance[] = [];
  readonly routes = new Map<string, { instance: EvolutionTenantInstance; active: boolean }>();

  constructor(private readonly numbers = new InMemoryWhatsAppNumbers()) {}

  async find(scope: EvolutionTenantScope): Promise<EvolutionTenantInstance | undefined> {
    return this.instances.find((item) => (
      item.tenantId === scope.tenantId && item.companyId === scope.companyId && !item.deletedAt
    ));
  }

  async listActive(platformActorId: string): Promise<EvolutionTenantInstance[]> {
    if (!platformActorId.trim()) throw new Error('DATABASE_PLATFORM_SCOPE_REQUIRED');
    return this.instances.filter((item) => !item.deletedAt).map((item) => ({ ...item }));
  }

  async save(instance: EvolutionTenantInstance): Promise<EvolutionTenantInstance> {
    const index = this.instances.findIndex((item) => (
      item.tenantId === instance.tenantId && item.companyId === instance.companyId
    ));
    if (index >= 0) this.instances[index] = instance;
    else this.instances.push(instance);
    return instance;
  }

  async softDelete(scope: EvolutionTenantScope): Promise<void> {
    const index = this.instances.findIndex((item) => (
      item.tenantId === scope.tenantId && item.companyId === scope.companyId
    ));
    if (index >= 0) this.instances.splice(index, 1);
  }

  async ensureRoute(instance: EvolutionTenantInstance, active: boolean): Promise<void> {
    this.routes.set(instance.instanceName, { instance, active });
    if (!active) this.numbers.release(instance, 'evolution');
  }

  async claimNumber(scope: EvolutionTenantScope, phone: string): Promise<boolean> {
    return this.numbers.claim(scope, 'evolution', phone);
  }

  async hasNumber(scope: EvolutionTenantScope): Promise<boolean> {
    return this.numbers.has(scope, 'evolution');
  }

  async findScope(instanceName: string): Promise<EvolutionTenantScope | undefined> {
    const found = this.routes.get(instanceName)?.instance;
    return found && { tenantId: found.tenantId, companyId: found.companyId };
  }
}
