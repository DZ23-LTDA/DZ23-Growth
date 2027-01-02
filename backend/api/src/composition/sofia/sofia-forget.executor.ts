import { sql } from 'drizzle-orm';

import { eraseInEveryModule, forgetMessageMemory, MEMORY_MODULES, messageOfMemoryId } from '../../ai/sofia/memory/forget-record-memory.js';
import { TENANT_WIDE_MEMORY } from '../../ai/memory/index.js';
import { AssetError } from '../../assets/index.js';
import { withoutLock } from '../../database/index.js';
import { PrivacyEraseJobs } from '../../privacy/subject-requests/erase-jobs.js';
import { LegalHoldError, companyHasLegalHold, underLegalHold } from '../../privacy/subject-requests/legal-hold-guard.js';
import { holdReached, keepLegalHolds, lockLegalHolds, reachItems } from '../../privacy/subject-requests/legal-hold-reach.js';
import { eraseConversations } from '../../privacy/subject-requests/party-conversations.eraser.js';
import { conversationById, conversationsOfParty } from '../../privacy/subject-requests/party-conversations.finder.js';

import type { FastifyInstance } from 'fastify';
import type { SofiaForgetExecutor } from '../../ai/sofia/index.js';
import type { WhileLocked } from '../../database/index.js';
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

/**
 * Apaga a memória se nenhum processo aberto a segura. A da empresa ou de um assunto inteiro: não dá para separar a parte que o processo
 * alcança, então qualquer um a segura. Um item só: o que não veio de conversa sai; o que veio segue a pessoa da mensagem ou, sem achar de
 * quem é, a regra da empresa. No inquilino inteiro, confere todas. Quem for registrar um processo
 * em qualquer empresa conferida espera o apagamento acabar.
 */
async function eraseMemoryUnlessHeld<T>(database: FastifyInstance['database'], input: Parameters<SofiaForgetExecutor>[0], companyId: string | undefined, erase: (whileLocked: WhileLocked) => Promise<T>): Promise<T> {
  const messageId = input.scope === 'memory_document' ? messageOfMemoryId(input.documentId ?? '') : undefined;
  if (messageId === null) return erase(withoutLock);
  if (companyId === undefined) {
    return database.withTenantScopeThen({ tenantId: input.tenantId }, async (tx, hold) => {
      const companies = (await tx.execute(sql`SELECT id::text AS id FROM public.companies WHERE tenant_id = ${input.tenantId} ORDER BY id`)).rows.map((row) => ({ tenantId: input.tenantId, companyId: String(row.id) }));
      for (const scope of companies) await lockLegalHolds(tx, scope);
      for (const scope of companies) if (await database.withTenantScope(scope, (own) => companyHasLegalHold(own, scope))) throw legalHoldError();
      for (const scope of companies) await keepLegalHolds(hold, scope);
    }, (_checked, whileLocked) => erase(whileLocked));
  }
  const scope = { tenantId: input.tenantId, companyId };
  return database.withTenantScopeThen(scope, async (tx, hold) => {
    const { people, held } = await holdReached(tx, scope, messageId === undefined ? [] : [{ id: messageId, messageIds: [messageId] }]);
    if (held || (people.length === 0 && await companyHasLegalHold(tx, scope))) throw legalHoldError();
    await keepLegalHolds(hold, scope);
  }, (_checked, whileLocked) => erase(whileLocked));
}

type EraseBackends = Pick<FastifyInstance, 'aiMemory' | 'assets'>;

/** SEG-13: onde ficam a memória da Sofia e os arquivos das conversas, para o pedido do titular e para o "esquecer". */
export function conversationErasePorts(app: EraseBackends): ConversationErasePorts {
  return {
    memoryEnabled: () => app.aiMemory.getConfig().enabled,
    async forgetMemory({ scope, messageIds, customerId, whileLocked }) {
      if (!app.aiMemory.getConfig().enabled) return false;
      await forgetMessageMemory(app.aiMemory, scope.tenantId, messageIds, undefined, whileLocked);
      if (customerId !== undefined) await eraseInEveryModule([(module) => app.aiMemory.deleteWhere(module, { ...scope, metadata: { customerId } })], whileLocked);
      return true;
    },
    async removeFile({ scope, assetId, actorId, requestId, whileLocked }) {
      try {
        await app.assets.remove({ ...scope, id: assetId, actorId, requestId, forgetName: true, whileLocked });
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
        let targets;
        if (input.scope === 'customer') {
          if (await underLegalHold(tx, scope, { partyIds: [target] })) throw legalHoldError();
          targets = await conversationsOfParty(tx, scope, target);
        } else {
          targets = await conversationById(tx, scope, target);
          const { people, held } = await holdReached(tx, scope, await reachItems(tx, scope, targets));
          if (held) throw legalHoldError();
          targets.partyIds = people;
        }
        return eraseConversations(tx, jobs, { scope, targets, actorId: input.requestedBy ?? input.authorization?.userId ?? 'sofia-forget', requestId: null });
      });
      // As tarefas de um "esquecer" anterior que ficou pela metade também contam: só responde concluído quando não falta nada.
      const round = await jobs.runWithoutRequest(scope);
      if ((round.held ?? 0) > 0) throw new LegalHoldError('Há um apagamento aguardando o fim de um processo aberto: a memória ou os arquivos que faltam continuam guardados. Encerre o processo no cadastro da pessoa (aba Privacidade) e o sistema termina sozinho.');
      if (round.failed + (round.running ?? 0) + (round.waiting ?? 0) > 0) {
        throw new SofiaForgetExecutionError('SOFIA_FORGET_INCOMPLETE', 503, 'As conversas já saíram do sistema, mas ainda falta apagar uma parte das mensagens, a memória ou um arquivo. O sistema termina sozinho; repita o pedido para tentar agora.');
      }
      return { erasedItems: result.messages + result.records, ...(result.doubtful > 0 ? { doubtfulItems: result.doubtful } : {}) };
    }

    const wholeTenant = input.scope === 'tenant' || (input.companyId === undefined && input.explicitAllowTenantWide === true);
    const owner = { tenantId: input.tenantId, ...(wholeTenant ? {} : { companyId: input.companyId ?? TENANT_WIDE_MEMORY }) };
    const modules = input.module && (input.scope === 'module' || input.scope === 'memory_document') ? [input.module] : MEMORY_MODULES;
    return eraseMemoryUnlessHeld(app.database, input, wholeTenant ? undefined : input.companyId, async (whileLocked) => {
      let erasedItems = 0;
      for (const module of modules) {
        erasedItems += await whileLocked(() => memory.deleteWhere(module, { ...owner, ...(input.scope === 'memory_document' && input.documentId ? { documentId: input.documentId } : {}) }));
      }
      return { erasedItems };
    });
  };
}
