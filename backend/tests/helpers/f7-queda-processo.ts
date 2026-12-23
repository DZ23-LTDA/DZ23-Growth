import { ConfigService } from '../../api/src/config/config.service.js';
import { DatabaseService } from '../../api/src/database/index.js';
import { DrizzleDunningRepository } from '../../api/src/dunning/dunning.repository.js';
import { dunningOutboundPolicy } from '../../api/src/dunning/whatsapp-queue.js';
import { CallbackChannelProvider, ChannelProviderRegistry, createOmnichannelOutboxProcessor, DrizzleOmnichannelRepository, OmnichannelOutboxWorker } from '../../api/src/omnichannel/index.js';
import { dueOutboxScopes, OutboxTicker } from '../../api/src/omnichannel/outbox-ticker.js';
import { MetaWhatsAppClient } from '../../api/src/whatsapp/index.js';
import { validEnv } from './env.js';

/*
 * F7-B1: processo de verdade, morto de verdade. Reclama a fila de uma empresa e envia pelo cliente da Meta; quem o abre
 * (f7-saida-mensagens.integration.test.ts) o derruba depois que o provedor aceitou e antes de a resposta chegar. Dados SINTETICOS.
 * F7-B7: com F7_QUEDA_RELOGIO, a política da cobrança usa esse instante; com F7_QUEDA_MODO=rotina, roda a rotina de 1 minuto da API.
 */
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`falta ${name}`);
  return value;
};
const scope = { tenantId: env('F7_QUEDA_TENANT'), companyId: env('F7_QUEDA_COMPANY') };
const provider = new URL(env('F7_QUEDA_PROVIDER_URL'));
if (provider.hostname !== '127.0.0.1') throw new Error('só rede local');

const database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: env('F7_QUEDA_DATABASE_URL'), DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
const clock = process.env.F7_QUEDA_RELOGIO ? new Date(process.env.F7_QUEDA_RELOGIO) : null;
const repository = clock ? new DrizzleOmnichannelRepository(database, undefined, dunningOutboundPolicy(new DrizzleDunningRepository(database), () => clock)) : new DrizzleOmnichannelRepository(database);
const client = new MetaWhatsAppClient({ accessToken: env('F7_QUEDA_ACCESS_TOKEN'), phoneNumberId: env('F7_QUEDA_PHONE_NUMBER_ID'), graphApiBaseUrl: provider.origin, requestTimeoutMs: 60_000 });
const providers = new ChannelProviderRegistry();
providers.register(new CallbackChannelProvider('meta_whatsapp', async () => ({ state: 'healthy' }), async (input) => {
  await input.confirm?.();
  const to = input.recipient.phone ?? input.recipient.externalId;
  const result = input.template
    ? await client.sendTemplateMessage({ to, name: input.template.name, languageCode: input.template.language, components: [{ type: 'body', parameters: input.template.params.map((text) => ({ type: 'text', text })) }] })
    : await client.sendTextMessage({ to, text: input.body, callbackData: input.idempotencyKey });
  return { providerMessageId: result.messageId, status: 'accepted' };
}));
const rotina = process.env.F7_QUEDA_MODO === 'rotina';
const worker = new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, providers), { workerId: `queda-${process.pid}`, leaseMs: rotina ? 30_000 : 1_000 });
if (rotina) {
  const failures: string[] = [];
  const ticker = new OutboxTicker({ dueScopes: () => dueOutboxScopes(database), run: (target) => worker.runOnce(target), logger: { error: (payload) => { failures.push(JSON.stringify(payload)); } } });
  process.stdout.write('PRONTO\n');
  await new Promise((resolve) => process.stdin.once('data', resolve));
  for (let round = 0; round < 3; round += 1) await ticker.tick();
  await ticker.stop();
  process.stdin.pause();
  if (failures.length > 0) throw new Error(failures.join('\n'));
} else await worker.runOnce(scope);
await database.shutdown();
process.stdout.write('TERMINOU\n');
