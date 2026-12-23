import type { EvolutionConnectionState, EvolutionCreateResult } from './evolution-instance.client.js';

export type EvolutionTenantScope = {
  tenantId: string;
  companyId: string;
  actorId?: string;
};

export type EvolutionTenantInstance = EvolutionTenantScope & {
  id: string;
  instanceName: string;
  lifecycleStatus: 'creating' | 'ready' | 'disconnecting' | 'disconnected' | 'deleting' | 'deleted' | 'error';
  connectionState: EvolutionConnectionState;
  createdBy?: string;
  webhookConfiguredAt?: string;
  ownershipConfirmedAt?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type EvolutionTenantInstanceRepository = {
  withScopeLock?<T>(
    scope: EvolutionTenantScope,
    handler: (repository: EvolutionTenantInstanceRepository) => Promise<T>,
  ): Promise<T>;
  find(scope: EvolutionTenantScope): Promise<EvolutionTenantInstance | undefined>;
  /** Inventário do Admin Master: exige o ator de plataforma (F0-C4b item 11). */
  listActive(platformActorId: string): Promise<EvolutionTenantInstance[]>;
  save(instance: EvolutionTenantInstance): Promise<EvolutionTenantInstance>;
  softDelete(scope: EvolutionTenantScope): Promise<void>;
  /** Desativar a rota também libera o número (PONTOS-W2). */
  ensureRoute(instance: EvolutionTenantInstance, active: boolean): Promise<void>;
  /** `true` = trocou a reserva de outro número. Já ligado em outro caminho ou empresa → WHATSAPP_NUMBER_IN_USE. */
  claimNumber(scope: EvolutionTenantScope, phone: string): Promise<boolean>;
  hasNumber(scope: EvolutionTenantScope): Promise<boolean>;
  /** De qual empresa é a instância, com a resposta automática ligada ou não. */
  findScope(instanceName: string): Promise<EvolutionTenantScope | undefined>;
};

export type EvolutionInstanceGateway = {
  createOrGet(instanceName: string): Promise<EvolutionCreateResult>;
  getConnectionState(instanceName: string): Promise<EvolutionConnectionState>;
  listInstances(): Promise<Array<{ instanceName: string; state: EvolutionConnectionState; ownerPhoneNumber?: string }>>;
  logout(instanceName: string): Promise<void>;
  deleteInstance(instanceName: string): Promise<void>;
  setWebhook(instanceName: string, config: {
    url: string;
    secret?: string;
    events?: string[];
  }): Promise<void>;
};

export type EvolutionTenantInstanceServiceOptions = {
  webhookUrl: string;
  webhookSecret?: string;
  instanceNamespaceSecret?: string;
  project?: string;
};
