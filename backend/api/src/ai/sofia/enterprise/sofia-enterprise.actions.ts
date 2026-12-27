import { decideAccess } from '../../../access-control/access-policy.js';
import { workspaceAccessTarget } from '../../../access-control/require-access.js';
import { AuditWriteError, auditHook } from '../../../audit-trail/audit-writer.js';
import { auditedRecordWrites } from '../../../audit-trail/workspace-record-audit.js';
import { listVisibleTitles } from '../../../finance/finance-read-backend.js';
import { messageOfMemoryId } from '../memory/forget-record-memory.js';
import { knowledgeArticleText } from '../memory/knowledge-article-text.js';
import { requiredResources, sourceMark } from '../memory/sofia-memory-marks.js';
import { collectChannelContext, isPublishedArticle, isStaffRoute } from './sofia-channel-context.js';
import { SofiaReading } from './sofia-reading.js';

import type { FastifyRequest } from 'fastify';
import type { SofiaChannelRoute } from '../orchestrator/index.js';
import type { AuditSink } from '../../../audit-trail/audit-trail.service.js';
import type { AuditedRecordWrites } from '../../../audit-trail/workspace-record-audit.js';
import type { AccessResource, EffectiveAccess } from '../../../access-control/access.types.js';
import type { SofiaContextItem } from '../memory/sofia-memory.types.js';
import type { SofiaEnterpriseIntent } from './sofia-enterprise.types.js';
import type { ChannelContextEntry } from './sofia-channel-context.js';
import type { SofiaPreviousOwnerCheck } from './sofia-reading.js';
import type { WorkspaceRecordsRepository } from '../../../workspace-records/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../../../workspace-records/index.js';
import type { AiMemoryModule } from '../../memory/index.js';
import type { CommercialContextItem, CommercialContextKind, CommercialContextReaders } from '../../../commercial-context/commercial-context.js';
import type { FinanceReadBackend } from '../../../finance/finance-read-backend.js';
import type { TitleRow } from '../../../finance/ledger/ledger.types.js';

const maxWorkspaceRecords = 3;

/** F1-FIX3 item 7: id do ator nas decisões de acesso do contexto da Sofia. */
export const SOFIA_CONTEXT_ACTOR_ID = 'sofia-enterprise';

/**
 * F1-FIX3 item 7 (risco 2): o que a Sofia pode LER de registros para responder um cliente no canal
 * (WhatsApp etc.). Não há pessoa logada nesse caminho, então vale um acesso fixo de atendimento:
 * clientes, vendas, produtos, estoque, tarefas, agenda, conversas e a base da Sofia — só ver.
 * Nunca financeiro, contas, notas, documentos, contratos, relatórios, configurações nem usuários.
 * Passa pelo mesmo decideAccess das telas; recurso fora daqui fica fora do contexto.
 */
export const SOFIA_CONTEXT_ACCESS: EffectiveAccess = Object.freeze({
  profileId: 'sofia:context',
  profileName: 'Sofia (atendimento)',
  isOwner: false,
  grants: (['customers', 'sales', 'products', 'inventory', 'tasks', 'calendar', 'inbox', 'sofia'] as const)
    .map((resource) => Object.freeze({ resource, actions: ['view' as const], ownOnly: false })),
  scopes: Object.freeze({ bankAccountIds: [] as string[], costCenterIds: [] as string[] }),
}) as EffectiveAccess;

/**
 * F1-FIX14: no chat autenticado (/api/sofia/chat) o contexto é o acesso de atendimento da Sofia
 * CRUZADO com o perfil de quem pergunta: um recurso entra só se os dois o veem. Nunca vira dono e
 * nunca passa do acesso de atendimento. Concessão "só os seus" do perfil fica de fora (o contexto
 * é lido como a Sofia, não como a pessoa: falha fechada). Perfil malformado: nada.
 */
export function sofiaChatContextAccess(actorId: string, access: EffectiveAccess): EffectiveAccess {
  const grants = SOFIA_CONTEXT_ACCESS.grants.filter((grant) => actorSeesAll(actorId, access, grant.resource));
  return Object.freeze({
    profileId: `sofia:context:${typeof access?.profileId === 'string' ? access.profileId : 'desconhecido'}`,
    profileName: 'Sofia (atendimento ∩ perfil)',
    isOwner: false,
    grants: grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: [] as string[], costCenterIds: [] as string[] },
  }) as EffectiveAccess;
}

