import { randomUUID } from 'node:crypto';

import {
  IndexMemoryDocumentUseCase,
  OllamaEmbeddingProvider,
  SearchMemoryUseCase,
  createQdrantMemoryService,
} from '../api/src/ai/memory/index.js';
import { ConfigService } from '../api/src/config/config.service.js';

const config = ConfigService.fromEnv(process.env);
const qdrant = createQdrantMemoryService(config);
const qdrantConfig = qdrant.getConfig();
const ollamaUrl = config.get('OLLAMA_URL');
const embeddingModel = config.get('OLLAMA_EMBEDDING_MODEL');

if (!ollamaUrl || !embeddingModel) throw new Error('SOFIA_RAG_OLLAMA_NOT_CONFIGURED');
if (!qdrantConfig.enabled) throw new Error('SOFIA_RAG_QDRANT_NOT_ENABLED');

const embeddings = new OllamaEmbeddingProvider({
  baseUrl: ollamaUrl,
  model: embeddingModel,
  vectorSize: qdrantConfig.vectorSize,
  timeoutMs: config.get('OLLAMA_TIMEOUT_MS'),
});
const index = new IndexMemoryDocumentUseCase(qdrant, embeddings);
const search = new SearchMemoryUseCase(qdrant, embeddings);
const suffix = randomUUID();
const tenantA = `runtime-proof-a-${suffix}`;
const tenantB = `runtime-proof-b-${suffix}`;
const companyA = `company-a-${suffix}`;
const companyB = `company-b-${suffix}`;
const documentA = randomUUID();
const documentB = randomUUID();
const markerA = `ALFA-${suffix}`;
const markerB = `BETA-${suffix}`;
const module = 'products';
const startedAt = performance.now();

try {
  const health = await qdrant.health();
  if (health.status !== 'connected') throw new Error('SOFIA_RAG_QDRANT_NOT_CONNECTED');

  await index.execute({ tenantId: tenantA, companyId: companyA, module, id: documentA, content: `${markerA} é o código privado do catálogo de restaurante.`, sensitivity: 'internal' });
  await index.execute({ tenantId: tenantB, companyId: companyB, module, id: documentB, content: `${markerB} é o código privado de outra empresa.`, sensitivity: 'internal' });

  const tenantAResults = await search.execute({ tenantId: tenantA, companyId: companyA, module, query: markerA, topK: 5, scoreThreshold: 0 });
  const tenantBResults = await search.execute({ tenantId: tenantB, companyId: companyB, module, query: markerB, topK: 5, scoreThreshold: 0 });
  if (!tenantAResults.some((item) => item.id === documentA && item.content.includes(markerA))) throw new Error('SOFIA_RAG_TENANT_A_RESULT_MISSING');
  if (!tenantBResults.some((item) => item.id === documentB && item.content.includes(markerB))) throw new Error('SOFIA_RAG_TENANT_B_RESULT_MISSING');
  if (tenantAResults.some((item) => item.content.includes(markerB)) || tenantBResults.some((item) => item.content.includes(markerA))) throw new Error('SOFIA_RAG_CROSS_TENANT_RESULT');

  console.log(JSON.stringify({
    ok: true,
    llmRuntime: 'ollama',
    embeddingModelConfigured: true,
    memoryProvider: health.provider,
    adapter: health.adapter,
    tenantAResultCount: tenantAResults.length,
    tenantBResultCount: tenantBResults.length,
    crossTenantResults: 0,
    durationMs: Math.round(performance.now() - startedAt),
  }));
} finally {
  await Promise.allSettled([
    qdrant.deleteDocument(tenantA, module, documentA),
    qdrant.deleteDocument(tenantB, module, documentB),
  ]);
  await Promise.allSettled([
    deleteCollection(qdrant.collectionName(tenantA, module)),
    deleteCollection(qdrant.collectionName(tenantB, module)),
  ]);
  await qdrant.shutdown();
}

async function deleteCollection(collectionName: string): Promise<void> {
  const response = await fetch(`${qdrantConfig.url.replace(/\/+$/u, '')}/collections/${encodeURIComponent(collectionName)}`, {
    method: 'DELETE',
    headers: qdrantConfig.apiKey ? { 'api-key': qdrantConfig.apiKey } : {},
    signal: AbortSignal.timeout(qdrantConfig.timeoutMs),
  });
  if (!response.ok && response.status !== 404) throw new Error('SOFIA_RAG_COLLECTION_CLEANUP_FAILED');
}
