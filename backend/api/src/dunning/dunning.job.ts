/**
 * F3-E7: rotina `regua-cobranca` do worker do financeiro (`worker:financeiro`), a cada 15 minutos, a partir das
 * 8h de Brasília (`notBeforeHour: 8`; a janela 8h–20h, segunda a sábado, é conferida de novo pelo serviço na
 * hora de cada envio). Para cada empresa: planeja (uma transação) e envia (`DunningService.send`, que chama o
 * provedor FORA da transação). Dados pelo papel dz23_app (DATABASE_URL, RLS da empresa da rodada); nenhum
 * privilégio novo para dz23_scheduler. Trilha como sistema (`sistema:regua-cobranca`).
 *
 * Canais (`createDunningChannelResolver`):
 *   - e-mail: DUNNING_EMAIL_PROVIDER=conexao (padrão) → conexão `resend` da empresa, senão `smtp`; simulador →
 *     `mensagens-simulador` (compatível com a Resend); none → pulado;
 *   - SMS: SMS_PROVIDER=none (padrão) | simulador | zenvia (ZENVIA_API_TOKEN + ZENVIA_SMS_FROM; sem eles →
 *     "Pronto, aguardando credencial" e o canal é pulado com motivo, sem erro);
 *   - WhatsApp: WHATSAPP_DUNNING_PROVIDER=conexao (padrão) e conexão `meta_whatsapp` da empresa → fila única do
 *     atendimento (F7-B7); só Evolution → pulado; none ou simulador → pulado: a fila usa a conexão de verdade da
 *     empresa, e quem escolheu o simulador não pode mandar mensagem real.
 * Produção recusa qualquer simulador (`readDunningChannelsEnv`): a rotina falha com o código, sem enviar.
 *
 * Junção (`scheduler/finance-jobs.ts`):
 *   import { reguaCobrancaFinanceJob } from '../dunning/dunning.job.js';
 *   export const FINANCE_JOBS: readonly FinanceJob[] = [..., reguaCobrancaFinanceJob];
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../audit-trail/index.js';
import { ConfigService } from '../config/config.service.js';
import {
  DrizzleIntegrationAuditRecorder,
  DrizzleIntegrationConnectionRepository,
  EmailIntegrationConsumer,
  IntegrationConnectionService,
  IntegrationCredentialCrypto,
  IntegrationProviderRegistry,
  parseMetaWhatsAppCredentials,
} from '../integration-connections/index.js';
import { MESSAGES_SIMULATOR_CREDENTIALS, readDunningChannelsEnv } from './channels/channel.port.js';
import { ConnectionEmailChannel, ResendCompatibleEmailChannel } from './channels/email.channel.js';
import { smsChannelFromEnv } from './channels/sms.channel.js';
import { dunningConsentPolicy } from './whatsapp-consent.js';
import { DrizzleDunningWhatsappQueue } from './whatsapp-queue.js';
import { DrizzleDunningRepository } from './dunning.repository.js';
import { DUNNING_SYSTEM_ACTOR, DunningService } from './dunning.service.js';
import { leavingPort } from '../security/leaving-port.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { IntegrationConnectionService as ConnectionService } from '../integration-connections/index.js';
import type { FinanceJob, FinanceJobContext } from '../scheduler/finance-worker.runtime.js';
import type { ChannelResolution, DunningChannel, DunningChannelResolver, DunningChannelsEnv, MessageChannel } from './channels/channel.port.js';
import type { DunningSystemAudit } from './dunning.service.js';

export const DUNNING_JOB = 'regua-cobranca';
export const DUNNING_EVERY_MS = 15 * 60_000;
export const DUNNING_NOT_BEFORE_HOUR = 8;

export type DunningConnections = Pick<ConnectionService, 'resolveRuntimeCredentialSet'>;
export type DunningEmailConsumer = Pick<EmailIntegrationConsumer, 'sendResendEmail' | 'sendSmtpEmail'>;

/** Roteador de canais pelo ambiente e pelas conexões da empresa. Nunca lança: canal indisponível → motivo. */
export function createDunningChannelResolver(deps: { env: DunningChannelsEnv; connections?: DunningConnections; emailConsumer?: DunningEmailConsumer; fetch?: typeof fetch }): DunningChannelResolver {
  const { env } = deps;
  const fetchOption = deps.fetch ? { fetch: deps.fetch } : {};
  const credentialSet = async (scope: FinanceScope, providerId: 'resend' | 'smtp' | 'meta_whatsapp') => {
    if (!deps.connections) return undefined;
    return deps.connections.resolveRuntimeCredentialSet(scope, providerId).catch(() => undefined);
  };
  const ready = (channel: MessageChannel): ChannelResolution => ({ channel: leavingPort(channel.channel === 'email' ? 'e-mail' : 'mensagem', channel) });
  return {
    async resolve(scope: FinanceScope, channel: DunningChannel): Promise<ChannelResolution> {
      if (channel === 'sms') {
        const sms = smsChannelFromEnv(env, { simulatorCredentials: MESSAGES_SIMULATOR_CREDENTIALS, ...fetchOption });
        return sms ? ready(sms) : { skip: 'canal_sem_provedor' };
      }
      if (channel === 'email') {
        if (env.DUNNING_EMAIL_PROVIDER === 'none') return { skip: 'canal_sem_provedor' };
        if (env.DUNNING_EMAIL_PROVIDER === 'simulador') {
          return ready(new ResendCompatibleEmailChannel({ baseUrl: env.MESSAGES_SIMULATOR_URL, apiKey: MESSAGES_SIMULATOR_CREDENTIALS.emailApiKey,
            from: MESSAGES_SIMULATOR_CREDENTIALS.emailFrom, provider: 'simulador', ...fetchOption }));
        }
        if (!deps.emailConsumer) return { skip: 'canal_sem_provedor' };
        for (const providerId of ['resend', 'smtp'] as const) {
          if (await credentialSet(scope, providerId)) {
            return ready(new ConnectionEmailChannel({ consumer: deps.emailConsumer, providerId, actorId: DUNNING_SYSTEM_ACTOR }));
          }
        }
        return { skip: 'canal_sem_provedor' };
      }
      if (env.WHATSAPP_DUNNING_PROVIDER !== 'conexao') return { skip: 'canal_sem_provedor' };
      const meta = await credentialSet(scope, 'meta_whatsapp');
      if (!meta) return { skip: 'canal_sem_provedor' };
      try {
        parseMetaWhatsAppCredentials(meta.credentials);
        return { queue: true, provider: 'meta_whatsapp' };
      } catch {
        return { skip: 'canal_sem_provedor' };
      }
    },
  };
}

