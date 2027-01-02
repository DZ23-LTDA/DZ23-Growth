import { createHash, randomUUID } from 'node:crypto';

import { decideAccess } from '../access-control/access-policy.js';
import { accessDeniedMessage } from '../access-control/require-access.js';
import { IntegrationCredentialCrypto } from '../integration-connections/integration-credential.crypto.js';
import { AgentExecutionError, toolRecordNotFound } from './agent-execution.errors.js';
import { approvalClassFor } from './agent-tool.types.js';
import { hiddenRecord, hiddenRecordReason } from '../access-control/record-access.js';

import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { EncryptedCredentialEnvelope } from '../integration-connections/integration-connection.types.js';
import type { AgentExecutionRepository } from './agent-execution.types.js';
import type { AgentToolRegistry } from './agent-tool.registry.js';
import type {
  AgentToolAuditEvent,
  AgentToolDefinition,
  AgentToolLimits,
  AgentToolOperation,
  AgentToolOperationCursor,
  AgentToolOperationStatus,
  AgentToolRepository,
  AgentToolScope,
} from './agent-tool.types.js';
import type { AccessDenialCode, AccessTarget } from '../access-control/access-policy.js';

const approvalTtlMs = 30 * 60 * 1_000;
const defaultTenantLimits: AgentToolLimits = { tenantId: '', companyId: '', executionsPerHour: 100, costUnitsPerHour: 100, concurrentTools: 5 };
const defaultAgentLimits: AgentToolLimits = { ...defaultTenantLimits, executionsPerHour: 30, costUnitsPerHour: 30, concurrentTools: 2 };
/** F1-FIX19 item 1: o padrão das listas do repositório (como a auditoria): 50 por página, até 100. */
export const AGENT_TOOL_LIST_DEFAULT_LIMIT = 50;
export const AGENT_TOOL_LIST_MAX_LIMIT = 100;

/** F1-FIX19 item 1: quem lê a lista e a página pedida. */
export type ListAgentToolOperationsInput = {
  status?: AgentToolOperationStatus;
  /**
   * Quem lê (obrigatório, F1-FIX19 B: não há caminho sem filtro). Cada operação só aparece se o
   * perfil dele a vê (ver `visibleOperations`).
   */
  viewer: { actorId: string; access: EffectiveAccess };
  limit?: number;
  cursor?: string;
};
export type AgentToolOperationPage = { items: AgentToolOperation[]; nextCursor: string | null };

export type RequestAgentToolInput = AgentToolScope & {
  agentId: string; toolName: string; payload: unknown; actorId: string; requestId: string; idempotencyKey: string;
  /** F1-FIX17 item 2: perfil de quem pede (empresa da sessão); ferramenta com registro decide com ele. */
  access?: EffectiveAccess;
};

/** Log mínimo usado pelo serviço; só recebe campos não sensíveis (ids e códigos). */
export type AgentToolLogger = { warn(fields: Record<string, unknown>, message: string): void };
const silentLogger: AgentToolLogger = { warn: () => undefined };

export class AgentToolService {
  private readonly crypto: IntegrationCredentialCrypto;
  private readonly running = new Map<string, AbortController>();

  constructor(
    private readonly repository: AgentToolRepository,
    private readonly agents: AgentExecutionRepository,
    private readonly registry: AgentToolRegistry,
    encryptionSecret: string,
    private readonly now: () => Date = () => new Date(),
    private readonly logger: AgentToolLogger = silentLogger,
  ) {
    this.crypto = new IntegrationCredentialCrypto({ secret: encryptionSecret, keyId: 'agent-tool-payload-v1' });
  }

  listRegistry() { return this.registry.list(); }
  requiredPermission(toolName: string): string { return this.registry.get(toolName).requiredPermission; }

  /** F1-FIX14: recurso/ação do perfil que a ferramenta toca; sem declaração, `settings.edit` (falha fechada). */
  accessTargetFor(toolName: string): { resource: AccessResource; action: AccessAction } {
    return this.registry.get(toolName).accessTarget ?? { resource: 'settings', action: 'edit' };
  }

  /** F1-FIX14: ferramenta da operação (para decidir aprovar/cancelar/retomar pelo recurso dela). */
  async operationToolName(scope: AgentToolScope, operationId: string): Promise<string> {
    return (await this.requiredOperation(scope, operationId)).toolName;
  }
  async limits(scope: AgentToolScope, agentId: string) { return this.repository.getLimits(scope, agentId); }

  async listForAgent(scope: AgentToolScope, agentId: string) {
    return Promise.all(this.registry.list().map(async (definition) => ({ ...definition, enabled: Boolean((await this.repository.findGrant(scope, agentId, definition.name))?.enabled) })));
  }

  async request(input: RequestAgentToolInput): Promise<AgentToolOperation> {
    this.validateIdempotencyKey(input.idempotencyKey);
    const existing = await this.repository.findByIdempotencyKey(input, input.idempotencyKey);
    if (existing) return this.publicOperation(existing);
    const definition = this.registry.get(input.toolName);
    const payload = definition.inputSchema.parse(input.payload);
    const contentHash = digest(canonical(payload));
    try {
      await this.assertEnabled(input);
      await this.assertCapacity(input);
      await this.assertRecordAccess(definition, input, input.actorId, input.access, payload);
    } catch (error) {
      const code = hiddenRecordReason(error)?.code ?? (error instanceof AgentExecutionError ? error.code : 'AGENT_TOOL_DENIED');
      await this.repository.recordAudit(audit(input, undefined, 'tool.denied', 'rejected', contentHash, code));
      throw error;
    }
    const now = this.now();
    const approvalClass = approvalClassFor(definition);
    const operationId = randomUUID();
    const operation: AgentToolOperation = {
      tenantId: input.tenantId,
      companyId: input.companyId,
      agentId: input.agentId,
      toolName: input.toolName,
      requestId: input.requestId,
      idempotencyKey: input.idempotencyKey,
      id: operationId,
      requestedBy: input.actorId,
      approvalClass,
      status: approvalClass === 'human_required' ? 'pending_approval' : 'approved',
      explanation: definition.explain(payload),
      payloadHash: contentHash,
      payloadEnvelope: this.encryptPayload({ ...input, id: operationId }, payload),
      costUnits: 1,
      createdAt: now,
      ...(approvalClass === 'human_required' ? { expiresAt: new Date(now.getTime() + approvalTtlMs) } : {}),
    };
    const persisted = await this.repository.createOperation(operation, audit(input, operation.id, 'tool.requested', 'success', operation.payloadHash));
    if (persisted.id !== operation.id || persisted.status !== operation.status) return this.publicOperation(persisted);
    if (approvalClass === 'human_required') return this.publicOperation(operation);
    return this.run(operation, input.actorId, input.requestId, 'approved', input.access);
  }

