import type { AiMemoryCollection } from '../documents/ai-memory.types.js';

const safeSegmentPattern = /^[a-zA-Z0-9_-]+$/;

export function buildAiMemoryCollectionName(prefix: string, tenantId: string, module: string): AiMemoryCollection {
  const safePrefix = safeSegment('prefix', prefix);
  const safeTenantId = safeSegment('tenantId', tenantId);
  const safeModule = safeSegment('module', module);

  return {
    name: `${safePrefix}_${safeTenantId}_${safeModule}`,
    tenantId: safeTenantId,
    module: safeModule,
  };
}

export function safeSegment(name: string, value: string): string {
  const segment = value.trim();

  if (
    segment.length === 0
    || segment.includes('..')
    || segment.includes('/')
    || segment.includes('\\')
    || !safeSegmentPattern.test(segment)
  ) {
    throw new Error(`${name} contains an invalid collection segment.`);
  }

  return segment;
}
