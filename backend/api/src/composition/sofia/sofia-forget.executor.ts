import { forgetMessageMemory, MEMORY_MODULES } from '../../ai/sofia/memory/forget-record-memory.js';
import { TENANT_WIDE_MEMORY } from '../../ai/memory/index.js';
import { AssetError } from '../../assets/index.js';
import { PrivacyEraseJobs } from '../../privacy/subject-requests/erase-jobs.js';
import { conversationById, conversationsOfParty, eraseConversations } from '../../privacy/subject-requests/party-conversations.eraser.js';

import type { FastifyInstance } from 'fastify';
import type { SofiaForgetExecutor } from '../../ai/sofia/index.js';
import type { ConversationErasePorts } from '../../privacy/subject-requests/erase-jobs.js';

/** Erro com texto próprio para quem pediu (o tratador da API devolve como veio). */
class SofiaForgetExecutionError extends Error {
  readonly expose = true;

  constructor(readonly code: string, readonly statusCode: number, message: string) {
    super(message);
    this.name = 'SofiaForgetExecutionError';
  }
}

type EraseBackends = Pick<FastifyInstance, 'aiMemory' | 'assets'>;

/** SEG-13: onde ficam a memória da Sofia e os arquivos das conversas, para o pedido do titular e para o "esquecer". */
export function conversationErasePorts(app: EraseBackends): ConversationErasePorts {
  return {
    memoryEnabled: () => app.aiMemory.getConfig().enabled,
    async forgetMemory({ scope, messageIds, customerId }) {
      if (!app.aiMemory.getConfig().enabled) return false;
      await forgetMessageMemory(app.aiMemory, scope.tenantId, messageIds);
      if (customerId !== undefined) for (const module of MEMORY_MODULES) await app.aiMemory.deleteWhere(module, { ...scope, metadata: { customerId } });
      return true;
    },
    async removeFile({ scope, assetId, actorId, requestId }) {
      try {
        await app.assets.remove({ ...scope, id: assetId, actorId, requestId, forgetName: true });
      } catch (error) {
        // Arquivo que não existe mais: nada a apagar.
        if (!(error instanceof AssetError && error.code === 'ASSET_NOT_FOUND')) throw error;
      }
    },
  };
}

/**
 * SEG-13: executa o "esquecer" já autorizado. Cliente e conversa: o conteúdo das conversas e a memória delas. Documento,
 * módulo, empresa e inquilino: a memória do dono do pedido (o inquilino inteiro só com autorização explícita).
 */
export function sofiaForgetExecutor(app: EraseBackends & Pick<FastifyInstance, 'database'>): SofiaForgetExecutor {
  return async (input) => {
    const memory = app.aiMemory;
    if (!memory.getConfig().enabled) throw new SofiaForgetExecutionError('SOFIA_MEMORY_UNAVAILABLE', 503, 'A memória da Sofia está desligada neste servidor. Nada foi apagado.');

    if (input.scope === 'customer' || input.scope === 'conversation') {
      const target = input.scope === 'customer' ? input.customerId : input.conversationId;
      if (!input.companyId || !target) throw new SofiaForgetExecutionError('SOFIA_FORGET_TARGET_REQUIRED', 400, 'Informe a empresa e o cliente ou a conversa.');
      const scope = { tenantId: input.tenantId, companyId: input.companyId };
      const jobs = new PrivacyEraseJobs(app.database, conversationErasePorts(app));
      const result = await app.database.withTenantScope(scope, async (tx) => eraseConversations(tx, jobs, {
        scope,
        targets: input.scope === 'customer' ? await conversationsOfParty(tx, scope, target) : await conversationById(tx, scope, target),
        actorId: input.requestedBy ?? input.authorization?.userId ?? 'sofia-forget',
        requestId: null,
      }));
      // As tarefas de um "esquecer" anterior que ficou pela metade também contam: só responde concluído quando não falta nada.
      if ((await jobs.runWithoutRequest(scope)).failed > 0) {
        throw new SofiaForgetExecutionError('SOFIA_FORGET_INCOMPLETE', 503, 'As conversas já saíram do sistema, mas ainda falta apagar a memória ou um arquivo. O sistema tenta de novo sozinho; repita o pedido para tentar agora.');
      }
      return { erasedItems: result.messages + result.records };
    }

    const wholeTenant = input.scope === 'tenant' || (input.companyId === undefined && input.explicitAllowTenantWide === true);
    const owner = { tenantId: input.tenantId, ...(wholeTenant ? {} : { companyId: input.companyId ?? TENANT_WIDE_MEMORY }) };
    const modules = input.module && (input.scope === 'module' || input.scope === 'memory_document') ? [input.module] : MEMORY_MODULES;
    let erasedItems = 0;
    for (const module of modules) {
      erasedItems += await memory.deleteWhere(module, { ...owner, ...(input.scope === 'memory_document' && input.documentId ? { documentId: input.documentId } : {}) });
    }
    return { erasedItems };
  };
}