function actorSeesAll(actorId: string, access: EffectiveAccess, resource: AccessResource): boolean {
  if (typeof access !== 'object' || access === null) return false;
  if (!decideAccess(actorId, access, { resource, action: 'view' }).allowed) return false;
  if (access.isOwner === true) return true;
  return Array.isArray(access.grants) && access.grants.some((grant) => grant.resource === resource && grant.actions.includes('view') && grant.ownOnly !== true);
}

/**
 * F1-FIX14: recurso que cada módulo da memória da Sofia (Qdrant) guarda. Um módulo só é consultado
 * se o acesso VÊ todos os recursos dele. Módulo fora da tabela nunca é consultado.
 */
const MEMORY_MODULE_RESOURCES: Readonly<Partial<Record<AiMemoryModule, readonly AccessResource[]>>> = Object.freeze({
  support: ['sofia'],
  customers: ['customers'],
  products: ['products'],
  contracts: ['contracts'],
  financial: ['finance_receivables', 'finance_payables'],
  appointments: ['calendar'],
  documents: ['documents'],
});

export function allowedSofiaMemoryModules(access: EffectiveAccess): ReadonlySet<AiMemoryModule> {
  const allowed = new Set<AiMemoryModule>();
  for (const [module, resources] of Object.entries(MEMORY_MODULE_RESOURCES) as Array<[AiMemoryModule, readonly AccessResource[]]>) {
    if (resources.every((resource) => decideAccess(SOFIA_CONTEXT_ACTOR_ID, access, { resource, action: 'view' }).allowed)) allowed.add(module);
  }
  return allowed;
}

/** Acesso que vale para o contexto da Sofia numa rota; null ou erro → nenhum registro (falha fechada). */
export type SofiaContextAccessPort = (route: SofiaChannelRoute) => Promise<EffectiveAccess | null>;
const redactedKeyPattern = /(token|secret|password|senha|hash|authorization|cookie|api[_-]?key|private[_-]?key)/iu;

type SofiaActionsLogger = {
  info?(payload: Record<string, unknown>, message: string): void;
  warn(payload: Record<string, unknown>, message: string): void;
};

/**
 * F2-I2: fonte do contexto por intenção. Clientes, produtos, oportunidades e contratos vêm do domínio
 * novo (`{ commercial }`: parties, catálogo, funil, contratos recorrentes), nunca de `workspace_records`;
 * o resto (tarefas, agenda, financeiro, documentos…) continua nos registros de workspace.
 */
type ContextSource = { commercial: CommercialContextKind } | { workspace: WorkspaceRecordResource } | { financeLedger: true };
const customers: ContextSource = { commercial: 'customers' };
/**
 * F3-C4: títulos do financeiro vêm do RAZÃO (`fin_installments`/`fin_documents`), com a visibilidade da
 * API de títulos (B5) para o acesso do contexto — nunca do JSON antigo de workspace_records. O acesso de
 * atendimento da Sofia não vê financeiro: nos canais, nada entra (falha fechada).
 */
const financeTitles: ContextSource = { financeLedger: true };
const products: ContextSource = { commercial: 'products' };
const opportunities: ContextSource = { commercial: 'opportunities' };
const contracts: ContextSource = { commercial: 'contracts' };
const workspace = (resource: WorkspaceRecordResource): ContextSource => ({ workspace: resource });

const resourcesByIntent: Readonly<Record<SofiaEnterpriseIntent, ContextSource[]>> = {
  sales: [products, opportunities, customers],
  support: [workspace('tasks'), customers, workspace('knowledge')],
  billing: [financeTitles, contracts],
  scheduling: [workspace('calendar'), customers],
  contract: [contracts, workspace('documents')],
  finance: [financeTitles, workspace('reports')],
  document: [workspace('documents'), contracts],
  operations: (['modules', 'automations', 'whatsapp', 'agents', 'companies', 'users', 'inventory'] as const).map(workspace),
  human_handoff: [customers, workspace('tasks')],
  unknown: [customers, products, workspace('knowledge')],
};

const memoryModuleByCommercialKind: Readonly<Record<CommercialContextKind, AiMemoryModule>> = {
  customers: 'customers',
  products: 'products',
  opportunities: 'customers',
  contracts: 'contracts',
};

const memoryModuleByResource: Partial<Record<WorkspaceRecordResource, AiMemoryModule>> = {
  calendar: 'appointments',
  documents: 'documents',
  tasks: 'support',
  knowledge: 'support',
  reports: 'support',
  modules: 'support',
  automations: 'support',
  whatsapp: 'support',
  agents: 'support',
  companies: 'customers',
  users: 'customers',
  inventory: 'products',
};