  async approve(scope: AgentToolScope, operationId: string, actorId: string, requestId: string, access?: EffectiveAccess): Promise<AgentToolOperation> {
    const operation = await this.requiredOperation(scope, operationId);
    const definition = this.registry.get(operation.toolName);
    // F1-FIX19 item 2: Sofia "só os seus" aprova só o que pediu (antes de devolver qualquer estado).
    // F2-H2: na concluída (nada muda), a falha de leitura do registro não vira 503.
    if (operation.status === 'completed') return this.settledOperation(operation, actorId, access, () => this.assertMayActOn(definition, operation, actorId, access));
    await this.assertMayActOn(definition, operation, actorId, access);
    if (operation.status !== 'pending_approval') throw conflict('AGENT_TOOL_NOT_PENDING', 'A ação não está aguardando aprovação.');
    if (!operation.expiresAt || operation.expiresAt <= this.now()) {
      const expired = { ...operation, status: 'expired' as const, completedAt: this.now(), errorCode: 'AGENT_TOOL_APPROVAL_EXPIRED' };
      // F0-D8e: expirar também é condicional; se outra instância mudou o estado, ela venceu.
      if (!await this.repository.updateOperation(expired, audit({ ...scope, agentId: operation.agentId, actorId, requestId }, operation.id, 'tool.expired', 'rejected', operation.payloadHash, expired.errorCode), 'pending_approval')) {
        throw conflict('AGENT_TOOL_NOT_PENDING', 'A ação não está aguardando aprovação.');
      }
      throw conflict(expired.errorCode, 'A aprovação expirou; solicite a ação novamente.');
    }
    await this.assertEnabled(operation);
    await this.assertCapacity(operation);
    // F1-FIX17 item 2: quem aprova também precisa poder agir NESTE registro; negado, segue pendente.
    // F1-FIX19 item 3: falha ao LER o registro vira 503 (como no run), não 500 cru.
    await this.checkRecordAccess(definition, operation, actorId, access);
    const approved = { ...operation, status: 'approved' as const, approvedBy: actorId, approvedAt: this.now() };
    // F0-D8d: aprovação condicional. Duas aprovações simultâneas da mesma operação (duplo clique,
    // duas abas) executavam o efeito externo duas vezes; agora só a primeira passa.
    if (!await this.repository.updateOperation(approved, audit({ ...scope, agentId: operation.agentId, actorId, requestId }, operation.id, 'tool.approved', 'success', operation.payloadHash), 'pending_approval')) {
      throw conflict('AGENT_TOOL_NOT_PENDING', 'A ação não está aguardando aprovação.');
    }
    return this.run(approved, actorId, requestId, 'approved', access);
  }

  async cancel(scope: AgentToolScope, operationId: string, actorId: string, requestId: string, access?: EffectiveAccess): Promise<AgentToolOperation> {
    const operation = await this.requiredOperation(scope, operationId);
    // F1-FIX18 item 1: cancelar também decide com o registro (como aprovar), antes de tudo: nem o
    // estado de uma operação de registro alheio volta para quem não pode agir nele.
    const definition = this.registry.get(operation.toolName);
    // F1-FIX19 item 3 (decisão): quem PEDIU a operação pode cancelá-la mesmo que o registro tenha
    // mudado de dono (ou não possa ser lido agora): cancelar a própria ação pendente/rodando só
    // impede um efeito que ela mesma pediu, e não mexe no registro. Exige o perfil (sem ele, falha
    // fechada como antes) e, pela rota, `sofia.approve` e a ação do recurso da ferramenta.
    const ownRequest = access !== undefined && operation.requestedBy === actorId;
    const settled = !['pending_approval', 'approved', 'running', 'failed'].includes(operation.status);
    if (!ownRequest) {
      const checks = async () => {
        await this.assertMayActOn(definition, operation, actorId, access);
        await this.checkRecordAccess(definition, operation, actorId, access);
      };
      // F2-H2: em estado final (nada muda), a falha de leitura do registro não vira 503.
      if (settled) return this.settledOperation(operation, actorId, access, checks);
      await checks();
    }
    if (settled) return this.publicOperation(operation);
    const cancelled = { ...operation, status: 'cancelled' as const, completedAt: this.now(), errorCode: 'AGENT_TOOL_CANCELLED' };
    // F0-D8e: cancelar só vale a partir do estado lido. Um cancelamento atrasado não sobrescreve
    // um completed gravado por outra instância; um segundo cancelamento devolve o estado atual.
    if (!await this.repository.updateOperation(cancelled, audit({ ...scope, agentId: operation.agentId, actorId, requestId }, operation.id, 'tool.cancelled', 'success', operation.payloadHash), operation.status)) {
      const current = await this.requiredOperation(scope, operationId);
      if (current.status === 'cancelled') return this.publicOperation(current);
      throw stateChanged(current.status);
    }
    // F0-D8f: só aborta a execução local depois de o cancelamento vencer a gravação condicional;
    // se perdesse, a ferramenta seria interrompida sem que o estado gravado fosse cancelled.
    for (const [key, controller] of this.running) {
      if (key.endsWith(`:${operation.id}`)) controller.abort('cancelled');
    }
    return this.publicOperation(cancelled);
  }

