import { decideAccess } from '../../../access-control/access-policy.js';
import { workspaceAccessTarget } from '../../../access-control/require-access.js';
import { findCustomerByChannelPhone } from '../../../commercial-context/channel-customer.js';
import { searchCommercialContext } from '../../../commercial-context/commercial-context.js';

import type { EffectiveAccess } from '../../../access-control/access.types.js';
import type { CommercialContextReaders } from '../../../commercial-context/commercial-context.js';
import type { WorkspaceRecordData, WorkspaceRecordResource, WorkspaceRecordsRepository } from '../../../workspace-records/index.js';
import type { SofiaChannelRoute } from '../orchestrator/index.js';
import type { SofiaEnterpriseIntent } from './sofia-enterprise.types.js';

/**
 * SEG-13: contexto da Sofia num canal SEM pessoa logada (WhatsApp, API pública).
 *
 * Entra só o que a empresa mostra a qualquer um — item à venda e preço, artigo publicado da base,
 * disponibilidade sem quantidade — e o que é do próprio contato: o cadastro e a conversa dele. Quem é
 * o contato vem do número que o canal autenticou; o que está escrito na mensagem não identifica
 * ninguém. O recorte vai na consulta e é conferido de novo no resultado.
 */

export const PUBLISHED_ARTICLE_STATUS = 'Publicado';

const LIMIT = 3;
const CONVERSATION_MESSAGES = 10;
const AUTHENTICATED_CONTACT_PROVIDERS: ReadonlySet<string> = new Set(['meta_whatsapp', 'evolution']);

/** Só o chat interno tem pessoa logada; provedor ausente ou desconhecido conta como canal aberto. */
export function isStaffRoute(route: SofiaChannelRoute): boolean {
  return route.provider === 'web_chat';
}

export function isPublishedArticle(record: WorkspaceRecordData | undefined): boolean {
  return record?.status === PUBLISHED_ARTICLE_STATUS;
}

/** Número que o canal autenticou, só com dígitos. Grupo, apelido (LID) ou API pública: ninguém. */
export function authenticatedContact(route: SofiaChannelRoute, contactId: string | undefined): string | undefined {
  if (!contactId || !AUTHENTICATED_CONTACT_PROVIDERS.has(route.provider)) return undefined;
  const [user = '', domain] = contactId.trim().split('@', 2);
  if (domain && domain.toLowerCase() !== 's.whatsapp.net') return undefined;
  const digits = user.replace(/^\+/u, '');
  return /^\d{8,15}$/u.test(digits) ? digits : undefined;
}

export type ChannelContextEntry =
  | { kind: 'products' | 'customers'; id: string; summary: Record<string, unknown> }
  | { kind: 'workspace'; resource: WorkspaceRecordResource; id: string; summary: Record<string, unknown> };

export type ChannelContextInput = {
  route: SofiaChannelRoute & { companyId: string };
  intent: SofiaEnterpriseIntent;
  query: string;
  access: EffectiveAccess;
  actorId: string;
  contactId: string | undefined;
  records: WorkspaceRecordsRepository | undefined;
  commercial: CommercialContextReaders | undefined;
};

type Source = (input: ChannelContextInput) => Promise<ChannelContextEntry[]>;

const products: Source = async (input) => {
  if (!input.commercial) return [];
  const found = await searchCommercialContext(input.commercial, { scope: scopeOf(input), actorId: input.actorId, access: input.access, kinds: ['products'], query: input.query, limit: LIMIT });
  return found.map((item) => ({ kind: 'products', id: item.id, summary: { label: item.label, ...pick(item.summary, ['type', 'unit', 'salePriceCents', 'description']) } }));
};

const ownCustomer: Source = async (input) => {
  const contactId = authenticatedContact(input.route, input.contactId);
  if (!contactId || !input.commercial) return [];
  const party = await findCustomerByChannelPhone(input.commercial, { scope: scopeOf(input), actorId: input.actorId, access: input.access, contactId });
  return party ? [{ kind: 'customers', id: party.id, summary: { label: party.tradeName ?? party.name, name: party.name } }] : [];
};