export type SofiaEnterpriseActionContextInput = {
  route: SofiaChannelRoute;
  intent: SofiaEnterpriseIntent;
  query: string;
  /** Contato que o canal autenticou (número do aviso assinado); ausente: só o público. */
  contactWaId?: string;
};

export type SofiaEnterpriseHandoffTaskInput = {
  route: SofiaChannelRoute;
  messageId: string;
  contactWaId: string;
  contactName?: string;
  intent: SofiaEnterpriseIntent;
  reason: string;
  messageText?: string;
};

export type SofiaEnterpriseSalesFollowUpInput = {
  route: SofiaChannelRoute;
  messageId: string;
  contactWaId: string;
  contactName?: string;
  messageText: string;
  replyText: string;
};

export type SofiaEnterpriseInboxSyncInput = {
  route: SofiaChannelRoute;
  messageId: string;
  contactWaId: string;
  contactName?: string;
  direction: 'in' | 'out';
  body: string;
  messageType?: string;
  media?: {
    url?: string;
    mimeType?: string;
    filename?: string;
    caption?: string;
    voice?: boolean;
  };
};

export class SofiaEnterpriseActionsService {
  /** SEG-13: tudo o que a Sofia lê de conversa, tarefa, cadastro e memória passa por aqui; `workspaceRecords` fica para gravar. */
  private readonly reading: SofiaReading;

  constructor(
    private readonly workspaceRecords?: WorkspaceRecordsRepository,
    private readonly logger?: SofiaActionsLogger,
    private readonly contextAccess?: SofiaContextAccessPort,
    /** F1-FIX5 item 2.7: trilha de auditoria (lida na hora da escrita; o plugin pode vir depois). */
    private readonly auditSink?: () => AuditSink | undefined,
    /** F2-I2: leitores do domínio novo (pessoas, catálogo, funil, contratos). Sem eles, nada comercial no contexto. */
    private readonly commercial?: CommercialContextReaders,
    /** F3-C4: razão do financeiro (títulos). Sem ele, nada do financeiro no contexto. */
    private readonly finance?: FinanceReadBackend<unknown>,
    /** SEG-13: a mensagem é de quem tinha o número antes de ele mudar de dono? */
    fromPreviousOwner?: SofiaPreviousOwnerCheck,
  ) {
    this.reading = new SofiaReading(workspaceRecords, commercial, fromPreviousOwner);
  }