  async resume(scope: AgentToolScope, operationId: string, actorId: string, requestId: string, access?: EffectiveAccess): Promise<AgentToolOperation> {
    const operation = await this.requiredOperation(scope, operationId);
    const definition = this.registry.get(operation.toolName);
    // F1-FIX19 item 2: Sofia "só os seus" retoma só o que pediu (antes de revelar o estado).
    await this.assertMayActOn(definition, operation, actorId, access);
    if (operation.status !== 'failed') throw conflict('AGENT_TOOL_NOT_RESUMABLE', 'Somente uma execução com falha pode ser retomada.');
    if (approvalClassFor(definition) !== 'direct') {
      throw conflict('AGENT_TOOL_NOT_RESUMABLE', 'Ações externas ou irreversíveis com resultado incerto não podem ser retomadas. Solicite uma nova ação e uma nova aprovação.');
    }
    await this.assertEnabled(operation);
    await this.assertCapacity(operation);
    const { errorCode: _errorCode, completedAt: _completedAt, ...resumable } = operation;
    return this.run({ ...resumable, status: 'approved' }, actorId, requestId, 'failed', access);
  }

  /** A primeira página (no máximo 100 itens) para `viewer` (obrigatório, F1-FIX19 B). */
  async list(scope: AgentToolScope, viewer: { actorId: string; access: EffectiveAccess }, status?: AgentToolOperationStatus): Promise<AgentToolOperation[]> {
    return (await this.listPage(scope, { ...(status ? { status } : {}), viewer, limit: AGENT_TOOL_LIST_MAX_LIMIT })).items;
  }

