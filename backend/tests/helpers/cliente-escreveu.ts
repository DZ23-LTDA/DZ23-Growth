import { vi } from 'vitest';

import type { FastifyInstance } from 'fastify';
import type { Client, Pool, PoolClient } from 'pg';
import type { InMemoryOmnichannelRepository } from '../../api/src/omnichannel/index.js';

/*
 * F7-B1: arranjo dos testes que enviam. A política de mensagens agora decide antes de cada envio, e sem mensagem do cliente ela recusa.
 * Estes testes tratam de outra coisa (lease, incerto, reenvio, rota), então partem de uma conversa em que o cliente acabou de escrever.
 * A recusa tem teste próprio em omnichannel-policy-gate.test.ts. Dados SINTETICOS.
 */

/** Toda conversa aberta a partir daqui nasce com uma mensagem recebida agora. */
export function clienteEscreveu<T extends InMemoryOmnichannelRepository>(repository: T, now: () => Date = () => new Date()): T {
  const create = repository.createOutboundConversation.bind(repository);
  repository.createOutboundConversation = async (input) => {
    const conversation = await create(input);
    for (const contact of repository.contacts) if (!repository.inboundAt.has(contact.id)) repository.inboundAt.set(contact.id, now());
    return conversation;
  };
  return repository;
}

export function clienteEscreveuNoApp(app: FastifyInstance): void {
  clienteEscreveu(app.omnichannelDispatch.repository as InMemoryOmnichannelRepository);
}

/** A instância da Evolution da empresa já estava conectada antes da F7 (R-F7-38). */
export function evolutionJaExistia(app: FastifyInstance): void {
  vi.spyOn(app.whatsappChannels, 'isExistingEvolution').mockResolvedValue(true);
}

/** O mesmo no Postgres: uma mensagem recebida agora, sem linha na fila (não muda o que o teste conta). `client` precisa enxergar a empresa. */
export async function clienteEscreveuNoBanco(client: Client | Pool | PoolClient, scope: { tenantId: string; companyId: string }, conversationId: string): Promise<void> {
  await client.query(`
    WITH scope AS (SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true))
    INSERT INTO public.inbox_messages (tenant_id, company_id, id, conversation_id, direction, kind, body, mentions, delivery_status, idempotency_key, created_at)
    SELECT $1, $2, gen_random_uuid(), $3::uuid, 'inbound', 'text', 'Oi SINTETICO', '[]'::jsonb, 'accepted', 'cliente-escreveu-' || gen_random_uuid(), now() FROM scope`, [scope.tenantId, scope.companyId, conversationId]);
}
