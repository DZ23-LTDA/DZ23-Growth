import { api } from '@/lib/api';

import type { KnowledgeArticle } from '@/types/entities';

type ApiEnvelope<T> = { data: T };

export type KnowledgeTrainingResult = {
  article: KnowledgeArticle;
  memoryDocumentId: string;
  trainedAt: string;
};

export const knowledgeTrainingService = {
  async train(articleId: string): Promise<KnowledgeTrainingResult> {
    const response = await api.post<ApiEnvelope<KnowledgeTrainingResult>>(
      `/api/knowledge/${encodeURIComponent(articleId)}/train`,
      {},
      { retry: false, idempotencyKey: `knowledge-train:${articleId}`, skipGlobalErrorHandler: true },
    );
    return response.data;
  },
};
