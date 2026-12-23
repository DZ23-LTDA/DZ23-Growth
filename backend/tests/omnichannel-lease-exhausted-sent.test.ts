import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import { InMemoryOmnichannelRepository } from '../api/src/omnichannel/index.js';
import { clienteEscreveu } from './helpers/cliente-escreveu.js';

/*
 * F0-D8e item 2: lease esgotado de um envio que JÁ tem provider_message_id (o id prova que a
 * mensagem saiu) conclui como enviado, sem reenviar, em vez de dead_letter
 * OUTBOX_LEASE_EXHAUSTED. Aqui: conferência estática da migração e o contrato no repositório em
 * memória. O banco real (função SQL do worker e claimOutbox do Drizzle) está em
 * omnichannel-lease-exhausted-sent.integration.test.ts.
 */
const name = '20261128210000_omnichannel_lease_exhausted_sent.sql';
const path = new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';
const scope = { tenantId: 'tenant-a', companyId: 'company-a' };

describe(`migração ${name} (F0-D8e item 2)`, () => {
  it('existe, roda na transação do motor, como migrador, lock_timeout curto e search_path vazio', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).not.toMatch(/lock_timeout = 0/u);
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('SET LOCAL search_path TO DEFAULT;');
  });

  it('redefine só o claim, SECURITY DEFINER com search_path fixo, privilégio mínimo e checagem final', () => {
    expect(sql.match(/CREATE (OR REPLACE )?FUNCTION/gu)).toHaveLength(1);
    expect(sql).toContain('CREATE OR REPLACE FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer, p_effects text[])');
    expect(sql).toContain("LANGUAGE plpgsql SECURITY DEFINER\n    SET search_path TO 'pg_catalog'");
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.claim_omnichannel_outbox(integer, integer, text[]) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.claim_omnichannel_outbox(integer, integer, text[]) TO dz23_omnichannel_worker;');
    expect(sql).not.toMatch(/GRANT [^;]* TO (dz23_app|PUBLIC)/u);
    expect(sql).toContain('DZ23_OMNICHANNEL_WORKER_FUNCTION_LEAKED_TO_APP');
    expect(sql).toContain('DZ23_SECURITY_DEFINER_EXECUTABLE_BY_PUBLIC');
    expect(sql).not.toMatch(/\bDROP\b/u);
  });

  it('lease esgotado com id do provedor conclui; sem id segue dead_letter', () => {
    expect(sql).toContain("status = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN 'completed' ELSE 'dead_letter' END");
    expect(sql).toContain("WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN NULL");
    expect(sql).toContain("ELSE 'OUTBOX_LEASE_EXHAUSTED' END");
  });
});

async function sentButLeaseLost() {
  const inbox = new InMemoryInboxRepository();
  inbox.queues.push({ ...scope, id: 'queue-1', name: 'QA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const repository = clienteEscreveu(new InMemoryOmnichannelRepository(inbox));
  const service = new InboxService(inbox, () => new Date('2026-11-30T08:00:00Z'), repository);
  const conversation = await service.create({ ...scope, actorId: 'qa', queueId: 'queue-1', customerName: 'Contato', channel: 'web_chat', providerConversationId: 'c@example.invalid', recipient: { externalId: 'c@example.invalid' } });
  const message = await service.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body: 'oi', direction: 'outbound', idempotencyKey: 'lease-exhausted-sent-0001' });
  const [lease] = await repository.claimOutbox({ scope, workerId: 'w1', limit: 10, leaseMs: 1_000, maxAttempts: 2, now: new Date('2026-11-30T08:00:01Z') });
  expect((await repository.beginOutboundDispatch({ id: lease!.id, leaseToken: lease!.leaseToken, now: new Date('2026-11-30T08:00:01.500Z') }))?.outcome).toBe('dispatch');
  // O provedor aceitou e o finish gravou o id; o worker caiu antes de concluir a linha.
  expect(await repository.finishOutboundDispatch({ id: lease!.id, leaseToken: lease!.leaseToken, providerMessageId: 'wamid.SENT-1' })).toBe(true);
  return { repository, inbox, message, outboxId: lease!.id };
}

describe('lease esgotado com provider_message_id no repositório em memória (F0-D8e item 2)', () => {
  it('conclui como enviado, sem dead_letter e sem devolver a linha para novo envio', async () => {
    const { repository, inbox, message, outboxId } = await sentButLeaseLost();
    // Segundo claim recupera o lease vencido (tentativa 1); esse worker também cai.
    expect(await repository.claimOutbox({ scope, workerId: 'w2', limit: 10, leaseMs: 1_000, maxAttempts: 2, now: new Date('2026-11-30T08:00:05Z') })).toHaveLength(1);
    // Terceiro claim: tentativa 2 = teto, o lease esgota.
    const reclaimed = await repository.claimOutbox({ scope, workerId: 'w3', limit: 10, leaseMs: 1_000, maxAttempts: 2, now: new Date('2026-11-30T08:00:10Z') });
    expect(reclaimed).toEqual([]);
    const row = repository.outbox.find((item) => item.id === outboxId)!;
    expect(row).toMatchObject({ status: 'completed', providerMessageId: 'wamid.SENT-1' });
    expect(row.reasonCode).toBeUndefined();
    expect(row.leaseToken).toBeUndefined();
    // A mensagem não vira failed nem uncertain: recebe o id do provedor (accepted).
    expect(inbox.messages.find((item) => item.id === message.id)).toMatchObject({ deliveryStatus: 'accepted' });
    expect(inbox.audit.filter((item) => item.action === 'channel.message.failed' || item.action === 'channel.message.uncertain')).toEqual([]);
    // Nenhum novo claim devolve a linha.
    expect(await repository.claimOutbox({ scope, workerId: 'w3', limit: 10, leaseMs: 1_000, maxAttempts: 2, now: new Date('2026-11-30T08:10:00Z') })).toEqual([]);
  });
});
