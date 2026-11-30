import { classifyDispatchFailure, OmnichannelOutboundDispatcher, OutboundDispatchError } from './outbound-dispatch.service.js';

import type { ChannelOutboxLease, OmnichannelRepository, OutboundDispatchLeaseStore } from './omnichannel.repository.js';
import type { OmnichannelOutboxEffectContext } from './omnichannel-outbox.worker.js';
import type { ChannelProviderRegistry } from './omnichannel.service.js';

/**
 * Efeito do worker interno da API (modo `api`). F0-D8c (DEC-52): o envio passa pelo mesmo
 * dispatcher da rota interna (begin/finish na linha), então vale a mesma regra "no máximo uma
 * vez": um lease recuperado nunca reenvia um envio começado sem id do provedor.
 */
export function createOmnichannelOutboxProcessor(
  repository: OmnichannelRepository & OutboundDispatchLeaseStore,
  providers: ChannelProviderRegistry,
  now: () => Date = () => new Date(),
  logger?: { warn?(data: Record<string, unknown>, message: string): void },
) {
  const dispatcher = new OmnichannelOutboundDispatcher(repository, repository, providers, now);
  return async (record: ChannelOutboxLease, _context: OmnichannelOutboxEffectContext) => {
    if (record.effect === 'inbound_received') return;
    try {
      const result = await dispatcher.dispatch({ id: record.id, leaseToken: record.leaseToken });
      // F0-D8d: já enviado e sem mensagem para correlacionar: conclui, mas deixa registro (só ids).
      if (result.status === 'already_sent' && !result.correlated) {
        logger?.warn?.({ event: 'omnichannel_outbox.already_sent_uncorrelated', outboxId: record.id, messageId: record.messageId,
          correlationId: record.correlationId, tenantId: record.tenantId, companyId: record.companyId }, 'already sent dispatch has no message to correlate');
      }
    } catch (error) {
      if (!(error instanceof OutboundDispatchError)) {
        // Erro inesperado depois do begin: resultado desconhecido, não libera reenvio.
        throw Object.assign(new Error('OUTBOX_DISPATCH_UNEXPECTED'), { name: 'OutboxDispatchFailed', reasonCode: 'OUTBOX_DISPATCH_UNEXPECTED', awaitResult: true });
      }
      // F0-D8e: hoje o dispatcher só lança 409/422/500/503, mas um 4xx de configuração
      // (400/401/403/404) futuro não pode cair em "sem marca" (falha que gasta tentativa e
      // poderia devolver à fila): pausa o worker como na rota dedicada e devolve a linha.
      // Todo 4xx sai com exatamente uma marca (teste omnichannel-d8e-worker).
      const handling = classifyDispatchFailure(error.statusCode, error.code);
      const reasonCode = error.reasonCode ?? error.code;
      throw Object.assign(new Error(reasonCode), {
        name: 'OutboxDispatchFailed', reasonCode,
        ...(handling === 'lease_lost' ? { leaseLost: true } : {}),
        ...(handling === 'uncertain' ? { uncertain: true } : {}),
        ...(handling === 'permanent' ? { permanent: true } : {}),
        ...(handling === 'await' ? { awaitResult: true } : {}),
        ...(handling === 'config' ? { configError: true } : {}),
      });
    }
  };
}
