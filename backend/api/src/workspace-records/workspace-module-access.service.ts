import type { WorkspaceRecordsRepository } from './workspace-records.repository.js';
import type { WorkspaceRecordData } from './workspace-records.types.js';
import { listAllWorkspaceRecordItems } from './workspace-records.pagination.js';
import {
  activeWorkspaceModuleDependents,
  coreWorkspaceModuleIds,
  knownWorkspaceModuleIds,
  workspaceModuleDependencies,
  workspaceModuleExternalRequirements,
  workspaceModuleFeatureKeys,
} from './workspace-module-catalog.js';
import { capabilityStatusFromRecord, isCapabilityInstalled } from './workspace-capability-lifecycle.js';

export type WorkspaceModuleScope = {
  tenantId: string;
  companyId: string;
  actorId?: string;
  actorRole?: string;
  requestId?: string;
};
export type WorkspaceModuleAccessOptions = { requireExternalReadiness?: boolean };
export interface WorkspaceModuleAccess {
  assertEnabled(scope: WorkspaceModuleScope, moduleId: string, options?: WorkspaceModuleAccessOptions): Promise<void>;
  /** Confere vários módulos no mesmo pedido, com uma leitura só dos registros e do plano. Nunca guardar entre pedidos. */
  forRequest?(scope: WorkspaceModuleScope, options?: WorkspaceModuleAccessOptions): (moduleId: string) => Promise<void>;
}

type WorkspaceModuleFeaturePolicy = {
  requireFeature(input: WorkspaceModuleScope & { featureKey: string }): Promise<unknown>;
  /** O plano lido uma vez para vários recursos do mesmo pedido. Sem ele, cada recurso pergunta por si. */
  forRequest?(scope: WorkspaceModuleScope): (featureKey: string) => Promise<unknown>;
};

type WorkspaceModuleConnection = { providerId: string; status: string; lastTestedAt?: string | Date };
type WorkspaceModuleIntegrationPolicy = {
  list(scope: Pick<WorkspaceModuleScope, 'tenantId' | 'companyId'>): Promise<readonly WorkspaceModuleConnection[]>;
};

export type WorkspaceModuleReadiness = {
  activationStatus: 'active' | 'configuration_required';
  missingCapabilities: string[];
};

export class WorkspaceModuleAccessService implements WorkspaceModuleAccess {
  constructor(private readonly records: {
    list: WorkspaceRecordsRepository['list'];
    listAll?: WorkspaceRecordsRepository['listAll'];
  }, private readonly features?: WorkspaceModuleFeaturePolicy, private readonly integrations?: WorkspaceModuleIntegrationPolicy,
  private readonly now: () => Date = () => new Date()) {}

  async assertEnabled(scope: WorkspaceModuleScope, moduleId: string, options: WorkspaceModuleAccessOptions = {}): Promise<void> {
    await this.checker(scope, options, (featureKey) => this.features?.requireFeature({ ...scope, featureKey }))(moduleId);
  }

  forRequest(scope: WorkspaceModuleScope, options: WorkspaceModuleAccessOptions = {}): (moduleId: string) => Promise<void> {
    return this.checker(scope, options, this.features?.forRequest?.(scope) ?? ((featureKey) => this.features?.requireFeature({ ...scope, featureKey })));
  }

