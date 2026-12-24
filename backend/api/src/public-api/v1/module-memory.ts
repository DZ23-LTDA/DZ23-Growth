/**
 * F7-C2 (R-F7-44): módulo ligado e plano ativo, lembrados por até 15 s por empresa. Só o "sim" fica: um "não" é conferido de novo na chamada
 * seguinte. Mudança feita nesta empresa por uma pessoa, neste processo, apaga na hora; em outro processo, ou mudança vinda da cobrança, vale em
 * até 15 s. Pessoa, vínculo e perfil nunca passam por aqui.
 */
import type { FastifyInstance } from 'fastify';
import type { WorkspaceModuleAccess, WorkspaceModuleAccessOptions, WorkspaceModuleScope } from '../../workspace-records/workspace-module-access.service.js';

export const MODULE_MEMORY_MS = 15_000;
const COMPANIES_MAX = 5_000;

export class ModuleMemory implements WorkspaceModuleAccess {
  private readonly companies = new Map<string, Map<string, number>>();

  constructor(private readonly source: () => WorkspaceModuleAccess, private readonly now: () => number = Date.now) {}

  async assertEnabled(scope: WorkspaceModuleScope, moduleId: string, options: WorkspaceModuleAccessOptions = {}): Promise<void> {
    const name = `${scope.tenantId}|${moduleId}|${options.requireExternalReadiness !== false}`;
    let known = this.companies.get(scope.companyId);
    if ((known?.get(name) ?? 0) > this.now()) return;
    if (!known) {
      if (this.companies.size >= COMPANIES_MAX) this.companies.delete(this.companies.keys().next().value!);
      this.companies.set(scope.companyId, known = new Map());
    }
    const until = this.now() + MODULE_MEMORY_MS;
    await this.source().assertEnabled(scope, moduleId, options);
    // `forget` no meio da leitura troca o mapa: a resposta velha não entra no novo.
    known.set(name, until);
  }

  forget(companyId: string): void {
    this.companies.delete(companyId);
  }
}

const memories = new WeakMap<object, ModuleMemory>();

/** Uma memória por app: contextos encapsulados do Fastify dividem o mesmo serviço de módulos. */
export function moduleMemoryOf(app: FastifyInstance): ModuleMemory {
  let memory = memories.get(app.server);
  if (!memory) memories.set(app.server, memory = new ModuleMemory(() => app.workspaceModuleAccess));
  return memory;
}
