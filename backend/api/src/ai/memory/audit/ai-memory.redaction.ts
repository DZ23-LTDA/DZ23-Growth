import type { AiMemoryMetadata } from '../documents/ai-memory.types.js';
import type { AiMemoryAuditEvent, AiMemoryAuditPayload } from './ai-memory-audit.types.js';

const redactions: Array<[RegExp, string]> = [
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, '[redacted-email]'],
  [/\b(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?(?:9\s?)?\d{4}[-\s]?\d{4}\b/gu, '[redacted-phone]'],
  [/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/gu, '[redacted-document]'],
  [/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/gu, '[redacted-document]'],
  [/\b(?:token|api[_-]?key|password|secret|authorization)\s*[:=]\s*\S+/giu, '[redacted-secret]'],
];

const sensitiveMetadataFragments = ['password', 'secret', 'token', 'apiKey', 'api_key', 'authorization', 'cookie'];
const maxUserAgentLength = 240;
const UUID_VALUE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export function redactAiMemoryContent(content: string): string {
  return redactions.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), content);
}

export function redactAiMemoryMetadata(metadata: AiMemoryMetadata = {}): AiMemoryMetadata {
  return Object.fromEntries(
    Object.entries(metadata).map(([key, value]) => {
      if (isSensitiveMetadataKey(key)) {
        return [key, '[redacted]'];
      }

      // UUID é identificador: a máscara de telefone comia trechos como 4222-8222.
      if (typeof value === 'string' && !UUID_VALUE.test(value)) {
        return [key, redactAiMemoryContent(value)];
      }

      return [key, value];
    }),
  );
}

export function metadataKeys(metadata: AiMemoryMetadata = {}): string[] {
  return Object.keys(metadata).sort();
}

export function sanitizeAiMemoryAuditPayload(payload: AiMemoryAuditPayload): AiMemoryAuditPayload {
  return {
    tenantId: payload.tenantId,
    module: payload.module,
    metadataKeys: [...new Set(payload.metadataKeys)].sort(),
    ...(payload.companyId ? { companyId: payload.companyId } : {}),
    ...(payload.userId ? { userId: payload.userId } : {}),
    ...(payload.requestId ? { requestId: payload.requestId } : {}),
    ...(payload.actorRole ? { actorRole: payload.actorRole } : {}),
    ...(payload.ip ? { ip: payload.ip } : {}),
    ...(payload.userAgent ? { userAgent: sanitizeUserAgent(payload.userAgent) } : {}),
    ...(payload.allowedModule ? { allowedModule: payload.allowedModule } : {}),
    ...(payload.sensitivity ? { sensitivity: payload.sensitivity } : {}),
    ...(payload.memoryDocumentId ? { memoryDocumentId: payload.memoryDocumentId } : {}),
    ...(payload.collectionName ? { collectionName: payload.collectionName } : {}),
    ...(payload.sourceObjectKey ? { sourceObjectKey: payload.sourceObjectKey } : {}),
    ...(payload.queryHash ? { queryHash: payload.queryHash } : {}),
    ...(payload.contentPreview ? { contentPreview: redactAiMemoryContent(payload.contentPreview).slice(0, 160) } : {}),
    ...(typeof payload.resultCount === 'number' ? { resultCount: payload.resultCount } : {}),
    ...(typeof payload.topK === 'number' ? { topK: payload.topK } : {}),
    ...(typeof payload.scoreThreshold === 'number' ? { scoreThreshold: payload.scoreThreshold } : {}),
    ...(payload.code ? { code: payload.code } : {}),
    ...(payload.reason ? { reason: redactAiMemoryContent(payload.reason).slice(0, 240) } : {}),
  };
}

function sanitizeUserAgent(userAgent: string): string {
  return userAgent.replace(/[\r\n\t]/gu, ' ').trim().slice(0, maxUserAgentLength);
}

export function sanitizeAiMemoryAuditEvent(event: AiMemoryAuditEvent): AiMemoryAuditEvent {
  return {
    id: event.id,
    action: event.action,
    status: event.status,
    occurredAt: event.occurredAt,
    payload: sanitizeAiMemoryAuditPayload(event.payload),
  };
}

function isSensitiveMetadataKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return sensitiveMetadataFragments.some((fragment) => normalized.includes(fragment.toLowerCase()));
}
