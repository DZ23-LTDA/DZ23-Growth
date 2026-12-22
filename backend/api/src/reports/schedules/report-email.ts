import { MESSAGES_SIMULATOR_CREDENTIALS, trimBaseUrl } from '../../dunning/channels/channel.port.js';
import { ConnectionEmailChannel, ResendCompatibleEmailChannel } from '../../dunning/channels/email.channel.js';
import { dateToBrString } from '../export/cells.js';
import { sha256Hex } from '../export/export-files.js';

import type { Period } from '../../../../shared/src/report-period.js';
import type { MessageChannel } from '../../dunning/channels/channel.port.js';
import type { EmailIntegrationConsumer, IntegrationConnectionService } from '../../integration-connections/index.js';
import type { ReportsEmailEnv } from './schedule-env.js';

/**
 * F6-E1 (REQ-F6-021; ADR-0009 §2.9, decisão 4): o e-mail do envio agendado. Leva SÓ o nome do envio, o período e o link para
 * a exportação dentro do DZ23 (atrás do login): nenhum valor, nenhuma linha do relatório, nenhum anexo. A porta e os canais
 * são os da régua de cobrança (F3), sem alteração.
 */
export const REPORTS_DELIVERY_ACTOR = 'sistema:envio-agendado-relatorios';

export interface ReportEmail {
  subject: string;
  body: string;
  bodySha256: string;
}

/** Texto do usuário numa linha só (quebra ou controle não vira cabeçalho nem linha nova). */
const oneLine = (value: string): string => value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();

export function composeReportEmail(input: { name: string; period: Period; exportId: string; publicBaseUrl: string }): ReportEmail {
  const name = oneLine(input.name);
  const from = dateToBrString(input.period.from);
  const to = dateToBrString(input.period.to);
  const period = from === to ? from : `${from} a ${to}`;
  const body = [
    'Olá,',
    '',
    `O relatório "${name}" (${period}) está pronto no DZ23.`,
    '',
    'Abra pelo link abaixo, com o seu login:',
    `${trimBaseUrl(input.publicBaseUrl)}/dashboard/relatorios?aba=exportacoes&id=${encodeURIComponent(input.exportId)}`,
    '',
    'O arquivo fica disponível por 7 dias. Você recebeu este aviso porque está na lista de um envio agendado da sua empresa.',
  ].join('\n');
  return { subject: `Relatório ${name} — ${period}`, body, bodySha256: sha256Hex(body) };
}

/** A chave que o provedor usa para não duplicar: o id da reserva, que é também o id da entrega. */
export const reportDeliveryIdempotencyKey = (deliveryId: string): string => `report-delivery:${deliveryId}`;

export interface ReportEmailResolver {
  /** O canal de e-mail da empresa, ou `null` (sem provedor: "Pronto, aguardando credencial"). */
  resolve(scope: { tenantId: string; companyId: string }): Promise<MessageChannel | null>;
}

export interface ReportEmailResolverDeps {
  env: ReportsEmailEnv;
  connections?: Pick<IntegrationConnectionService, 'resolveRuntimeCredentialSet'>;
  emailConsumer?: Pick<EmailIntegrationConsumer, 'sendResendEmail' | 'sendSmtpEmail'>;
}

/** `none` → nenhum; `simulador` → o simulador local; `conexao` → a conexão da empresa (Resend, senão SMTP). */
export function createReportEmailResolver(deps: ReportEmailResolverDeps): ReportEmailResolver {
  return {
    async resolve(scope) {
      if (deps.env.REPORTS_EMAIL_PROVIDER === 'none') return null;
      if (deps.env.REPORTS_EMAIL_PROVIDER === 'simulador') {
        return new ResendCompatibleEmailChannel({
          baseUrl: deps.env.MESSAGES_SIMULATOR_URL, apiKey: MESSAGES_SIMULATOR_CREDENTIALS.emailApiKey, from: MESSAGES_SIMULATOR_CREDENTIALS.emailFrom, provider: 'simulador',
        });
      }
      if (!deps.connections || !deps.emailConsumer) return null;
      for (const providerId of ['resend', 'smtp'] as const) {
        // Credencial quebrada conta como sem conexão (o cartão de saúde da conexão mostra o motivo).
        const credentials = await deps.connections.resolveRuntimeCredentialSet(scope, providerId).catch(() => undefined);
        if (credentials) return new ConnectionEmailChannel({ consumer: deps.emailConsumer, providerId, actorId: REPORTS_DELIVERY_ACTOR });
      }
      return null;
    },
  };
}
