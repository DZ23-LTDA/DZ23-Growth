import { PlanLicenseRequiredError, requireValidLicense } from '../../../billing/usage/plan-limit.service.js';

import type { LicenseService } from '../../../billing/licenses/license.service.js';
import type { ConfigService } from '../../../config/config.service.js';
import type { IntegrationConnectionService } from '../../../integration-connections/index.js';
import type { SofiaEnterpriseService } from '../enterprise/index.js';
import { createSofiaChannelAdapter } from './sofia-channel.adapters.js';
import { hasSofiaAutomationMarker } from './sofia-channel-loop-guard.js';
import type {
  SofiaChannelInboundEvent,
  SofiaChannelProcessResult,
  SofiaExternalChannelProvider,
} from './sofia-channel.types.js';

export class SofiaChannelGateway {
  constructor(
    private readonly config: ConfigService,
    private readonly enterprise: SofiaEnterpriseService | undefined,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly integrationConnections: IntegrationConnectionService | undefined,
    /**
     * F0-G2 item 1 (DEC-65): sem licença válida nada sai pelo canal. Os caminhos de produção
     * (webhooks da Meta e da Evolution, chat web, API pública) passam `app.billing.licenses`.
     * F0-G3 item 1: obrigatório no tipo; se mesmo assim faltar em tempo de execução, `process`
     * recusa com 402 antes de qualquer decisão ou envio.
     */
    private readonly licenses: Pick<LicenseService, 'validateLicense'>,
  ) {}

  async process(
    event: SofiaChannelInboundEvent,
    options: { deferInboundCommit?: boolean } = {},
  ): Promise<SofiaChannelProcessResult> {
    if (event.messages.length === 0) {
      return baseResult(event.provider, 'skipped', 0, 'NO_MESSAGES');
    }

    if (
      (event.provider === 'meta_whatsapp' || event.provider === 'evolution')
      && event.messages.some((message) => hasSofiaAutomationMarker(message.text ?? message.media?.caption))
    ) {
      return baseResult(event.provider, 'skipped', 0, 'SOFIA_AUTOMATION_LOOP_GUARD');
    }

    // F0-G3 item 1: sem serviço de licença não há como conferir — recusa (fecha em falha)
    // antes de decidir, registrar ou chamar o provedor.
    if (!this.licenses) {
      throw new PlanLicenseRequiredError();
    }

    if (!this.enterprise) {
      return baseResult(event.provider, 'skipped', 0, 'SOFIA_ENTERPRISE_DISABLED');
    }

    const adapter = createSofiaChannelAdapter(
      event.provider,
      this.config,
      this.fetchImpl,
      this.integrationConnections,
    );
    let dispatchedMessages = 0;
    let handoffQueued = 0;
    let duplicateMessages = 0;
    let skippedMessages = 0;
    let failedMessages = 0;
    let firstSkipReason: string | undefined;
    let firstFailureReason: string | undefined;
    const replies: SofiaChannelProcessResult['replies'] = [];
    const licensedScopes = new Set<string>();

    for (const message of event.messages) {
      const enterpriseInput = {
        event,
        message,
        ...(options.deferInboundCommit ? { deferInboundCommit: true } : {}),
      };
      let decision;
      try {
        decision = await this.enterprise.process(enterpriseInput);
      } catch (error) {
        // Cota recusada por falta de licença: a entrada fica registrada, a resposta não sai.
        // F0-G3 item 2: rota sem empresa é recusada antes de qualquer efeito (nem a entrada).
        if (isLicenseRequired(error) && options.deferInboundCommit && event.resolvedRoute?.companyId) {
          await this.enterprise.recordInbound(enterpriseInput, event.resolvedRoute);
        }
        throw error;
      }
      if (decision.action === 'skip') {
        skippedMessages += 1;
        firstSkipReason ??= decision.reason;
        if (decision.reason === 'duplicate') {
          duplicateMessages += 1;
        }
        continue;
      }

      if (decision.action === 'handoff') {
        handoffQueued += 1;
      }

      try {
        await this.assertLicensed(decision.route, licensedScopes);
      } catch (error) {
        if (options.deferInboundCommit && decision.route.companyId) await this.enterprise.recordInbound(enterpriseInput, decision.route);
        throw error;
      }

      let delivery;
      try {
        delivery = await adapter.send({
          to: event.contactWaId ?? message.from,
          text: decision.replyText,
          messageType: 'text',
        }, event);
      } catch (error) {
        failedMessages += 1;
        firstFailureReason ??= sanitizeDeliveryFailure(error);
        await this.enterprise.recordDeliveryFailure(
          enterpriseInput,
          decision,
          firstFailureReason,
          'text',
        );
        continue;
      }
      if (delivery.status === 'failed') {
        failedMessages += 1;
        firstFailureReason ??= delivery.reasonCode ?? 'SOFIA_CHANNEL_DELIVERY_FAILED';
        await this.enterprise.recordDeliveryFailure(
          enterpriseInput,
          decision,
          delivery.reasonCode ?? 'SOFIA_CHANNEL_DELIVERY_FAILED',
          'text',
        );
        continue;
      }
      if (delivery.status === 'skipped' && delivery.reasonCode !== 'SOFIA_CHANNEL_INLINE_RESPONSE') {
        failedMessages += 1;
        firstFailureReason ??= delivery.reasonCode ?? 'SOFIA_CHANNEL_DELIVERY_SKIPPED';
        await this.enterprise.recordDeliveryFailure(
          enterpriseInput,
          decision,
          delivery.reasonCode ?? 'SOFIA_CHANNEL_DELIVERY_SKIPPED',
          'text',
        );
        continue;
      }
      const outboundMessageId = delivery.messageId ?? `${message.messageId}:reply`;

      if (options.deferInboundCommit) {
        await this.enterprise.recordInbound(enterpriseInput, decision.route);
      }

      await this.enterprise.recordOutbound(
        enterpriseInput,
        decision,
        outboundMessageId,
        'text',
      );

      dispatchedMessages += 1;
      replies.push({
        messageId: outboundMessageId,
        text: decision.replyText,
        delivery,
      });
    }

    if (dispatchedMessages === 0 && failedMessages > 0) {
      return {
        status: 'failed',
        provider: 'native',
        channelProvider: event.provider,
        dispatchedMessages,
        ...(handoffQueued ? { handoffQueued } : {}),
        ...(duplicateMessages ? { duplicateMessages } : {}),
        reasonCode: firstFailureReason ?? 'SOFIA_CHANNEL_DELIVERY_FAILED',
        replies,
      };
    }

    if (dispatchedMessages === 0 && skippedMessages > 0) {
      return {
        status: 'skipped',
        provider: 'native',
        channelProvider: event.provider,
        dispatchedMessages,
        ...(duplicateMessages ? { duplicateMessages } : {}),
        reasonCode: channelSkipReasonCode(firstSkipReason, duplicateMessages === skippedMessages),
        replies,
      };
    }

    return {
      status: 'queued',
      provider: 'native',
      channelProvider: event.provider,
      dispatchedMessages,
      ...(handoffQueued ? { handoffQueued } : {}),
      ...(duplicateMessages ? { duplicateMessages } : {}),
      replies,
    };
  }