export type DunningRuntime = { service: Pick<DunningService<DatabaseTransaction>, 'plan' | 'send'> };

/** Monta a régua com o ambiente do processo e as conexões cifradas das empresas. */
export function defaultDunningRuntime(ctx: FinanceJobContext): DunningRuntime {
  const config = ConfigService.fromEnv();
  // Os nomes da régua chegam pelo ConfigService (junção de config/env.ts); antes dela, valem os padrões (SMS desligado).
  const env = readDunningChannelsEnv(config.env as unknown as Readonly<Record<string, string | undefined>>);
  const connections = new IntegrationConnectionService({
    repository: new DrizzleIntegrationConnectionRepository(ctx.database),
    audit: new DrizzleIntegrationAuditRecorder(ctx.database),
    crypto: new IntegrationCredentialCrypto({ secret: config.get('JWT_SECRET'), keyId: 'integration-v1' }),
    providers: new IntegrationProviderRegistry(),
  });
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  // A trilha pede uma requisição: o worker usa uma sintética, sem sessão (actorKind: system).
  const systemRequest = { id: `worker:${DUNNING_JOB}`, ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const repository = new DrizzleDunningRepository(ctx.database);
  const systemAudit: DunningSystemAudit = (scope, event, tx) => recordAuditMaybeInForeignTransaction(trail, systemRequest, { ...event, scope }, tx as DatabaseTransaction);
  const service = new DunningService<DatabaseTransaction>({
    backend: { repository, transaction: (scope, work) => ctx.database.withTenantScope(scope, work) },
    channels: createDunningChannelResolver({ env, connections, emailConsumer: new EmailIntegrationConsumer({ connections }) }),
    tokenSecret: config.get('JWT_SECRET'),
    publicBaseUrl: config.get('APP_PUBLIC_URL'),
    systemAudit,
    whatsappPolicy: dunningConsentPolicy(() => ctx.now),
    // F7-B7: grava na fila com a mesma política que a API pergunta de novo no envio.
    whatsappQueue: new DrizzleDunningWhatsappQueue({ database: ctx.database, repository, systemAudit, now: () => ctx.now }),
    now: () => ctx.now,
    // F3-FIX5: falha inesperada de um grupo vira aviso com código (sem dado pessoal).
    logger: ctx.logger,
  });
  return { service };
}

export function createDunningJob(build: (ctx: FinanceJobContext) => DunningRuntime): FinanceJob {
  return {
    name: DUNNING_JOB,
    everyMs: DUNNING_EVERY_MS,
    notBeforeHour: DUNNING_NOT_BEFORE_HOUR,
    async run(ctx) {
      let runtime: DunningRuntime;
      try {
        runtime = build(ctx);
      } catch (error) {
        // Configuração perigosa (simulador em produção, ambiente inválido): falha a rotina com o código, sem enviar.
        const code = (error as { code?: unknown } | null)?.code;
        throw Object.assign(new Error('DUNNING_JOB_CONFIG_INVALID'), { code: typeof code === 'string' && /^[A-Z_]{2,80}$/u.test(code) ? code : 'DUNNING_JOB_CONFIG_INVALID' });
      }
      const planned = await ctx.database.withTenantScope(ctx.scope, (tx) => runtime.service.plan(tx, ctx.scope, ctx.now));
      await ctx.checkpoint();
      const report = await runtime.service.send(ctx.scope, ctx.now);
      if (planned > 0 || report.sent > 0 || report.queued > 0 || report.failed > 0) {
        ctx.logger.info({ job: DUNNING_JOB, planned, sent: report.sent, queued: report.queued, skipped: report.skipped, failed: report.failed }, 'régua de cobrança');
      }
      return { processed: planned + report.sent + report.queued + report.skipped, failed: report.failed };
    },
  };
}

export const reguaCobrancaFinanceJob: FinanceJob = createDunningJob(defaultDunningRuntime);
