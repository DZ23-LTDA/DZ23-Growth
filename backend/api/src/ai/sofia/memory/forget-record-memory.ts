import { withoutLock } from '../../../database/index.js';
import { aiMemoryPolicies } from '../../memory/index.js';

import type { WhileLocked } from '../../../database/index.js';
import type { QdrantMemoryService } from '../../memory/index.js';
import type { WorkspaceRecordData } from '../../../workspace-records/index.js';

/** Todos os módulos: o aprendizado de uma conversa fica no módulo da intenção de cada mensagem. */
export const MEMORY_MODULES: readonly string[] = Object.keys(aiMemoryPolicies);
const CHANNEL_PROVIDERS = ['meta_whatsapp', 'evolution', 'web_chat', 'public_api'] as const;
/** Itens por chamada ao índice (uma conversa longa passa de dez mil chaves). */
const DELETE_BATCH = 1000;

/** Chave do item que a Sofia grava para cada mensagem (a mesma na gravação e na exclusão). */
export function conversationMemoryId(provider: string, messageId: string, part: 'in' | 'out' | 'learning'): string {
  return `sofia:${provider}:${messageId}:${part}`;
}

/** A mensagem que gerou o item, pela chave dele; nulo quando o item não veio de conversa. */
export function messageOfMemoryId(id: string): string | null {
  return /^sofia:[a-z_]+:(.+):(?:in|out|learning)$/u.exec(id)?.[1] ?? null;
}

/** Apaga o que a Sofia guardou destas mensagens, em qualquer módulo, inclusive os itens antigos sem etiqueta de empresa. */
export async function forgetMessageMemory(
  memory: QdrantMemoryService, tenantId: string, messageIds: readonly string[], providers: readonly string[] = CHANNEL_PROVIDERS,
  whileLocked: WhileLocked = withoutLock,
): Promise<void> {
  if (!memory.getConfig().enabled) return;
  const ids = messageIds.flatMap((id) => providers.flatMap((provider) => (['in', 'out', 'learning'] as const).map((part) => conversationMemoryId(provider, id, part))));
  // Um módulo não espera o outro; em cada um, um lote por vez. Com erro em um, espera os demais: quem chama solta a trava quando isto termina.
  const results = await Promise.allSettled(MEMORY_MODULES.map(async (module) => {
    for (let start = 0; start < ids.length; start += DELETE_BATCH) await whileLocked(() => memory.deleteDocuments(tenantId, module, ids.slice(start, start + DELETE_BATCH)));
  }));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * SEG-13: o que a Sofia guardou de um registro excluído sai do índice junto com ele. Quem chama já
 * conferiu que o registro é da empresa; os itens são apagados pela chave, inclusive os antigos sem
 * etiqueta de empresa. Artigo treinado: o próprio id. Conversa: as mensagens dela.
 */
export async function forgetRecordMemory(
  memory: QdrantMemoryService,
  tenantId: string,
  resource: string,
  record: WorkspaceRecordData,
): Promise<void> {
  if (!memory.getConfig().enabled) return;
  if (resource === 'knowledge' && typeof record.id === 'string') {
    await memory.deleteDocuments(tenantId, 'support', [record.id]);
    return;
  }
  if (resource !== 'whatsapp' || !Array.isArray(record.messages)) return;
  const messageIds = (record.messages as WorkspaceRecordData[]).map((message) => message.id).filter((id): id is string => typeof id === 'string');
  const known = CHANNEL_PROVIDERS.filter((provider) => provider === record.provider);
  await forgetMessageMemory(memory, tenantId, messageIds, known.length > 0 ? known : CHANNEL_PROVIDERS);
}