  /** Rota sem empresa não tem licença a conferir: recusa (fecha em falha). Uma consulta por escopo. */
  private async assertLicensed(
    route: { tenantId: string; companyId?: string },
    checked: Set<string>,
  ): Promise<void> {
    if (!route.companyId) throw new PlanLicenseRequiredError();
    const key = `${route.tenantId}:${route.companyId}`;
    if (checked.has(key)) return;
    await requireValidLicense(this.licenses, { tenantId: route.tenantId, companyId: route.companyId });
    checked.add(key);
  }
}

function isLicenseRequired(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'BILLING_LICENSE_REQUIRED';
}

function baseResult(
  provider: SofiaExternalChannelProvider,
  status: SofiaChannelProcessResult['status'],
  dispatchedMessages: number,
  reasonCode?: string,
): SofiaChannelProcessResult {
  return {
    status,
    provider: 'native',
    channelProvider: provider,
    dispatchedMessages,
    ...(reasonCode ? { reasonCode } : {}),
    replies: [],
  };
}

function sanitizeDeliveryFailure(error: unknown): string {
  if (typeof error === 'object' && error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }

  return 'SOFIA_CHANNEL_DELIVERY_FAILED';
}

function channelSkipReasonCode(reason: string | undefined, onlyDuplicates: boolean): string {
  if (onlyDuplicates) {
    return 'SOFIA_CHANNEL_DUPLICATE_IGNORED';
  }

  if (!reason) {
    return 'SOFIA_CHANNEL_NO_DISPATCH';
  }

  return `SOFIA_CHANNEL_${reason.toUpperCase().replace(/[^A-Z0-9]+/gu, '_')}`;
}