  private checker(
    scope: WorkspaceModuleScope, options: WorkspaceModuleAccessOptions, requireFeature: (featureKey: string) => Promise<unknown> | undefined,
  ): (moduleId: string) => Promise<void> {
    let records: Promise<WorkspaceRecordData[]> | undefined;
    const active = new Set<string>();
    const requireModule = async (candidate: string, resolving: Set<string>): Promise<void> => {
      if (active.has(candidate)) return;
      if (resolving.has(candidate)) throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_DEPENDENCY_CYCLE', 'O catálogo de módulos possui uma dependência circular.', 500);
      resolving.add(candidate);
      // DEC-34: todo módulo do catálogo da v1 nasce ativo; só um estado salvo pela empresa o desliga.
      // O plano (requireFeature) e as integrações obrigatórias continuam valendo logo abaixo.
      if (!coreWorkspaceModuleIds.has(candidate)) {
        if (!knownWorkspaceModuleIds.has(candidate)) {
          // F0-B7: módulo fora do catálogo tem um só código em todo lugar (o mesmo da troca de estado).
          throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_UNKNOWN', 'Este módulo não pertence ao catálogo do DZ23.', 422);
        }
        // Só inquilino e empresa: o estado do módulo é da empresa inteira. Quem chama pode mandar um escopo maior (o dos relatórios traz
        // `businessUnitIds: 'all'`), e o repositório de registros leria esse campo como filtro de unidade (JUNCAO-W6: 500 para o dono).
        records ??= listAllWorkspaceRecordItems(this.records, { tenantId: scope.tenantId, companyId: scope.companyId, resource: 'modules' });
        const state = (await records).find((item) => isModuleState(item, candidate));
        if (state && !isCapabilityInstalled(capabilityStatusFromRecord(state))) {
          throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_NOT_INSTALLED', `O módulo ${candidate} não está instalado para esta empresa.`, 409);
        }
      }
      const featureKey = workspaceModuleFeatureKeys[candidate];
      if (featureKey) await requireFeature(featureKey);
      for (const dependency of workspaceModuleDependencies[candidate] ?? []) await requireModule(dependency, resolving);
      if (options.requireExternalReadiness !== false) {
        const readiness = await this.resolveReadiness(scope, candidate);
        if (readiness.activationStatus === 'configuration_required') {
          throw new WorkspaceModuleAccessError(
            'WORKSPACE_MODULE_CONFIGURATION_REQUIRED',
            `Configure e valide as integrações obrigatórias antes de operar o módulo ${candidate}: ${readiness.missingCapabilities.join(', ')}.`,
            409,
            readiness,
          );
        }
      }
      resolving.delete(candidate);
      active.add(candidate);
    };
    return (moduleId) => requireModule(moduleId, new Set());
  }

  async resolveReadiness(scope: WorkspaceModuleScope, moduleId: string): Promise<WorkspaceModuleReadiness> {
    const requirements = workspaceModuleExternalRequirements[moduleId] ?? [];
    if (requirements.length === 0) return { activationStatus: 'active', missingCapabilities: [] };
    if (!this.integrations) {
      return { activationStatus: 'configuration_required', missingCapabilities: requirements.map((item) => item.capability) };
    }
    const connections = await this.integrations.list(scope);
    const freshnessThreshold = this.now().getTime() - 24 * 60 * 60 * 1_000;
    const connected = new Set(connections.filter((item) => {
      if (item.status !== 'connected' || !item.lastTestedAt) return false;
      const testedAt = new Date(item.lastTestedAt).getTime();
      return Number.isFinite(testedAt) && testedAt >= freshnessThreshold;
    }).map((item) => item.providerId));
    const missingCapabilities = requirements
      .filter((requirement) => requirement.mode === 'all'
        ? requirement.providerIds.some((providerId) => !connected.has(providerId))
        : requirement.providerIds.every((providerId) => !connected.has(providerId)))
      .map((requirement) => requirement.capability);
    return {
      activationStatus: missingCapabilities.length === 0 ? 'active' : 'configuration_required',
      missingCapabilities,
    };
  }

