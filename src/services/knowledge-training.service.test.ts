import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '@/lib/api';
import { knowledgeTrainingService } from '@/services/knowledge-training.service';

vi.mock('@/lib/api', () => ({ api: { post: vi.fn() } }));

describe('knowledgeTrainingService', () => {
  beforeEach(() => vi.mocked(api.post).mockReset());

  it('uses the authenticated server-side training contract without automatic POST retries', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({
      data: {
        article: { id: 'article-1', title: 'Política', category: 'Suporte', tags: [], content: 'Conteúdo', status: 'Publicado', createdAt: '2026-07-26T00:00:00.000Z' },
        memoryDocumentId: '019fa03a-209b-76f1-ad22-f7d48f940f61',
        trainedAt: '2026-07-26T01:00:00.000Z',
      },
    });

    await expect(knowledgeTrainingService.train('article-1')).resolves.toMatchObject({
      memoryDocumentId: '019fa03a-209b-76f1-ad22-f7d48f940f61',
    });
    expect(api.post).toHaveBeenCalledWith(
      '/api/knowledge/article-1/train',
      {},
      expect.objectContaining({ retry: false, idempotencyKey: 'knowledge-train:article-1' }),
    );
  });
});