  /**
   * F1-FIX19 item 1: uma página da lista. Estado, "só as que pedi" (Sofia "só os seus"), cursor e
   * limite vão para a consulta (uma por página); a página pede um item a mais para saber se há
   * próxima. O cursor é o da última operação LIDA (não da última mostrada): a página pode vir com
   * menos itens que o limite quando o perfil esconde algumas, mas nada é pulado nem repetido.
   * `viewer` (F1-FIX18 item 2; obrigatório desde o F1-FIX19 B): "só os seus" vê só o que pediu e,
   * nas ferramentas com registro, só se o registro é dele; os registros são lidos em lote.
   * Sem `viewer` válido (perfil ausente), falha fechada: nenhuma operação.
   */
  async listPage(scope: AgentToolScope, input: ListAgentToolOperationsInput): Promise<AgentToolOperationPage> {
    const limit = clampLimit(input.limit);
    const after = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
    const viewer = input.viewer;
    const requestedBy = actionIsOwnOnly(viewer.access, 'sofia', 'view') ? viewer.actorId : undefined;
    // F2-H2: o mesmo relógio decide a consulta e a normalização abaixo: com `expired`, as pendentes
    // vencidas entram (e são gravadas como expiradas); com `pending_approval`, ficam de fora.
    const current = this.now();
    const rows = await this.repository.listOperations(scope, {
      ...(input.status ? { status: input.status, now: current } : {}),
      ...(requestedBy ? { requestedBy } : {}),
      ...(after ? { after } : {}),
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = rows.length > limit && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null;
    const operations = await this.visibleOperations(page, viewer.actorId, viewer.access);
    const normalized = await Promise.all(operations.map(async (operation) => {
      if (operation.status !== 'pending_approval' || !operation.expiresAt || operation.expiresAt > current) return operation;
      const expired = { ...operation, status: 'expired' as const, completedAt: current, errorCode: 'AGENT_TOOL_APPROVAL_EXPIRED' };
      if (await this.repository.updateOperation(expired, audit({ ...operation, actorId: 'system', requestId: `approval-expiry:${operation.id}` }, operation.id, 'tool.expired', 'rejected', operation.payloadHash, expired.errorCode, current), 'pending_approval')) return expired;
      // Outra instância aprovou/cancelou no meio: mostra o estado real, não o expirado.
      return await this.repository.findOperation(operation, operation.id) ?? operation;
    }));
    // O estado já filtrou a consulta (com o prazo); refiltra só o que mudou no meio (outra instância
    // aprovou/cancelou a vencida antes de a normalização gravar).
    const items = normalized.filter((operation) => !input.status || operation.status === input.status).map((operation) => this.publicOperation(operation));
    return { items, nextCursor };
  }

  async setGrant(input: AgentToolScope & { agentId: string; toolName: string; enabled: boolean; actorId: string; requestId: string }): Promise<void> {
    this.registry.get(input.toolName);
    const agent = await this.agents.findAgent(input, input.agentId);
    if (!agent) throw new AgentExecutionError('AGENT_NOT_FOUND', 'Agent was not found in this company.', 404);
    const now = this.now();
    await this.repository.saveGrant({ ...input, id: randomUUID(), grantedBy: input.actorId, grantedAt: now, ...(!input.enabled ? { revokedBy: input.actorId, revokedAt: now } : {}) }, audit(input, undefined, input.enabled ? 'tool.enabled' : 'tool.disabled', 'success'));
  }

  async setLimits(input: AgentToolLimits & { actorId: string; requestId: string }): Promise<void> {
    await this.repository.saveLimits(input, audit({ ...input, agentId: input.agentId ?? '', actorId: input.actorId, requestId: input.requestId }, undefined, 'limits.updated', 'success'));
  }

  async setKillSwitch(input: AgentToolScope & { disabled: boolean; reason: string; actorId: string; requestId: string }): Promise<void> {
    const state = { ...input, changedBy: input.actorId, changedAt: this.now() };
    await this.repository.saveKillSwitch(state, audit({ ...input, agentId: '', actorId: input.actorId, requestId: input.requestId }, undefined, input.disabled ? 'kill_switch.enabled' : 'kill_switch.disabled', 'success'));
    if (input.disabled) {
      for (const [key, controller] of this.running) {
        if (key.startsWith(`${input.tenantId}:${input.companyId}:`)) controller.abort('kill-switch');
      }
    }
  }

  /**
   * F1-FIX17 item 2: ferramenta que toca um registro existente decide COM o registro, pelo mesmo
   * decideAccess das telas. Sem perfil de acesso: falha fechada (403), nunca libera.
   */
  private async assertRecordAccess(definition: AgentToolDefinition, scope: AgentToolScope, actorId: string, access: EffectiveAccess | undefined, payload: unknown, operation?: AgentToolOperation): Promise<void> {
    if (typeof definition.recordAccessTarget !== 'function') return;
    const target = await definition.recordAccessTarget({ tenantId: scope.tenantId, companyId: scope.companyId }, payload);
    if (!target) {
      // Pedido novo sobre um registro que não existe: recusado já aqui, com a mesma resposta do registro fora do alcance.
      if (!operation) throw toolRecordNotFound();
      return;
    }
    if (!access) throw new AgentExecutionError('ACCESS_CONTEXT_REQUIRED', 'Não foi possível conferir o seu perfil de acesso para este registro.', 403);
    const decision = decideAccess(actorId, access, target);
    if (decision.allowed) return;
    if (operation) throw await this.refuseOperation(operation, actorId, access, decision.code, accessDeniedMessage(decision.code, target), target);
    if (decideAccess(actorId, access, { ...target, action: 'view' }).allowed) throw new AgentExecutionError(decision.code, accessDeniedMessage(decision.code, target), 403);
    throw hiddenRecord(toolRecordNotFound(), { code: decision.code, resource: target.resource, action: target.action });
  }

  /**
   * F2-H2 (dívida da F1): aprovar/cancelar uma operação em estado final não muda nada; a resposta é
   * a própria operação, já lida. As conferências de acesso continuam valendo (negação segue 403),
   * mas a falha ao LER o registro não devolve 503 ("tente de novo" não muda o resultado): quem vê
   * a operação sem depender do registro (o mesmo critério da lista para quem vê todos os registros
   * do recurso) recebe o estado; quem dependia do registro recebe 403
   * AGENT_TOOL_RECORD_UNVERIFIED (falha fechada: nada do estado vaza).
   */
  private async settledOperation(operation: AgentToolOperation, actorId: string, access: EffectiveAccess | undefined, checks: () => Promise<void>): Promise<AgentToolOperation> {
    try {
      await checks();
    } catch (error) {
      if (!(error instanceof AgentExecutionError) || error.code !== 'AGENT_TOOL_ACCESS_CHECK_FAILED') throw error;
      if (!this.seesWithoutRecord(operation, actorId, access)) throw recordUnverified();
    }
    return this.publicOperation(operation);
  }

  /**
   * F2-H2: a pessoa vê a operação sem precisar ler o registro? Só com perfil, sem a Sofia "só os
   * seus" para operação alheia, com `view` no recurso da ferramenta, sem "só os seus" nele e vendo
   * QUALQUER registro dele (conta e centro de custo "all"): o registro não teria como negar.
   */
  private seesWithoutRecord(operation: AgentToolOperation, actorId: string, access: EffectiveAccess | undefined): boolean {
    if (!access) return false;
    if (operation.requestedBy !== actorId && (actionIsOwnOnly(access, 'sofia', 'approve') || actionIsOwnOnly(access, 'sofia', 'view'))) return false;
    const resource = this.accessTargetFor(operation.toolName).resource;
    if (!decideAccess(actorId, access, { resource, action: 'view' }).allowed) return false;
    if (actionIsOwnOnly(access, resource, 'view')) return false;
    return seesEveryRecord(actorId, access, resource);
  }

  /**
   * F1-FIX19 item 2: com a Sofia "só os seus" (concessões de `sofia.approve` todas `ownOnly`), aprovar,
   * cancelar e retomar só valem na operação que a pessoa pediu, ou, na ferramenta que toca um
   * registro, se o registro é dela. Quem aprova com a Sofia "todos" segue agindo em todas (o
   * registro ainda decide, em `checkRecordAccess`). Sem perfil (chamada interna; a rota sempre
   * manda): nada a conferir aqui, como antes.
   */
  private async assertMayActOn(definition: AgentToolDefinition, operation: AgentToolOperation, actorId: string, access: EffectiveAccess | undefined): Promise<void> {
    if (!access || operation.requestedBy === actorId || !actionIsOwnOnly(access, 'sofia', 'approve')) return;
    if (typeof definition.recordAccessTarget === 'function') {
      const target = await this.readRecordTarget(definition, operation);
      if (target?.record?.ownerId === actorId) return;
    }
    throw await this.refuseOperation(operation, actorId, access, 'ACCESS_OWN_ONLY', 'Você só pode aprovar, cancelar ou retomar as ações da Sofia que você pediu.', { resource: 'sofia', action: 'approve' });
  }

  /** F1-FIX19 item 3: `assertRecordAccess` com a falha de LEITURA virando 503 (como no run). */
  private async checkRecordAccess(definition: AgentToolDefinition, operation: AgentToolOperation, actorId: string, access: EffectiveAccess | undefined): Promise<void> {
    try {
      await this.assertRecordAccess(definition, operation, actorId, access, definition.inputSchema.parse(this.decryptPayload(operation)), operation);
    } catch (error) {
      if (error instanceof AgentExecutionError) throw error;
      throw accessCheckFailed();
    }
  }

  /** Alvo do registro da operação; falha de leitura vira 503 AGENT_TOOL_ACCESS_CHECK_FAILED. */
  private async readRecordTarget(definition: AgentToolDefinition, operation: AgentToolOperation): Promise<AccessTarget | undefined> {
    try {
      return await definition.recordAccessTarget!({ tenantId: operation.tenantId, companyId: operation.companyId }, definition.inputSchema.parse(this.decryptPayload(operation)));
    } catch {
      throw accessCheckFailed();
    }
  }

  /**
   * F1-FIX18 item 2 / F1-FIX19 item 1: quais operações da página aparecem para quem lê. Mesmo
   * critério da inteligência operacional: "só os seus" (na Sofia ou no recurso que a ferramenta
   * toca) vê só as que pediu; na ferramenta que toca um registro, decide também o registro atual
   * (dono, conta, centro de custo), pelo decideAccess das telas com `view`. Registro sumido: some
   * para "só os seus" (falha fechada); para quem vê todos, aparece. Ferramenta desconhecida,
   * payload ilegível ou falha ao ler os registros: some.
   * Custo: quem vê TODOS os registros do recurso não lê registro nenhum; os demais leem os registros
   * da página em lote, uma consulta por ferramenta (tipo de registro), nunca uma por operação.
   */
  private async visibleOperations(operations: AgentToolOperation[], actorId: string, access: EffectiveAccess): Promise<AgentToolOperation[]> {
    const visible = new Set<AgentToolOperation>();
    const pending = new Map<string, { definition: AgentToolDefinition; ownOnly: boolean; items: Array<{ operation: AgentToolOperation; input: unknown }> }>();
    for (const operation of operations) {
      try {
        const definition = this.registry.get(operation.toolName);
        const resource = this.accessTargetFor(operation.toolName).resource;
        if (!decideAccess(actorId, access, { resource, action: 'view' }).allowed) continue;
        const ownOnly = actionIsOwnOnly(access, 'sofia', 'view') || actionIsOwnOnly(access, resource, 'view');
        if (ownOnly && operation.requestedBy !== actorId) continue;
        if (typeof definition.recordAccessTarget !== 'function' || (!ownOnly && seesEveryRecord(actorId, access, resource))) {
          visible.add(operation);
          continue;
        }
        const group = pending.get(operation.toolName) ?? { definition, ownOnly, items: [] };
        group.items.push({ operation, input: definition.inputSchema.parse(this.decryptPayload(operation)) });
        pending.set(operation.toolName, group);
      } catch {
        // Ferramenta desconhecida ou payload ilegível: some (falha fechada).
      }
    }
    for (const { definition, ownOnly, items } of pending.values()) {
      const first = items[0]!.operation;
      const scope = { tenantId: first.tenantId, companyId: first.companyId };
      let targets: Array<AccessTarget | undefined>;
      try {
        targets = typeof definition.recordAccessTargets === 'function'
          ? await definition.recordAccessTargets(scope, items.map((item) => item.input))
          : await Promise.all(items.map((item) => definition.recordAccessTarget!(scope, item.input)));
      } catch (error) {
        this.logger.warn({ toolName: definition.name, count: items.length, errorName: errorName(error) }, 'agent tool: falha ao ler os registros da lista; operações ocultadas');
        continue;
      }
      items.forEach((item, index) => {
        const target = targets[index];
        if (!target ? !ownOnly : decideAccess(actorId, access, { ...target, action: 'view' }).allowed) visible.add(item.operation);
      });
    }
    return operations.filter((operation) => visible.has(operation));
  }

  /** `persistedStatus`: estado gravado agora; a passagem para `running` só acontece a partir dele. */
  private async run(operation: AgentToolOperation, actorId: string, requestId: string, persistedStatus: AgentToolOperationStatus, access?: EffectiveAccess): Promise<AgentToolOperation> {
    await this.assertEnabled(operation);
    const definition = this.registry.get(operation.toolName);
    if (approvalClassFor(definition) === 'human_required' && !operation.approvedBy) {
      throw new AgentExecutionError('AGENT_TOOL_APPROVAL_REQUIRED', 'A ação exige aprovação humana.', 409);
    }
    const payload = definition.inputSchema.parse(this.decryptPayload(operation));
    // F1-FIX17 item 2: na execução, de novo com o registro atual (o dono pode ter mudado).
    try {
      await this.assertRecordAccess(definition, operation, actorId, access, payload, operation);
    } catch (error) {
      // F1-FIX18 (DeepSeek A): negação do perfil → `denied`; falha ao ler o registro → `failed`
      // com código próprio (503). Nos dois casos o estado final e a trilha ficam gravados.
      const failure = error instanceof AgentExecutionError
        ? error
        : accessCheckFailed();
      await this.recordRunDenied(operation, actorId, requestId, persistedStatus, failure);
      throw failure;
    }
    const controller = new AbortController();
    const runningKey = `${operation.tenantId}:${operation.companyId}:${operation.id}`;
    this.running.set(runningKey, controller);
    let pollingKillSwitch = false;
    // Every 250ms, not every 100ms: this is a safety poll, not a hot path, and
    // it ran ten times a second against the database for the whole duration of
    // every tool call.
    const killSwitchPoll = setInterval(() => {
      if (pollingKillSwitch || controller.signal.aborted) return;
      pollingKillSwitch = true;
      // F0-D8e: o cancelamento pode ter sido gravado por OUTRA instância (o AbortController
      // local só existe aqui); o poll também observa o estado da operação.
      // F0-D8f: allSettled — a falha de uma leitura não esconde a outra (antes, um erro ao ler o
      // kill switch descartava também o cancelamento gravado por outra instância). Nenhuma das
      // duas pode virar unhandledRejection: o handler do processo derrubaria a API inteira.
      void Promise.allSettled([this.repository.getKillSwitch(operation), this.repository.findOperation(operation, operation.id)])
        .then(([state, current]) => {
          if (state.status === 'rejected') this.logPollFailure(operation, 'killSwitch', state.reason);
          if (current.status === 'rejected') this.logPollFailure(operation, 'operation', current.reason);
          if (state.status === 'fulfilled' && state.value?.disabled) controller.abort('kill-switch');
          else if (current.status === 'fulfilled' && current.value?.status === 'cancelled') controller.abort('cancelled');
        })
        // F0-B7: um erro no próprio tratamento acima (não nas leituras) também vai para o log;
        // sem este catch ele viraria unhandledRejection e derrubaria a API.
        .catch((error: unknown) => this.logPollFailure(operation, 'poll', error))
        .finally(() => { pollingKillSwitch = false; });
    }, 250);
    killSwitchPoll.unref();
    const { errorCode: _errorCode, ...operationWithoutError } = operation;
    const running: AgentToolOperation = { ...operationWithoutError, status: 'running', startedAt: this.now() };
    // F0-D8d: começar é condicional; quem perder a corrida não executa o efeito.
    if (!await this.repository.updateOperation(running, audit({ ...operation, actorId, requestId }, operation.id, 'tool.started', 'success', operation.payloadHash), persistedStatus)) {
      clearInterval(killSwitchPoll);
      this.running.delete(runningKey);
      throw conflict('AGENT_TOOL_NOT_PENDING', 'A ação já foi iniciada por outra chamada.');
    }
    try {
      // F3-FIX7a: o perfil de quem executa vai junto (a ferramenta do financeiro decide com ele).
      const rawOutput = await definition.execute({ ...operation, actorId, requestId, executionId: operation.id, signal: controller.signal, ...(access ? { access } : {}) }, payload);
      // A partir daqui o efeito da ferramenta já ocorreu; este é o hash do resultado.
      const parsed = definition.outputSchema.safeParse(rawOutput);
      const effectHash = effectDigest(parsed.success ? parsed.data : rawOutput);
      // F0-B7: em todo caminho em que o efeito ocorreu mas o resultado não será registrado
      // (cancelamento, kill switch — juntos ou sozinhos — ou resultado fora do contrato), fica o
      // evento tool.effect_after_cancel com o hash, para a auditoria não concluir que nada ocorreu.
      if (!parsed.success) {
        await this.recordEffectAfterCancel(operation, actorId, requestId, effectHash);
        throw parsed.error;
      }
      const output = parsed.data;
      if (controller.signal.aborted && controller.signal.reason === 'cancelled') {
        await this.recordEffectAfterCancel(operation, actorId, requestId, effectHash);
        throw new AgentExecutionError('AGENT_TOOL_CANCELLED', 'A ação foi cancelada durante a execução; o resultado não foi registrado.', 409);
      }
      if (controller.signal.aborted || (await this.repository.getKillSwitch(operation))?.disabled) {
        await this.recordEffectAfterCancel(operation, actorId, requestId, effectHash);
        throw new AgentExecutionError('AGENT_TOOL_KILL_SWITCH_ACTIVE', 'A execução foi interrompida pelo kill switch.', 409);
      }
      const completed = { ...running, status: 'completed' as const, outputHash: effectHash, outputEnvelope: this.encryptPayload(operation, output), completedAt: this.now() };
      // F0-D8e: completed só a partir de running. Se outra instância cancelou no meio, o
      // cancelamento vence e quem executou recebe 409 com o estado atual.
      if (!await this.repository.updateOperation(completed, audit({ ...operation, actorId, requestId }, operation.id, 'tool.completed', 'success', completed.outputHash), 'running')) {
        const winner = await this.winnerError(operation);
        // F0-D8f: o estado final continua cancelled, mas o efeito externo já aconteceu; fica
        // registrado (hash do resultado) para quem auditar não concluir que nada foi enviado.
        if (winner.code === 'AGENT_TOOL_CANCELLED') await this.recordEffectAfterCancel(operation, actorId, requestId, effectHash);
        throw new LostTransition(winner);
      }
      return this.publicOperation(completed);
    } catch (error) {
      if (error instanceof LostTransition) throw error.winner;
      const code = error instanceof AgentExecutionError
        ? error.code
        : controller.signal.aborted
          ? controller.signal.reason === 'kill-switch' ? 'AGENT_TOOL_KILL_SWITCH_ACTIVE' : 'AGENT_TOOL_CANCELLED'
          : 'AGENT_TOOL_EXECUTION_FAILED';
      const cancelled = code === 'AGENT_TOOL_CANCELLED';
      const failed = { ...running, status: cancelled ? 'cancelled' as const : 'failed' as const, errorCode: code, completedAt: this.now() };
      // F0-D8e: failed/cancelled também só a partir de running; o estado gravado por outra
      // instância (ex.: cancelled) vence e define a resposta.
      if (!await this.repository.updateOperation(failed, audit({ ...operation, actorId, requestId }, operation.id, cancelled ? 'tool.cancelled' : 'tool.failed', cancelled ? 'success' : 'failed', operation.payloadHash, code, this.now()), 'running')) {
        throw await this.winnerError(operation);
      }
      if (cancelled && !(error instanceof AgentExecutionError)) throw new AgentExecutionError(code, 'A ação foi cancelada durante a execução.', 409);
      throw error instanceof AgentExecutionError ? error : new AgentExecutionError(code, 'A ferramenta não concluiu a execução.', 502);
    } finally {
      clearInterval(killSwitchPoll);
      this.running.delete(runningKey);
    }
  }

  /**
   * F1-FIX18 item 1: a conferência do registro na execução negou (o dono mudou entre a aprovação e a
   * execução). A operação aprovada vira `denied` (estado final: exige novo pedido e nova aprovação),
   * em vez de ficar presa em `approved`; a gravação é condicional (outra instância pode ter mudado o
   * estado, e ela vence). Na retomada (`failed`), o estado fica; só a negação vai para a auditoria.
   * F1-FIX18 (DeepSeek A): se a LEITURA do registro falhou (não é negação), o estado final é
   * `failed` com `AGENT_TOOL_ACCESS_CHECK_FAILED` e o evento é `tool.failed`.
   */
  private async recordRunDenied(operation: AgentToolOperation, actorId: string, requestId: string, persistedStatus: AgentToolOperationStatus, error: AgentExecutionError): Promise<void> {
    // A trilha e a operação guardam o motivo verdadeiro, mesmo quando a resposta foi "não encontrado".
    const code = hiddenRecordReason(error)?.code ?? error.code;
    const readFailure = code === 'AGENT_TOOL_ACCESS_CHECK_FAILED';
    const event = audit({ ...operation, actorId, requestId }, operation.id, readFailure ? 'tool.failed' : 'tool.denied', readFailure ? 'failed' : 'rejected', operation.payloadHash, code, this.now());
    if (persistedStatus === 'approved') {
      const { errorCode: _errorCode, ...rest } = operation;
      await this.repository.updateOperation({ ...rest, status: readFailure ? 'failed' : 'denied', errorCode: code, completedAt: this.now() }, event, 'approved');
      return;
    }
    await this.repository.recordAudit(event);
  }

  /**
   * F0-D8f: evento de auditoria "efeito ocorrido após cancelamento". Não muda o estado (que segue
   * cancelled); só grava o hash do resultado. Falha ao gravar vai para o log e não troca o erro
   * devolvido a quem executou.
   */
  private async recordEffectAfterCancel(operation: AgentToolOperation, actorId: string, requestId: string, outputHash: string): Promise<void> {
    try {
      await this.repository.recordAudit(audit({ ...operation, actorId, requestId }, operation.id, 'tool.effect_after_cancel', 'success', outputHash, 'AGENT_TOOL_EFFECT_AFTER_CANCEL', this.now()));
    } catch (error) {
      this.logger.warn({ operationId: operation.id, toolName: operation.toolName, outputHash, errorName: errorName(error) }, 'agent tool: falha ao auditar efeito ocorrido após cancelamento');
    }
  }

  private logPollFailure(operation: AgentToolOperation, read: 'killSwitch' | 'operation' | 'poll', reason: unknown): void {
    this.logger.warn({ operationId: operation.id, toolName: operation.toolName, read, errorName: errorName(reason) }, 'agent tool: poll de cancelamento/kill switch não conseguiu ler o estado');
  }

  /** Erro 409 para quem perdeu a transição final, com o estado que venceu. */
  private async winnerError(operation: AgentToolOperation): Promise<AgentExecutionError> {
    const current = await this.repository.findOperation(operation, operation.id);
    return current?.status === 'cancelled'
      ? new AgentExecutionError('AGENT_TOOL_CANCELLED', 'A ação foi cancelada durante a execução; o resultado não foi registrado.', 409)
      : stateChanged(current?.status);
  }

  private async assertEnabled(input: AgentToolScope & { agentId: string; toolName?: string }): Promise<void> {
    if ((await this.repository.getKillSwitch(input))?.disabled) throw new AgentExecutionError('AGENT_TOOL_KILL_SWITCH_ACTIVE', 'As ferramentas desta empresa estão desligadas.', 409);
    if (input.toolName) {
      const grant = await this.repository.findGrant(input, input.agentId, input.toolName);
      if (!grant?.enabled) throw new AgentExecutionError('AGENT_TOOL_NOT_ENABLED', 'A ferramenta não está habilitada para este agente.', 403);
    }
  }

  private async assertCapacity(input: AgentToolScope & { agentId: string }): Promise<void> {
    const configured = await this.repository.getLimits(input, input.agentId);
    const tenant = configured.tenant ?? { ...defaultTenantLimits, ...input };
    const agent = configured.agent ?? { ...defaultAgentLimits, ...input, agentId: input.agentId };
    const usage = await this.repository.usageSince(input, input.agentId, new Date(this.now().getTime() - 3_600_000));
    if (usage.tenantExecutions >= tenant.executionsPerHour || usage.tenantCost >= tenant.costUnitsPerHour || usage.runningTenant >= tenant.concurrentTools
      || usage.agentExecutions >= agent.executionsPerHour || usage.agentCost >= agent.costUnitsPerHour || usage.runningAgent >= agent.concurrentTools) {
      throw new AgentExecutionError('AGENT_TOOL_LIMIT_EXCEEDED', 'O limite operacional da ferramenta foi atingido.', 429);
    }
  }

  private async requiredOperation(scope: AgentToolScope, id: string): Promise<AgentToolOperation> {
    const operation = await this.repository.findOperation(scope, id);
    if (!operation) throw operationNotFound();
    return operation;
  }

  /** Recusa sobre uma operação já lida: quem não a vê na lista recebe o 404 da operação inexistente. */
  private async refuseOperation(operation: AgentToolOperation, actorId: string, access: EffectiveAccess, code: AccessDenialCode, message: string, target: Pick<AccessTarget, 'resource' | 'action'>): Promise<Error> {
    if (decideAccess(actorId, access, { resource: 'sofia', action: 'view' }).allowed && (await this.visibleOperations([operation], actorId, access)).length > 0) {
      return new AgentExecutionError(code, message, 403);
    }
    return hiddenRecord(operationNotFound(), { code, resource: target.resource, action: target.action });
  }

  private encryptPayload(scope: AgentToolScope & { id?: string }, value: unknown): EncryptedCredentialEnvelope {
    return this.crypto.encrypt(canonical(value), { ...scope, providerId: 'agent-tools', connectionId: `agent-tool:${scope.id ?? 'new'}` });
  }

  private decryptPayload(operation: AgentToolOperation): unknown {
    return JSON.parse(this.crypto.decrypt(operation.payloadEnvelope as EncryptedCredentialEnvelope, { tenantId: operation.tenantId, companyId: operation.companyId, providerId: 'agent-tools', connectionId: `agent-tool:${operation.id}` }));
  }

  private publicOperation(operation: AgentToolOperation): AgentToolOperation {
    const { outputEnvelope: _outputEnvelope, ...safe } = operation;
    const definition = this.registry.get(operation.toolName);
    return {
      ...safe,
      toolTitle: definition.title,
      riskLevel: definition.riskLevel ?? (definition.externalEffect ? 'high' : definition.reversible ? 'low' : 'medium'),
      impact: definition.impact ?? definition.description,
      reversible: definition.reversible,
      externalEffect: definition.externalEffect,
      payloadEnvelope: {},
      ...(operation.outputEnvelope ? { outputEnvelope: {} } : {}),
    };
  }

  private validateIdempotencyKey(value: string): void {
    if (!/^[A-Za-z0-9:_-]{8,128}$/u.test(value)) throw new AgentExecutionError('AGENT_TOOL_IDEMPOTENCY_KEY_INVALID', 'A chave de idempotência é inválida.', 400);
  }
}

/**
 * F1-FIX18 item 2 / F1-FIX19 item 2: perfil comum cuja `action` no recurso vem só de concessões
 * "só os seus".
 */
function actionIsOwnOnly(access: EffectiveAccess, resource: AccessResource, action: AccessAction): boolean {
  if (access?.isOwner === true) return false;
  const grants = Array.isArray(access?.grants) ? access.grants.filter((grant) => grant?.resource === resource && Array.isArray(grant.actions) && grant.actions.includes(action)) : [];
  return grants.length > 0 && grants.every((grant) => grant.ownOnly === true);
}

/**
 * F1-FIX19 item 1: o perfil vê QUALQUER registro do recurso (sem "só os seus" e, nos financeiros,
 * com conta e centro de custo "all")? Decide pelo próprio decideAccess com um registro de outra
 * pessoa, sem conta e sem centro de custo: só passa quem não tem restrição de registro.
 */
function seesEveryRecord(actorId: string, access: EffectiveAccess, resource: AccessResource): boolean {
  return decideAccess(actorId, access, { resource, action: 'view', record: { ownerId: `${actorId}:outro`, bankAccountId: null, costCenterId: null } }).allowed;
}

function clampLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return AGENT_TOOL_LIST_DEFAULT_LIMIT;
  return Math.min(AGENT_TOOL_LIST_MAX_LIMIT, Math.max(1, Math.trunc(value)));
}

const cursorTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** F1-FIX19 item 1: cursor opaco (base64url de [criação ISO, id]); a criação vem do relógio da API, em ms. */
function encodeCursor(cursor: AgentToolOperationCursor): string {
  return Buffer.from(JSON.stringify([cursor.createdAt.toISOString(), cursor.id]), 'utf8').toString('base64url');
}

function decodeCursor(value: string): AgentToolOperationCursor {
  const invalid = () => new AgentExecutionError('AGENT_TOOL_CURSOR_INVALID', 'A página pedida não é válida. Volte para a primeira página.', 400);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw invalid();
  const [createdAt, id] = parsed as unknown[];
  if (typeof createdAt !== 'string' || !cursorTimePattern.test(createdAt) || typeof id !== 'string' || !uuidPattern.test(id)) throw invalid();
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== createdAt) throw invalid();
  return { createdAt: date, id };
}

