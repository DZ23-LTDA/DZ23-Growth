import { sql } from 'drizzle-orm';

import { forgetMessageMemory, MEMORY_MODULES, messageOfMemoryId } from '../../ai/sofia/memory/forget-record-memory.js';
import { TENANT_WIDE_MEMORY } from '../../ai/memory/index.js';
import { AssetError } from '../../assets/index.js';
import { PrivacyEraseJobs } from '../../privacy/subject-requests/erase-jobs.js';
import { LegalHoldError, partiesOfMessage, underLegalHold } from '../../privacy/subject-requests/legal-hold-guard.js';
import { conversationById, conversationsOfParty, eraseConversations, partiesOfConversations } from '../../privacy/subject-requests/party-conversations.eraser.js';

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

/** R-SEG-19: com processo aberto, nada do que ele alcança é apagado. */
const legalHoldError = () => new LegalHoldError('Há processo aberto ligado a estes dados, então nada foi apagado. Encerre o processo no cadastro da pessoa (aba Privacidade) e repita o pedido.');

/** Empresas do inquilino (ou só a pedida) com algum processo aberto. */
async function companyWithLegalHold(database: FastifyInstance['database'], tenantId: string, companyId: string | undefined): Promise<boolean> {
  const companies = companyId !== undefined ? [companyId]
    : await database.withTenantCompanyScope({ tenantId }, async (tx) => (await tx.execute(sql`SELECT id::text AS id FROM public.companies WHERE tenant_id = ${tenantId}`)).rows.map((row) => String(row.id)));
  for (const id of companies) {
    if (await database.withTenantScope({ tenantId, companyId: id }, async (tx) => (await tx.execute(sql`
      SELECT 1 FROM public.privacy_legal_holds WHERE tenant_id = ${tenantId} AND company_id = ${id} AND released_at IS NULL LIMIT 1`)).rows.length > 0)) return true;
  }
  return false;
}

/**
 * Memória da empresa ou de um assunto inteiro: não dá para separar a parte que o processo alcança, então qualquer processo aberto a
 * segura. Um item só: o que não veio de conversa sai; o que veio segue a pessoa da mensagem ou, sem achar de quem é, a regra da empresa.
 */
async function memoryUnderLegalHold(database: FastifyInstance['database'], input: Parameters<SofiaForgetExecutor>[0], companyId: string | undefined): Promise<boolean> {
  if (input.scope === 'memory_document') {
    const messageId = messageOfMemoryId(input.documentId ?? '');
    if (messageId === null) return false;
    if (companyId !== undefined) {
      const scope = { tenantId: input.tenantId, companyId };
      const found = await database.withTenantScope(scope, async (tx) => {
        const partyIds = await partiesOfMessage(tx, scope, messageId);
        return partyIds.length === 0 ? null : underLegalHold(database, tx, scope, { partyIds });
      });
      if (found !== null) return found;
    }
  }
  return companyWithLegalHold(database, input.tenantId, companyId);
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
      const result = await app.database.withTenantScope(scope, async (tx) => {
        const targets = input.scope === 'customer' ? await conversationsOfParty(tx, scope, target) : await conversationById(tx, scope, target);
        if (input.scope === 'conversation') targets.partyIds = await partiesOfConversations(tx, scope, targets);
        if (await underLegalHold(app.database, tx, scope, { partyIds: targets.partyIds ?? [target] })) throw legalHoldError();
        return eraseConversations(tx, jobs, { scope, targets, actorId: input.requestedBy ?? input.authorization?.userId ?? 'sofia-forget', requestId: null });
      });
      // As tarefas de um "esquecer" anterior que ficou pela metade também contam: só responde concluído quando não falta nada.
      const round = await jobs.runWithoutRequest(scope);
      if ((round.held ?? 0) > 0) throw new LegalHoldError('Há um apagamento aguardando o fim de um processo aberto: a memória ou os arquivos que faltam continuam guardados. Encerre o processo no cadastro da pessoa (aba Privacidade) e o sistema termina sozinho.');
      if (round.failed > 0) {
        throw new SofiaForgetExecutionError('SOFIA_FORGET_INCOMPLETE', 503, 'As conversas já saíram do sistema, mas ainda falta apagar a memória ou um arquivo. O sistema tenta de novo sozinho; repita o pedido para tentar agora.');
      }
      return { erasedItems: result.messages + result.records };
    }

    const wholeTenant = input.scope === 'tenant' || (input.companyId === undefined && input.explicitAllowTenantWide === true);
    const owner = { tenantId: input.tenantId, ...(wholeTenant ? {} : { companyId: input.companyId ?? TENANT_WIDE_MEMORY }) };
    if (await memoryUnderLegalHold(app.database, input, wholeTenant ? undefined : input.companyId)) throw legalHoldError();
    const modules = input.module && (input.scope === 'module' || input.scope === 'memory_document') ? [input.module] : MEMORY_MODULES;
    let erasedItems = 0;
    for (const module of modules) {
      erasedItems += await memory.deleteWhere(module, { ...owner, ...(input.scope === 'memory_document' && input.documentId ? { documentId: input.documentId } : {}) });
    }
    return { erasedItems };
  };
}
