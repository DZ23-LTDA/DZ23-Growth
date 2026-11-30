export type AiMemoryMetadata = Record<string, string | number | boolean | null>;

export type AiMemoryVector = number[];

export type AiMemoryCollection = {
  name: string;
  tenantId: string;
  module: string;
};

export type AiMemoryDocument = {
  id: string;
  tenantId: string;
  module: string;
  content: string;
  metadata: AiMemoryMetadata;
  vector: AiMemoryVector;
};

export type AiMemorySearchQuery = {
  tenantId: string;
  module: string;
  query: string;
  topK?: number;
  scoreThreshold?: number;
};

export type AiMemorySearchResult = {
  id: string;
  score: number;
  content: string;
  metadata: AiMemoryMetadata;
};
