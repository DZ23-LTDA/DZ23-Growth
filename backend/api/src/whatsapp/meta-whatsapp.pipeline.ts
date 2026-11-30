import type { ConfigService } from '../config/config.service.js';
import { requireValidLicense } from '../billing/usage/plan-limit.service.js';
import { MetaWhatsAppClient } from './meta-whatsapp.client.js';

import type { LicenseService } from '../billing/licenses/license.service.js';

import type { SofiaEnterpriseService } from '../ai/sofia/index.js';
import type {
  NormalizedWhatsAppMessage,
  NormalizedWhatsAppInboundEvent,
  SofiaWhatsAppDispatchResult,
  SofiaWhatsAppPipeline,
} from './whatsapp.types.js';

/**
 * Caminho nativo antigo (não é instanciado pelo código de produção; os webhooks usam o
 * SofiaChannelGateway). F0-G2 item 1 (DEC-65): mesmo assim, só envia com licença válida da
 * empresa da rota. Sem conferência de licença configurada, ou sem rota com empresa, não envia.
 */
export class SofiaNativePipelineService implements SofiaWhatsAppPipeline {
  constructor(
    private readonly config: ConfigService,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly enterprise?: SofiaEnterpriseService,
    private readonly licenses?: Pick<LicenseService, 'validateLicense'>,
  ) {}

  async dispatch(event: NormalizedWhatsAppInboundEvent): Promise<SofiaWhatsAppDispatchResult> {
    if (event.messages.length === 0) {
      return {
        status: 'skipped',
        reasonCode: 'NO_MESSAGES',
        dispatchedMessages: 0,
        provider: 'native',
      };
    }

    const to = event.contactWaId ?? event.messages[0]?.from;
    const phoneNumberId = event.phoneNumberId ?? this.config.get('WHATSAPP_PHONE_NUMBER_ID');
    const accessToken = this.config.get('WHATSAPP_ACCESS_TOKEN');
    if (!to || !phoneNumberId || !accessToken) {
      return {
        status: 'skipped',
        reasonCode: 'SOFIA_NATIVE_OUTBOUND_NOT_CONFIGURED',
        dispatchedMessages: 0,
        provider: 'native',
      };
    }

    const apiVersion = this.config.get('WHATSAPP_API_VERSION');
    const client = new MetaWhatsAppClient({
      accessToken,
      phoneNumberId,
      fetch: this.fetchImpl,
      ...(apiVersion ? { apiVersion } : {}),
    });

    let dispatchedMessages = 0;
    let handoffQueued = 0;
    let duplicateMessages = 0;
    let skippedMessages = 0;
    let firstSkipReason: string | undefined;
    for (const message of event.messages) {
      try {
        const decision = this.enterprise
          ? await this.enterprise.process({ event, message })
          : undefined;
        if (decision?.action === 'skip') {
          skippedMessages += 1;
          firstSkipReason ??= decision.reason;
          if (decision.reason === 'duplicate') {
            duplicateMessages += 1;
          }
          continue;
        }

        if (decision?.action === 'handoff') {
          handoffQueued += 1;
        }

        if (!(await this.licensed(decision))) {
          return {
            status: 'skipped',
            reasonCode: 'BILLING_LICENSE_REQUIRED',
            dispatchedMessages,
            provider: 'native',
          };
        }

        const replyText = decision?.replyText ?? this.buildReply(message);
        const outbound = await client.sendTextMessage({
          to,
          text: replyText,
        });
        if (decision) {
          await this.enterprise?.recordOutbound(
            { event, message },
            decision,
            outbound.messageId,
            'text',
          );
        }
        dispatchedMessages += 1;
      } catch {
        if (dispatchedMessages > 0) {
          return {
            status: 'queued',
            dispatchedMessages,
            provider: 'native',
            ...(handoffQueued ? { handoffQueued } : {}),
            ...(duplicateMessages ? { duplicateMessages } : {}),
          };
        }

        return {
          status: 'failed',
          reasonCode: 'SOFIA_NATIVE_OUTBOUND_UNAVAILABLE',
          dispatchedMessages,
          provider: 'native',
        };
      }
    }

    if (dispatchedMessages === 0 && skippedMessages > 0) {
      return {
        status: 'skipped',
        reasonCode: nativeSkipReasonCode(firstSkipReason, duplicateMessages === skippedMessages),
        dispatchedMessages,
        provider: 'native',
        ...(duplicateMessages ? { duplicateMessages } : {}),
      };
    }

    return {
      status: 'queued',
      dispatchedMessages,
      provider: 'native',
      ...(handoffQueued ? { handoffQueued } : {}),
      ...(duplicateMessages ? { duplicateMessages } : {}),
    };
  }

  private async licensed(decision: { route?: { tenantId: string; companyId?: string } } | undefined): Promise<boolean> {
    const route = decision?.route;
    if (!this.licenses || !route?.companyId) return false;
    try {
      await requireValidLicense(this.licenses, { tenantId: route.tenantId, companyId: route.companyId });
      return true;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'BILLING_LICENSE_REQUIRED') return false;
      throw error;
    }
  }

  private buildReply(message: NormalizedWhatsAppMessage): string {
    if (message.type === 'audio') {
      return 'Recebi seu audio. A Sofia da DZ23 ja registrou sua mensagem e vai seguir o atendimento por aqui.';
    }

    if (message.type === 'image') {
      return 'Recebi sua imagem. A Sofia da DZ23 ja registrou o arquivo e vai seguir o atendimento por aqui.';
    }

    if (message.type === 'document') {
      return 'Recebi seu documento. A Sofia da DZ23 ja registrou o arquivo e vai seguir o atendimento por aqui.';
    }

    return 'Ola! Sou a Sofia da DZ23. Recebi sua mensagem e vou te ajudar por aqui.';
  }
}

function nativeSkipReasonCode(reason: string | undefined, onlyDuplicates: boolean): string {
  if (onlyDuplicates) {
    return 'SOFIA_NATIVE_DUPLICATE_IGNORED';
  }

  if (!reason) {
    return 'SOFIA_NATIVE_NO_DISPATCH';
  }

  return `SOFIA_NATIVE_${reason.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}`;
}

export type MetaWhatsAppPipelineLogger = {
  error: (details: Record<string, unknown>, message: string) => void;
};

export class MetaWhatsAppInboundPipeline implements SofiaWhatsAppPipeline {
  private readonly native: SofiaNativePipelineService;

  constructor(
    config: ConfigService,
    fetchImpl: typeof fetch = fetch,
    enterprise?: SofiaEnterpriseService,
    private readonly logger?: MetaWhatsAppPipelineLogger,
    licenses?: Pick<LicenseService, 'validateLicense'>,
  ) {
    this.native = new SofiaNativePipelineService(config, fetchImpl, enterprise, licenses);
  }

  async dispatch(event: NormalizedWhatsAppInboundEvent): Promise<SofiaWhatsAppDispatchResult> {
    try {
      return await this.native.dispatch(event);
    } catch (error: unknown) {
      // Só nome e código do erro: a mensagem pode trazer telefone, token ou conteúdo do cliente.
      this.logger?.error({
        code: 'SOFIA_PIPELINE_UNAVAILABLE',
        errorName: error instanceof Error ? error.name : typeof error,
        ...(error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string'
          ? { errorCode: (error as Error & { code: string }).code }
          : {}),
        messageCount: event.messages.length,
      }, 'Sofia WhatsApp pipeline failed.');
      return {
        status: 'failed',
        reasonCode: 'SOFIA_PIPELINE_UNAVAILABLE',
        dispatchedMessages: 0,
      };
    }
  }
}