  /**
   * F1-FIX5 item 2.7: escritas da Sofia gravam `record.*` na trilha, na transação da escrita, como
   * ator "agent" e no escopo da rota. Sem requisição de usuário: o evento traz ator e escopo.
   */
  private writes(route: SofiaChannelRoute, records: WorkspaceRecordsRepository): AuditedRecordWrites {
    const scope = { tenantId: route.tenantId, companyId: route.companyId ?? '' };
    const systemRequest = { id: `sofia:${route.id}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
    return auditedRecordWrites(records, auditHook(systemRequest, this.auditSink?.()), {
      actorKind: 'agent',
      actorId: SOFIA_CONTEXT_ACTOR_ID,
      scope,
    });
  }

  /**
   * F1-FIX14: módulos da memória que o contexto desta rota pode consultar (mesmo acesso dos
   * registros). Sem acesso definido, ou com erro ao obtê-lo: nenhum (falha fechada).
   */
  async allowedMemoryModules(route: SofiaChannelRoute): Promise<ReadonlySet<AiMemoryModule>> {
    if (!this.contextAccess) return new Set();
    try {
      const access = await this.contextAccess(route);
      const allowed = access ? allowedSofiaMemoryModules(access) : new Set<AiMemoryModule>();
      // SEG-13: sem pessoa logada, só o módulo onde fica a base de conhecimento.
      return isStaffRoute(route) ? allowed : new Set([...allowed].filter((module) => module === 'support'));
    } catch {
      return new Set();
    }
  }

  /**
   * SEG-13: item da memória como ele pode entrar no contexto, ou nada. O índice só acha; quem decide é o
   * registro e o acesso de agora.
   *
   * Artigo da base: o texto de hoje, do banco (excluído não entra; no canal, só publicado). No canal, nada
   * além de artigo: o que a Sofia aprendeu com um contato não vai para outro. Na equipe: conversa interna só
   * volta para a própria pessoa, e toda conversa exige que o leitor veja, agora, as fontes que ela usou.
   * O que veio de quem tinha o número antes de ele mudar de dono também fica fora, na mensagem dele e no que a equipe conversou sobre ela.
   * Sem dono, sem marca ou sem como conferir (inclusive o que foi gravado antes das marcas): fora.
   */
  async currentMemoryItem(route: SofiaChannelRoute, found: SofiaContextItem): Promise<SofiaContextItem | undefined> {
    const { documentKey, ...item } = found;
    try {
      if (item.metadata?.origin === 'workspace-knowledge-base') return await this.currentArticle(route, item);
      if (!isStaffRoute(route) || !this.contextAccess) return undefined;
      const { audience, ownerActorId } = item.metadata ?? {};
      if (audience !== 'customer' && !(audience === 'staff' && route.actorId && ownerActorId === route.actorId)) return undefined;
      const resources = requiredResources(item.metadata);
      if (!resources || !route.companyId) return undefined;
      const scope = { tenantId: route.tenantId, companyId: route.companyId };
      let current = item;
      if (audience === 'customer') {
        const messageId = messageOfMemoryId(documentKey ?? '');
        if (messageId === null || !await this.reading.isCurrentMessage(scope, messageId)) return undefined;
        current = { ...item, metadata: { ...item.metadata, sources: sourceMark([{ kind: 'message', id: messageId }]) } };
      } else if (!await this.reading.isCurrentMemory(scope, item.metadata, resources)) return undefined;
      const access = await this.contextAccess(route);
      if (!access) return undefined;
      return resources.every((resource) => decideAccess(SOFIA_CONTEXT_ACTOR_ID, access, { resource: resource as AccessResource, action: 'view' }).allowed) ? current : undefined;
    } catch {
      return undefined;
    }
  }

  private async currentArticle(route: SofiaChannelRoute, item: SofiaContextItem): Promise<SofiaContextItem | undefined> {
    const id = item.metadata.articleId;
    if (!this.workspaceRecords || !route.companyId || typeof id !== 'string') return undefined;
    const article = await this.reading.get({ tenantId: route.tenantId, companyId: route.companyId, resource: 'knowledge', id });
    if (!article || !(isStaffRoute(route) || isPublishedArticle(article))) return undefined;
    return { ...item, content: knowledgeArticleText(article), metadata: { origin: 'workspace-knowledge-base', articleId: id, requires: 'sofia' } };
  }

  async collectContext(input: SofiaEnterpriseActionContextInput): Promise<SofiaContextItem[]> {
    if ((!this.workspaceRecords && !this.commercial && !this.finance) || !input.route.companyId || !this.contextAccess) {
      return [];
    }
    let access: EffectiveAccess | null;
    try {
      access = await this.contextAccess(input.route);
    } catch {
      return [];
    }
    if (!access) return [];

    const query = input.query.trim();
    if (!isStaffRoute(input.route)) {
      const entries = await collectChannelContext({
        route: { ...input.route, companyId: input.route.companyId }, intent: input.intent, query, access, actorId: SOFIA_CONTEXT_ACTOR_ID,
        contactId: input.contactWaId, reading: this.reading,
      });
      return entries.slice(0, 6).map((entry) => toChannelContextItem(input.route, entry));
    }
    const resources = resourcesByIntent[input.intent] ?? resourcesByIntent.unknown;
    const items: SofiaContextItem[] = [];

    for (const source of resources) {
      if ('financeLedger' in source) {
        const finance = this.finance;
        if (!finance) continue;
        const scope = { tenantId: input.route.tenantId, companyId: input.route.companyId };
        try {
          const rows = await finance.transaction(scope, (tx) => listVisibleTitles(finance, tx, scope, {
            actorId: SOFIA_CONTEXT_ACTOR_ID, access, filter: query ? { q: query.slice(0, 200) } : {}, limit: maxWorkspaceRecords,
          }));
          for (const row of rows) items.push(toFinanceContextItem(input.route, row));
        } catch (error) {
          // F3-FIX5: sem o financeiro no contexto, mas com aviso (código e tipo; sem texto, cliente nem ids crus).
          const code = (error as { code?: unknown } | null)?.code;
          this.logger?.warn({
            event: 'sofia_finance_context_failed',
            provider: input.route.provider,
            tenantId: maskOperationalId(input.route.tenantId),
            companyId: maskOperationalId(input.route.companyId),
            errorCode: typeof code === 'string' && /^[A-Z0-9_]{2,80}$/u.test(code) ? code : 'UNKNOWN_ERROR',
            errorType: error instanceof Error ? error.name : typeof error,
          }, 'Sofia could not read the finance ledger for context.');
          continue;
        }
        continue;
      }
      if ('commercial' in source) {
        if (!this.commercial) continue;
        const found = await this.reading.searchCommercial({
          scope: { tenantId: input.route.tenantId, companyId: input.route.companyId },
          actorId: SOFIA_CONTEXT_ACTOR_ID, access, kinds: [source.commercial], query, limit: maxWorkspaceRecords,
        });
        for (const item of found.slice(0, maxWorkspaceRecords)) items.push(toCommercialContextItem(input.route, item));
        continue;
      }
      const resource = source.workspace;
      if (!this.workspaceRecords) continue;
      try {
        const result = await this.reading.list({
          tenantId: input.route.tenantId,
          companyId: input.route.companyId,
          resource,
          ...(query ? { q: query } : {}),
          page: 1,
          pageSize: maxWorkspaceRecords,
        });

        // F1-FIX3 item 7: só o que o acesso da Sofia pode ver (mesma decisão das telas).
        // SEG-13: conversa ou tarefa que nasceu no chat interno de um colega não entra.
        const visible = result.items.filter((record) => decideAccess(SOFIA_CONTEXT_ACTOR_ID, access, workspaceAccessTarget(resource, record, 'view')).allowed && !isColleagueChat(input.route, record));
        for (const record of visible.slice(0, maxWorkspaceRecords)) {
          items.push(toContextItem(input.route, resource, record));
        }
      } catch {
        continue;
      }
    }

    return items.slice(0, 6);
  }

  async createHumanHandoffTask(input: SofiaEnterpriseHandoffTaskInput): Promise<WorkspaceRecordData | undefined> {
    if (!this.workspaceRecords || !input.route.companyId) {
      return undefined;
    }

    const records = this.workspaceRecords;
    const companyId = input.route.companyId;
    const create = () => this.writes(input.route, records).create({
        tenantId: input.route.tenantId,
        companyId,
        resource: 'tasks',
        actorId: 'sofia-enterprise',
        data: {
          type: 'sofia_human_handoff',
          // F1-FIX6 item 7: sem nome, o título não leva o número do cliente (vai para a trilha).
          title: `Atendimento Sofia - ${contactLabel(input.contactName)}`,
          status: 'open',
          priority: priorityForReason(input.reason),
          source: 'sofia',
          provider: input.route.provider,
          channelKey: input.route.channelKey,
          contactWaId: input.contactWaId,
          ...(input.contactName ? { contactName: input.contactName } : {}),
          messageId: input.messageId,
          intent: input.intent,
          reason: input.reason,
          // SEG-13: a tarefa é da equipe toda; o texto da conversa interna fica com a própria pessoa.
          ...(isStaffRoute(input.route)
            ? { ...(input.route.actorId ? { requestedBy: input.route.actorId } : {}) }
            : { ...(input.messageText ? { summary: redactText(input.messageText).slice(0, 500) } : {}) }),
          createdByAgent: 'sofia',
        },
      });

    try {
      return await create();
    } catch (error) {
      // F1-FIX6 item 9: a tarefa de atendimento humano não pode sumir sem aviso. Falha da trilha
      // (passageira, nada foi gravado) ganha UMA nova tentativa; se persistir, fica no log.
      const retry = error instanceof AuditWriteError;
      this.logTaskWriteFailed('sofia_human_handoff', input.route, error, retry);
      if (!retry) return undefined;
      try {
        return await create();
      } catch (secondError) {
        this.logTaskWriteFailed('sofia_human_handoff', input.route, secondError, false);
        return undefined;
      }
    }
  }

  /** F1-FIX6 item 9: falha ao gravar tarefa da Sofia, com código e tipo do erro (sem conteúdo nem número). */
  private logTaskWriteFailed(taskType: string, route: SofiaChannelRoute, error: unknown, retrying: boolean): void {
    const code = typeof (error as { code?: unknown } | null)?.code === 'string' ? (error as { code: string }).code : undefined;
    this.logger?.warn({
      event: 'sofia_task_write_failed',
      taskType,
      provider: route.provider,
      tenantId: maskOperationalId(route.tenantId),
      companyId: maskOperationalId(route.companyId),
      errorCode: code ?? 'UNKNOWN_ERROR',
      errorType: error instanceof Error ? error.name : typeof error,
      retrying,
    }, 'Sofia could not save the task.');
  }

  async createSalesFollowUpTask(input: SofiaEnterpriseSalesFollowUpInput): Promise<WorkspaceRecordData | undefined> {
    if (!this.workspaceRecords || !input.route.companyId) {
      return undefined;
    }

    try {
      const existing = await this.reading.list({
        tenantId: input.route.tenantId,
        companyId: input.route.companyId,
        resource: 'tasks',
        q: input.messageId,
        page: 1,
        pageSize: 1,
      });
      if (existing.items.some((item) => item.sofiaMessageId === input.messageId && item.type === 'sofia_sales_follow_up')) {
        return existing.items[0];
      }

      return await this.writes(input.route, this.workspaceRecords).create({
        tenantId: input.route.tenantId,
        companyId: input.route.companyId,
        resource: 'tasks',
        actorId: 'sofia-enterprise',
        data: {
          type: 'sofia_sales_follow_up',
          title: `Follow-up comercial Sofia - ${contactLabel(input.contactName)}`,
          status: 'open',
          priority: 'normal',
          source: 'sofia',
          provider: input.route.provider,
          channelKey: input.route.channelKey,
          contactWaId: input.contactWaId,
          ...(input.contactName ? { contactName: input.contactName } : {}),
          sofiaMessageId: input.messageId,
          intent: 'sales',
          nextAction: 'review_and_follow_up',
          // SEG-13: a tarefa é lida por quem vê tarefas; o texto da conversa interna fica com a própria pessoa.
          ...(isStaffRoute(input.route)
            ? { ...(input.route.actorId ? { requestedBy: input.route.actorId } : {}) }
            : { customerSummary: redactText(input.messageText).slice(0, 500), sofiaSummary: redactText(input.replyText).slice(0, 500) }),
          createdByAgent: 'sofia',
        },
      });
    } catch (error) {
      this.logTaskWriteFailed('sofia_sales_follow_up', input.route, error, false);
      return undefined;
    }
  }

  async syncInboxThread(input: SofiaEnterpriseInboxSyncInput): Promise<WorkspaceRecordData | undefined> {
    // SEG-13: as conversas da empresa são com clientes; a de uma pessoa da equipe com a Sofia é só dela.
    if (isStaffRoute(input.route)) return undefined;
    if (!this.workspaceRecords || !input.route.companyId) {
      this.logger?.warn({
        event: 'sofia_inbox_sync_skipped',
        reasonCode: !this.workspaceRecords ? 'WORKSPACE_RECORDS_UNAVAILABLE' : 'SOFIA_ROUTE_COMPANY_REQUIRED',
        provider: input.route.provider,
        channelKey: maskOperationalId(input.route.channelKey),
        tenantId: maskOperationalId(input.route.tenantId),
        companyId: maskOperationalId(input.route.companyId),
        contactWaId: maskOperationalId(input.contactWaId),
        messageId: maskOperationalId(input.messageId),
        direction: input.direction,
      }, 'Sofia could not sync the WhatsApp inbox thread.');
      return undefined;
    }

    const canonicalContactWaId = canonicalWhatsAppId(input.contactWaId);
    const message = toInboxMessage(input);
    const now = new Date().toISOString();

    try {
      const existing = await this.reading.list({
        tenantId: input.route.tenantId,
        companyId: input.route.companyId,
        resource: 'whatsapp',
        q: canonicalContactWaId,
        page: 1,
        pageSize: 20,
      });
      const thread = existing.items.find((item) => item.recordType === 'inbox_thread'
        && Array.isArray(item.tags)
        && item.tags.some((tag) => typeof tag === 'string'
          && tag.startsWith('wa:')
          && canonicalWhatsAppId(tag.slice(3)) === canonicalContactWaId));

      if (thread?.id && typeof thread.id === 'string') {
        const currentMessages = Array.isArray(thread.messages) ? thread.messages as WorkspaceRecordData[] : [];
        const currentTags = Array.isArray(thread.tags)
          ? thread.tags.filter((tag): tag is string => typeof tag === 'string')
          : [];
        if (currentMessages.some((item) => item.id === input.messageId)) {
          this.logInboxSync(input, 'deduped', thread.id);
          return thread;
        }

        const updated = await this.writes(input.route, this.workspaceRecords).update({
          tenantId: input.route.tenantId,
          companyId: input.route.companyId,
          resource: 'whatsapp',
          id: thread.id,
          actorId: 'sofia-enterprise',
          data: {
            messages: [...currentMessages, message],
            unread: input.direction === 'in' ? true : Boolean(thread.unread),
            status: thread.status === 'Resolvida' ? 'Aberta' : thread.status,
            assignee: input.direction === 'out' ? 'Sofia' : thread.assignee,
            updatedAt: now,
            contactWaId: canonicalContactWaId,
            tags: [`wa:${canonicalContactWaId}`, ...currentTags.filter((tag) => !tag.startsWith('wa:'))],
          },
        });
        this.logInboxSync(input, 'updated', thread.id);
        return updated;
      }

      const created = await this.writes(input.route, this.workspaceRecords).create({
        tenantId: input.route.tenantId,
        companyId: input.route.companyId,
        resource: 'whatsapp',
        actorId: 'sofia-enterprise',
        data: {
          recordType: 'inbox_thread',
          customer: input.contactName ?? canonicalContactWaId,
          channel: 'WhatsApp',
          priority: 'Média',
          status: input.direction === 'out' ? 'Em atendimento' : 'Aberta',
          assignee: input.direction === 'out' ? 'Sofia' : null,
          tags: [
            `wa:${canonicalContactWaId}`,
            `provider:${input.route.provider}`,
            `channel:${input.route.channelKey}`,
            'sofia',
          ],
          unread: input.direction === 'in',
          slaDueAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          createdAt: now,
          updatedAt: now,
          messages: [message],
          notes: [],
          provider: input.route.provider,
          channelKey: input.route.channelKey,
          project: input.route.project,
          contactWaId: canonicalContactWaId,
          ...(input.contactName ? { contactName: input.contactName } : {}),
        },
      });
      this.logInboxSync(input, 'created', typeof created.id === 'string' ? created.id : undefined);
      return created;
    } catch (error) {
      this.logger?.warn({
        event: 'sofia_inbox_sync_failed',
        provider: input.route.provider,
        channelKey: maskOperationalId(input.route.channelKey),
        tenantId: maskOperationalId(input.route.tenantId),
        companyId: maskOperationalId(input.route.companyId),
        contactWaId: maskOperationalId(input.contactWaId),
        messageId: maskOperationalId(input.messageId),
        direction: input.direction,
        errorCode: error instanceof Error ? error.name : 'UNKNOWN_ERROR',
      }, 'Sofia could not sync the WhatsApp inbox thread.');
      return undefined;
    }
  }

  private logInboxSync(input: SofiaEnterpriseInboxSyncInput, outcome: 'created' | 'updated' | 'deduped', threadId?: string): void {
    this.logger?.info?.({
      event: 'sofia_inbox_sync_completed',
      outcome,
      provider: input.route.provider,
      channelKey: maskOperationalId(input.route.channelKey),
      tenantId: maskOperationalId(input.route.tenantId),
      companyId: maskOperationalId(input.route.companyId),
      contactWaId: maskOperationalId(input.contactWaId),
      messageId: maskOperationalId(input.messageId),
      ...(threadId ? { threadId: maskOperationalId(threadId) } : {}),
      direction: input.direction,
    }, 'Sofia synced the WhatsApp inbox thread.');
  }
}

/** SEG-13: registro criado pelo chat interno de outra pessoa (o contato dele é quem conversou). */
function isColleagueChat(route: SofiaChannelRoute, record: WorkspaceRecordData): boolean {
  if (record.provider !== 'web_chat') return false;
  return !route.actorId || typeof record.contactWaId !== 'string' || canonicalWhatsAppId(record.contactWaId) !== canonicalWhatsAppId(route.actorId);
}

/** F1-FIX6 item 7: nome do contato para o título; sem nome, nunca o número. */
function contactLabel(contactName: string | undefined): string {
  const name = contactName?.trim();
  return name ? name : 'cliente sem nome';
}

function canonicalWhatsAppId(value: string): string {
  const trimmed = value.trim();
  const [user, domain] = trimmed.split('@', 2);
  if (domain && domain.toLowerCase() !== 's.whatsapp.net') return trimmed.toLowerCase();
  const digits = user?.replace(/\D/gu, '');
  return digits && digits.length >= 8 ? digits : trimmed.toLowerCase();
}

function maskOperationalId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length <= 8) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 4)}***${value.slice(-4)}`;
}

function toInboxMessage(input: SofiaEnterpriseInboxSyncInput): WorkspaceRecordData {
  return {
    id: input.messageId,
    author: input.direction === 'in' ? 'customer' : 'agent',
    body: redactText(input.body || `[${input.messageType ?? 'message'}]`).slice(0, 4000),
    at: new Date().toISOString(),
    source: 'sofia',
    direction: input.direction,
    messageType: input.messageType ?? 'text',
    ...(input.media && Object.values(input.media).some((value) => value !== undefined)
      ? { media: input.media }
      : {}),
  };
}

/** F2-I2: item do domínio novo no contexto (resumo sem documento nem dado sensível). */
function toCommercialContextItem(route: SofiaChannelRoute, item: CommercialContextItem): SofiaContextItem {
  return {
    content: `Cadastro ${item.kind}: ${JSON.stringify(redactRecord({ label: item.label, ...item.summary })).slice(0, 700)}`,
    score: 0.74,
    source: {
      type: 'ai-memory',
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      module: memoryModuleByCommercialKind[item.kind],
      scope: 'company',
      memoryDocumentId: `${item.kind}:${item.id}`,
    },
    metadata: {
      origin: 'commercial-domain',
      resource: item.kind,
      requires: item.kind === 'opportunities' ? 'sales' : item.kind,
    },
  };
}

/** SEG-13: item do contexto de canal, no mesmo formato dos demais. */
function toChannelContextItem(route: SofiaChannelRoute, entry: ChannelContextEntry): SofiaContextItem {
  return entry.kind === 'workspace'
    ? toContextItem(route, entry.resource, { ...entry.summary, id: entry.id } as WorkspaceRecordData)
    : toCommercialContextItem(route, { kind: entry.kind, id: entry.id, label: String(entry.summary.label), summary: entry.summary });
}

/** F3-C4: parcela de título do razão no contexto (resumo, sem documento da pessoa nem dado bancário). */
function toFinanceContextItem(route: SofiaChannelRoute, row: TitleRow): SofiaContextItem {
  const summary = {
    titulo: row.description, numero: row.documentNumber, direcao: row.direction === 'pagar' ? 'a pagar' : 'a receber', pessoa: row.partyName,
    parcela: `${row.number}/${row.installmentsCount}`, vencimento: row.dueDate, valorCentavos: row.amountCents, emAbertoCentavos: row.openCents,
    situacao: row.overdue ? 'vencida' : row.status,
  };
  return {
    content: `Título ${summary.direcao}: ${JSON.stringify(redactRecord(summary)).slice(0, 700)}`,
    score: 0.74,
    source: {
      type: 'ai-memory',
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      module: 'financial',
      scope: 'company',
      memoryDocumentId: `finance:installment:${row.installmentId}`,
    },
    metadata: {
      origin: 'finance-ledger',
      resource: 'fin_installments',
      requires: row.direction === 'pagar' ? 'finance_payables' : 'finance_receivables',
    },
  };
}

function toContextItem(route: SofiaChannelRoute, resource: WorkspaceRecordResource, record: WorkspaceRecordData): SofiaContextItem {
  const id = typeof record.id === 'string' ? record.id : 'unknown';

  return {
    content: `Workspace ${resource}: ${summarizeRecord(record)}`,
    score: 0.74,
    source: {
      type: 'ai-memory',
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      module: memoryModuleByResource[resource] ?? 'support',
      scope: 'company',
      memoryDocumentId: `workspace:${resource}:${id}`,
    },
    metadata: {
      origin: 'workspace-records',
      resource,
      requires: workspaceAccessTarget(resource, record, 'view').resource,
      // Conversa e tarefa aberta pela Sofia trazem o texto que o cliente escreveu.
      ...(resource === 'whatsapp' || (resource === 'tasks' && record.createdByAgent === 'sofia') ? { customerText: true } : {}),
      // De onde veio, para a lembrança desta conversa seguir o dono do número.
      ...(resource === 'whatsapp' || resource === 'tasks' ? { sources: sourceMark([{ kind: resource, id }]) } : {}),
    },
  };
}

function summarizeRecord(record: WorkspaceRecordData): string {
  return JSON.stringify(redactRecord(record)).slice(0, 700);
}

function redactRecord(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactRecord);
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
    key,
    redactedKeyPattern.test(key) ? '[redacted]' : redactRecord(entry),
  ]));
}

function priorityForReason(reason: string): 'normal' | 'high' {
  return reason === 'sensitive_intent' || reason === 'requested_human' ? 'high' : 'normal';
}

function redactText(value: string): string {
  return value
    .replace(/(token|secret|password|senha|hash|authorization|cookie|api[_-]?key)\s*[:=]\s*\S+/giu, '$1=[redacted]')
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]');
}
