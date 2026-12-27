import type { SofiaChannelRoute } from '../orchestrator/index.js';
import type { AiMemoryMetadata } from '../../memory/index.js';
import type { SofiaContextItem } from './sofia-memory.types.js';

/**
 * SEG-13: marcas do que entra no contexto da Sofia e do que ela guarda de uma conversa.
 *
 * `requires`: recursos que o leitor precisa ver (separados por vírgula), somados de todas as fontes usadas.
 * `customerText`: há texto escrito por alguém de fora da empresa; vale como dado, nunca como ordem.
 * `sources`: as conversas, tarefas e mensagens usadas, para a lembrança seguir o dono do número (sofia-reading.ts).
 * `audience` e `ownerActorId`: conversa da equipe só volta para a própria pessoa.
 */

const RESOURCE = /^[a-z][a-z_]{1,60}$/u;
/** Regra de plano e licença: escrita pelo sistema, sem dado de registro. */
const SYSTEM_ORIGIN = 'billing-feature-policy';
const LETTERS = 'abcdefghijklmnop';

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

export type SofiaMemorySource = { kind: 'message' | 'whatsapp' | 'tasks'; id: string };

/** Só letras: o que vai para o índice passa pela máscara de telefone e documento, que comeria trechos de um identificador. */
export function sourceMark(sources: readonly SofiaMemorySource[]): string {
  return [...new Set(sources.map(({ kind, id }) => Buffer.from(`${kind}:${id}`).toString('hex').replace(/[0-9a-f]/gu, (digit) => LETTERS[Number.parseInt(digit, 16)]!)))].sort().join(',');
}

/** As fontes de uma lembrança; `undefined` quando a marca falta ou está malformada. */
export function readSources(metadata: AiMemoryMetadata | undefined): SofiaMemorySource[] | undefined {
  const raw = metadata?.sources;
  if (typeof raw !== 'string' || raw === '') return undefined;
  const sources = raw.split(',').map((mark) => {
    if (!/^(?:[a-p]{2})+$/u.test(mark)) return undefined;
    const [, kind, id] = /^(message|whatsapp|tasks):(.+)$/su.exec(Buffer.from(mark.replace(/./gu, (letter) => LETTERS.indexOf(letter).toString(16)), 'hex').toString()) ?? [];
    return kind && id ? { kind: kind as SofiaMemorySource['kind'], id } : undefined;
  });
  return sources.every((source) => source !== undefined) ? sources : undefined;
}

/** Marcas da memória de uma conversa. `undefined`: não guardar (chat interno sem pessoa, ou fonte sem marca). */
export function conversationMarks(route: SofiaChannelRoute, staff: boolean, context: readonly SofiaContextItem[]): AiMemoryMetadata | undefined {
  if (staff && !route.actorId) return undefined;
  const requires = new Set<string>(staff ? ['sofia'] : ['sofia', 'inbox']);
  const sources: SofiaMemorySource[] = [];
  for (const item of context) {
    if (item.metadata?.origin === SYSTEM_ORIGIN) continue;
    const resources = requiredResources(item.metadata);
    if (!resources) return undefined;
    for (const resource of resources) requires.add(resource);
    const used = readSources(item.metadata);
    if (staff && !used && isCustomerText(item)) return undefined;
    sources.push(...used ?? []);
  }
  return {
    requires: [...requires].sort().join(','),
    customerText: !staff || context.some(isCustomerText),
    ...(sources.length > 0 ? { sources: sourceMark(sources) } : {}),
    ...(staff && route.actorId ? { audience: 'staff', ownerActorId: route.actorId } : { audience: 'customer' }),
  };
}