/** F2-H2: operação em estado final cujo registro não pôde ser lido, para quem dependia dele. */
/** Operação inexistente, de outra empresa ou fora do alcance de quem pede: a mesma resposta. */
const operationNotFound = () => new AgentExecutionError('AGENT_TOOL_OPERATION_NOT_FOUND', 'Execução não encontrada nesta empresa.', 404);

function recordUnverified(): AgentExecutionError {
  return new AgentExecutionError('AGENT_TOOL_RECORD_UNVERIFIED', 'Não foi possível conferir o registro desta ação. Ela já terminou e nada mudou; peça a quem a solicitou ou a um gerente para conferir o resultado.', 403);
}

function accessCheckFailed(): AgentExecutionError {
  return new AgentExecutionError('AGENT_TOOL_ACCESS_CHECK_FAILED', 'Não foi possível conferir o registro agora; a ação não foi executada. Solicite novamente.', 503);
}

function audit(input: AgentToolScope & { agentId: string; actorId: string; requestId: string }, operationId: string | undefined, action: string, outcome: AgentToolAuditEvent['outcome'], contentHash?: string, errorCode?: string, occurredAt = new Date()): AgentToolAuditEvent {
  return { id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, ...(operationId ? { operationId } : {}), ...(input.agentId ? { agentId: input.agentId } : {}), actorId: input.actorId, requestId: input.requestId, action, outcome, ...(contentHash ? { contentHash } : {}), ...(errorCode ? { errorCode } : {}), occurredAt };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
/** Só o nome da classe do erro: a mensagem pode carregar dados de conexão ou do provedor. */
function errorName(error: unknown): string { return error instanceof Error ? error.name : typeof error; }
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }

/** F0-B7: hash do resultado da ferramenta, inclusive fora do contrato (sem lançar). */
function effectDigest(value: unknown): string {
  try {
    return digest(canonical(value));
  } catch {
    return digest(String(value));
  }
}
function conflict(code: string, message: string): AgentExecutionError { return new AgentExecutionError(code, message, 409); }
function stateChanged(status: string | undefined): AgentExecutionError {
  return conflict('AGENT_TOOL_STATE_CHANGED', `A ação mudou de estado em outra sessão (${status ?? 'desconhecido'}); atualize a tela.`);
}
/** Marca interna: a transição final já foi perdida; o catch de run não deve regravar o estado. */
class LostTransition extends Error {
  constructor(readonly winner: AgentExecutionError) { super(winner.message); }
}
