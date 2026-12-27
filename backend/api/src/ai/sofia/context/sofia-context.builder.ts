import { isValidSofiaScore } from '../policies/sofia-memory-policy.js';

import type { SofiaMemoryEngine } from '../memory/sofia-memory.engine.js';
import type { SofiaContextItem, SofiaMemorySearchInput } from '../memory/sofia-memory.types.js';

export type SofiaContextBuilderInput = Pick<
  SofiaMemorySearchInput,
  'tenantId' | 'companyId' | 'module' | 'query' | 'topK' | 'scoreThreshold' | 'tenantContext'
>;

export class SofiaContextBuilder {
  constructor(private readonly memory: SofiaMemoryEngine) {}

  async build(input: SofiaContextBuilderInput): Promise<SofiaContextItem[]> {
    const results = await this.memory.search({
      ...input,
      scope: input.companyId ? 'company' : 'tenant',
    });

    return results
      .filter((result): result is typeof result & { content: string; score: number } => (
        typeof result.content === 'string' && typeof result.score === 'number' && isValidSofiaScore(result.score)
      ))
      .sort((left, right) => right.score - left.score)
      .map((result) => ({
        content: result.content,
        score: result.score,
        source: result.source,
        metadata: result.metadata,
        ...(result.documentKey ? { documentKey: result.documentKey } : {}),
      }));
  }
}
