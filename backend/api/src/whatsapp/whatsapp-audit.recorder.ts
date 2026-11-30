import type { WhatsAppAuditRecord, WhatsAppAuditRecorder } from './whatsapp.types.js';
import type { FastifyBaseLogger } from 'fastify';

export class LoggerWhatsAppAuditRecorder implements WhatsAppAuditRecorder {
  constructor(private readonly logger: FastifyBaseLogger) {}

  async record(event: WhatsAppAuditRecord): Promise<void> {
    this.logger.info({
      event: 'whatsapp_audit',
      action: event.action,
      status: event.status,
      provider: event.provider,
      requestId: event.requestId,
      messageCount: event.messageCount,
      messageTypes: event.messageTypes,
      phoneNumberId: event.phoneNumberId,
      reasonCode: event.reasonCode,
      rawEventHash: event.rawEventHash,
      latencyMs: event.latencyMs,
    });
  }
}