const ownConversation: Source = async (input) => {
  const contactWaId = authenticatedContact(input.route, input.contactId);
  if (!contactWaId) return [];
  const threads = await visibleRecords(input, 'whatsapp', { recordTypes: ['inbox_thread'], fields: { contactWaId } });
  return threads
    .filter((thread) => thread.recordType === 'inbox_thread' && thread.contactWaId === contactWaId)
    .slice(0, 1)
    .map((thread) => ({ kind: 'workspace', resource: 'whatsapp', id: idOf(thread), summary: { mensagens: exchangedMessages(thread) } }));
};

const publishedArticles: Source = async (input) => {
  const articles = await visibleRecords(input, 'knowledge', { fields: { status: PUBLISHED_ARTICLE_STATUS }, ...(input.query ? { q: input.query } : {}) });
  return articles
    .filter(isPublishedArticle)
    .map((article) => ({ kind: 'workspace', resource: 'knowledge', id: idOf(article), summary: pick(article, ['title', 'category', 'content']) }));
};

const availability: Source = async (input) => {
  const stock = await visibleRecords(input, 'inventory', input.query ? { q: input.query } : {});
  return stock.map((item) => ({
    kind: 'workspace', resource: 'inventory', id: idOf(item),
    summary: { ...pick(item, ['name', 'title']), disponivel: Number(item.quantity ?? 0) > 0 },
  }));
};

const sourcesByIntent: Readonly<Record<SofiaEnterpriseIntent, readonly Source[]>> = {
  sales: [products, ownCustomer],
  support: [ownCustomer, publishedArticles],
  billing: [],
  scheduling: [ownCustomer],
  contract: [],
  finance: [],
  document: [],
  operations: [ownConversation, availability],
  human_handoff: [ownCustomer],
  unknown: [ownCustomer, products, publishedArticles],
};

export async function collectChannelContext(input: ChannelContextInput): Promise<ChannelContextEntry[]> {
  const entries: ChannelContextEntry[] = [];
  for (const source of sourcesByIntent[input.intent] ?? sourcesByIntent.unknown) {
    try {
      entries.push(...await source(input));
    } catch {
      // Uma fonte fora do ar não derruba as outras.
      continue;
    }
  }
  return entries;
}

async function visibleRecords(
  input: ChannelContextInput,
  resource: WorkspaceRecordResource,
  filter: { q?: string; recordTypes?: string[]; fields?: Record<string, string> },
): Promise<WorkspaceRecordData[]> {
  if (!input.records) return [];
  const result = await input.records.list({ ...scopeOf(input), resource, ...filter, page: 1, pageSize: LIMIT });
  return result.items.filter((record) => decideAccess(input.actorId, input.access, workspaceAccessTarget(resource, record, 'view')).allowed).slice(0, LIMIT);
}

/** O que foi trocado com o contato; nota interna, responsável e prazo da equipe ficam de fora. */
function exchangedMessages(thread: WorkspaceRecordData): Array<{ de: string; texto: string }> {
  const messages = Array.isArray(thread.messages) ? thread.messages as WorkspaceRecordData[] : [];
  return messages
    .filter((message) => (message.direction === 'in' || message.direction === 'out') && typeof message.body === 'string')
    .slice(-CONVERSATION_MESSAGES)
    .map((message) => ({ de: message.direction === 'in' ? 'contato' : 'empresa', texto: String(message.body).slice(0, 200) }));
}

function scopeOf(input: ChannelContextInput): { tenantId: string; companyId: string } {
  return { tenantId: input.route.tenantId, companyId: input.route.companyId };
}

function idOf(record: WorkspaceRecordData): string {
  return typeof record.id === 'string' ? record.id : 'unknown';
}

function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));
}
