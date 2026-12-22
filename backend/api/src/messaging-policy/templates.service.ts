import { parseMetaWhatsAppCredentials } from '../integration-connections/index.js';
import { META_GRAPH_VERSION } from '../whatsapp/graph-version.js';
import { MessagingError } from './policy.js';

import type { IntegrationCredentialSet } from '../integration-connections/index.js';
import type { MessagingConsentRepository, MessagingScope } from './consent.repository.js';
import type { MessagingBackend } from './consent.service.js';
import type { MessagingCategory } from './policy.js';
import type { MessagingTemplate, MessagingTemplatesRepository, RemoteTemplate } from './templates.repository.js';

/** F7-A3 (REQ-F7-008): modelos lidos da Meta. Criar e editar modelo continua no painel dela. */
const CATEGORIES: Readonly<Record<string, MessagingCategory>> = { UTILITY: 'utilidade', MARKETING: 'marketing', AUTHENTICATION: 'autenticacao' };
const VARIABLE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/gu;
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const variablesOf = (value: unknown): string[] => [...new Set([...text(value).matchAll(VARIABLE)].map((match) => match[1]!))];

/** Botões e títulos sem nada para preencher; o resto (mídia, código, carrossel, variável fora do corpo) o envio não sabe montar. */
function isFillable(component: Record<string, unknown>): boolean {
  const type = text(component.type).toUpperCase();
  if (type === 'BODY' || type === 'FOOTER') return true;
  if (type === 'HEADER') return text(component.format).toUpperCase() === 'TEXT' && variablesOf(component.text).length === 0;
  if (type !== 'BUTTONS' || !Array.isArray(component.buttons)) return false;
  return component.buttons.every((button: Record<string, unknown> | null) => ['QUICK_REPLY', 'PHONE_NUMBER', 'URL'].includes(text(button?.type).toUpperCase()) && variablesOf(button?.url).length === 0);
}

/** Modelo da Meta → o que guardamos. `null` = faltou o essencial. Categoria nova é tratada como a mais restrita. */
export function readMetaTemplate(raw: unknown): RemoteTemplate | null {
  const row = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const [metaTemplateId, name, language, status] = [text(row.id), text(row.name), text(row.language), text(row.status).toUpperCase()];
  if (!/^\w{1,100}$/u.test(metaTemplateId) || !/^[a-z0-9_]{1,512}$/u.test(name) || !/^[a-z]{2,3}(?:_[A-Z]{2})?$/u.test(language) || !/^[A-Z_]{2,40}$/u.test(status)) return null;
  const components = (Array.isArray(row.components) ? row.components : []).filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null);
  const bodyText = text(components.find((item) => text(item.type).toUpperCase() === 'BODY')?.text).slice(0, 4096);
  const found = variablesOf(bodyText);
  return {
    metaTemplateId, name, language, status, bodyText, category: CATEGORIES[text(row.category).toUpperCase()] ?? 'marketing',
    // Por posição, a Meta preenche na ordem do número, não na do texto.
    variables: found.every((item) => /^\d+$/u.test(item)) ? found.sort((left, right) => Number(left) - Number(right)) : found,
    supported: bodyText !== '' && components.every(isFillable),
  };
}

/** A Meta recusa variável vazia, com quebra de linha, tabulação ou mais de 4 espaços seguidos. */
export function assertTemplateParams(template: Pick<MessagingTemplate, 'name' | 'variables'>, params: readonly string[]): void {
  const valid = params.length === template.variables.length
    && params.every((value) => typeof value === 'string' && value.trim() !== '' && value.length <= 1024 && !/[\r\n\t]| {5,}/u.test(value));
  if (!valid) throw new MessagingError('MESSAGING_TEMPLATE_PARAMS_INVALID', { template: template.name, expected: template.variables.length, received: params.length });
}

export interface TemplateCatalogPort {
  fetchAll(scope: MessagingScope): Promise<RemoteTemplate[]>;
}
export type TemplateConnections = { resolveRuntimeCredentialSet(scope: MessagingScope, providerId: 'meta_whatsapp'): Promise<{ credentials: IntegrationCredentialSet } | undefined> };