  async assertStateTransition(
    scope: WorkspaceModuleScope,
    next: { moduleId: string; enabled: boolean },
    current?: { id?: string; moduleId: string },
  ): Promise<void> {
    if (!knownWorkspaceModuleIds.has(next.moduleId)) {
      throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_UNKNOWN', 'Este módulo não pertence ao catálogo do DZ23.', 422);
    }
    if (current && current.moduleId !== next.moduleId) {
      throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_ID_IMMUTABLE', 'O identificador de um módulo instalado não pode ser alterado.', 409);
    }
    const records = await listAllWorkspaceRecordItems(this.records, { ...scope, resource: 'modules' });
    const states = records.filter(isAnyModuleState);
    if (states.some((state) => state.moduleId === next.moduleId && state.id !== current?.id)) {
      throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_STATE_CONFLICT', 'Este módulo já possui uma configuração nesta empresa.', 409);
    }
    // DEC-34: ativos por padrão; saem só os desligados explicitamente pela empresa.
    const disabled = new Set(states.filter((state) => state.enabled === false).map((state) => state.moduleId));
    const active = new Set([...knownWorkspaceModuleIds].filter((moduleId) => !disabled.has(moduleId)));
    coreWorkspaceModuleIds.forEach((moduleId) => active.add(moduleId));
    if (next.enabled) {
      const missing = (workspaceModuleDependencies[next.moduleId] ?? []).filter((moduleId) => !active.has(moduleId));
      if (missing.length > 0) {
        throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_DEPENDENCIES_REQUIRED', `Ative primeiro os módulos obrigatórios: ${missing.join(', ')}.`, 409);
      }
      return;
    }
    if (coreWorkspaceModuleIds.has(next.moduleId)) {
      throw new WorkspaceModuleAccessError('WORKSPACE_CORE_MODULE_REQUIRED', 'Este é um módulo essencial e não pode ser desativado.', 409);
    }
    active.delete(next.moduleId);
    const dependents = activeWorkspaceModuleDependents(next.moduleId, active);
    if (dependents.length > 0) {
      throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_HAS_ACTIVE_DEPENDENTS', `Desative primeiro os módulos que dependem dele: ${dependents.join(', ')}.`, 409);
    }
  }
}

export class InMemoryWorkspaceModuleAccessService implements WorkspaceModuleAccess {
  // DEC-34: módulos do catálogo nascem ativos; aqui guardamos só os desligados.
  private readonly disabled = new Set<string>();
  constructor(private readonly allowAllScopes: ReadonlySet<string> = new Set()) {}
  enable(scope: WorkspaceModuleScope, moduleId: string): void { this.disabled.delete(`${scope.tenantId}:${scope.companyId}:${moduleId}`); }
  disable(scope: WorkspaceModuleScope, moduleId: string): void { this.disabled.add(`${scope.tenantId}:${scope.companyId}:${moduleId}`); }
  async assertEnabled(scope: WorkspaceModuleScope, moduleId: string, _options: WorkspaceModuleAccessOptions = {}): Promise<void> {
    if (coreWorkspaceModuleIds.has(moduleId) || this.allowAllScopes.has(moduleId)) return;
    if (!knownWorkspaceModuleIds.has(moduleId)) {
      throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_UNKNOWN', 'Este módulo não pertence ao catálogo do DZ23.', 422);
    }
    if (this.disabled.has(`${scope.tenantId}:${scope.companyId}:${moduleId}`)) {
      throw new WorkspaceModuleAccessError('WORKSPACE_MODULE_NOT_INSTALLED', `O módulo ${moduleId} não está instalado para esta empresa.`, 409);
    }
  }
}

export class WorkspaceModuleAccessError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number, readonly details?: WorkspaceModuleReadiness) { super(message); this.name = 'WorkspaceModuleAccessError'; }
}

function isModuleState(value: WorkspaceRecordData, moduleId: string): value is WorkspaceRecordData & { enabled: boolean } {
  return value.recordType === 'module_state' && value.moduleId === moduleId;
}

function isAnyModuleState(value: WorkspaceRecordData): value is WorkspaceRecordData & { id?: string; moduleId: string; enabled: boolean } {
  return value.recordType === 'module_state' && typeof value.moduleId === 'string' && typeof value.enabled === 'boolean';
}
