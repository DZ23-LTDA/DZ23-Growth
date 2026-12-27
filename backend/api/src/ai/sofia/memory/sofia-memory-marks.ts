import type { SofiaChannelRoute } from '../orchestrator/index.js';
import type { AiMemoryMetadata } from '../../memory/index.js';
import type { SofiaContextItem } from './sofia-memory.types.js';

/**
 * SEG-13: marcas do que entra no contexto da Sofia e do que ela guarda de uma conversa.
 *
 * `requires`: recursos que o leitor precisa ver (separados por vírgula), somados de todas as fontes usadas.
 * `customerText`: há texto escrito por alguém de fora da empresa; vale como dado, nunca como ordem.
 * `audience` e `ownerActorId`: conversa da equipe só volta para a própria pessoa.
 */

const RESOURCE = /^[a-z][a-z_]{1,60}$/u;
/** Regra de plano e licença: escrita pelo sistema, sem dado de registro. */
const SYSTEM_ORIGIN = 'billing-feature-policy';

export function isCustomerText(item: Pick<SofiaContextItem, 'metadata'>): boolean {
  return item.metadata?.customerText === true;
}

/** Recursos exigidos; `undefined` quando a marca falta ou está malformada (quem lê recusa). */
export function requiredResources(metadata: AiMemoryMetadata | undefined): readonly string[] | undefined {
  const raw = metadata?.requires;
  if (typeof raw !== 'string') return undefined;
  const resources = raw.split(',');
  return resources.every((resource) => RESOURCE.test(resource)) ? resources : undefined;
}

/** Marcas da memória de uma conversa. `undefined`: não guardar (chat interno sem pessoa, ou fonte sem marca). */
export function conversationMarks(route: SofiaChannelRoute, staff: boolean, context: readonly SofiaContextItem[]): AiMemoryMetadata | undefined {
  if (staff && !route.actorId) return undefined;
  const requires = new Set<string>(staff ? ['sofia'] : ['sofia', 'inbox']);
  for (const item of context) {
    if (item.metadata?.origin === SYSTEM_ORIGIN) continue;
    const resources = requiredResources(item.metadata);
    if (!resources) return undefined;
    for (const resource of resources) requires.add(resource);
  }
  return {
    requires: [...requires].sort().join(','),
    customerText: !staff || context.some(isCustomerText),
    ...(staff && route.actorId ? { audience: 'staff', ownerActorId: route.actorId } : { audience: 'customer' }),
  };
}