const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const MAX_RESPONSE_CHARS = 8 * 1024 * 1024;

/** `GET /{versão}/{conta}/message_templates` com a conexão da própria empresa. O link `next` da resposta nunca é seguido. */
export class MetaTemplateCatalog implements TemplateCatalogPort {
  constructor(private readonly options: { connections: TemplateConnections; fetch?: typeof fetch; graphApiBaseUrl?: string; apiVersion?: string }) {}

  async fetchAll(scope: MessagingScope): Promise<RemoteTemplate[]> {
    const connection = await this.options.connections.resolveRuntimeCredentialSet(scope, 'meta_whatsapp');
    if (!connection) throw new MessagingError('MESSAGING_CONNECTION_REQUIRED');
    const { accessToken, wabaId } = parseMetaWhatsAppCredentials(connection.credentials);
    const templates: RemoteTemplate[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const url = new URL(`${this.options.graphApiBaseUrl ?? 'https://graph.facebook.com'}/${this.options.apiVersion ?? META_GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates`);
      url.searchParams.set('fields', 'id,name,language,status,category,components');
      url.searchParams.set('limit', String(PAGE_SIZE));
      if (after) url.searchParams.set('after', after);
      const body = await this.read(url, accessToken);
      if (!Array.isArray(body.data)) throw new MessagingError('MESSAGING_TEMPLATE_SYNC_FAILED');
      templates.push(...body.data.map(readMetaTemplate).filter((row) => row !== null));
      const paging = body.paging as { next?: unknown; cursors?: { after?: unknown } } | undefined;
      if (!paging?.next) return templates;
      const next = text(paging.cursors?.after);
      if (next === '' || next === after) throw new MessagingError('MESSAGING_TEMPLATE_SYNC_FAILED');
      after = next;
    }
    // Lista incompleta marcaria modelo bom como removido.
    throw new MessagingError('MESSAGING_TEMPLATE_SYNC_FAILED');
  }

  /** O erro do provedor não sobe: pode trazer o token. */
  private async read(url: URL, accessToken: string): Promise<Record<string, unknown>> {
    try {
      const response = await (this.options.fetch ?? fetch)(url.toString(), { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
      const content = await response.text();
      const body: unknown = response.ok && content.length <= MAX_RESPONSE_CHARS ? JSON.parse(content) : null;
      if (typeof body === 'object' && body !== null) return body as Record<string, unknown>;
    } catch {
      // Cai no erro único abaixo.
    }
    throw new MessagingError('MESSAGING_TEMPLATE_SYNC_FAILED');
  }
}

export type TemplateSyncResult = { total: number; approved: number; removed: number };
type TemplatesBackend<Tx> = MessagingBackend<Tx, MessagingTemplatesRepository<Tx> & Pick<MessagingConsentRepository<Tx>, 'now'>>;

export class TemplatesService<Tx> {
  constructor(private readonly backend: TemplatesBackend<Tx>, private readonly catalog: TemplateCatalogPort) {}

  list(scope: MessagingScope): Promise<MessagingTemplate[]> {
    return this.backend.transaction(scope, (tx) => this.backend.repository.listTemplates(tx, scope));
  }

  /** `onSaved` grava a trilha na mesma transação. A hora do retrato é a de ANTES da leitura: a leitura mais nova ganha. */
  async sync(scope: MessagingScope, onSaved?: (tx: Tx, result: TemplateSyncResult) => Promise<void>): Promise<TemplateSyncResult> {
    const syncedAt = await this.backend.transaction(scope, (tx) => this.backend.repository.now(tx));
    const templates = await this.catalog.fetchAll(scope);
    return this.backend.transaction(scope, async (tx) => {
      const removed = await this.backend.repository.replaceTemplates(tx, scope, templates, syncedAt);
      const result = { total: templates.length, approved: templates.filter((row) => row.status === 'APPROVED').length, removed };
      await onSaved?.(tx, result);
      return result;
    });
  }
}
