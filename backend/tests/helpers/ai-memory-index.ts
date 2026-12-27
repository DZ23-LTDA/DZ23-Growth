import type { AiMemoryDocument, AiMemorySearchResult, QdrantClientAdapter } from '../../api/src/ai/memory/index.js';

/** Índice da memória da Sofia em memória, com a exclusão por chave e por dono. `down` simula o índice fora do ar. */
export class MemoryIndex implements QdrantClientAdapter {
  readonly documents = new Map<string, AiMemoryDocument[]>();
  down = false;
  all() { return [...this.documents.values()].flat().map((item) => item.content).join('\n'); }
  async health() { return { status: 'connected' as const, provider: 'qdrant' as const, checkedAt: new Date().toISOString() }; }
  async collectionExists(name: string) { if (this.down) throw new Error('indice fora do ar'); return this.documents.has(name); }
  async createCollection(input: { collectionName: string }) { this.documents.set(input.collectionName, []); }
  async upsertDocument(name: string, document: AiMemoryDocument) { this.documents.set(name, [...(this.documents.get(name) ?? []), document]); }
  async deleteDocument(name: string, id: string) { this.documents.set(name, (this.documents.get(name) ?? []).filter((item) => item.id !== id)); }
  async deleteWhere(name: string, filter: { tenantId: string; companyId?: string; documentId?: string; metadata?: Record<string, string> }) {
    const before = this.documents.get(name) ?? [];
    const kept = before.filter((item) => !(
      (filter.companyId === undefined || (item.metadata.tenantId === filter.tenantId && item.metadata.companyId === filter.companyId))
      && (filter.documentId === undefined || item.id === filter.documentId)
      && Object.entries(filter.metadata ?? {}).every(([key, value]) => item.metadata[key] === value)));
    this.documents.set(name, kept);
    return before.length - kept.length;
  }
  async search(input: { collectionName: string }): Promise<AiMemorySearchResult[]> {
    return (this.documents.get(input.collectionName) ?? []).map((item) => ({ id: item.id, score: 0.95, content: item.content, metadata: item.metadata }));
  }
  async shutdown() { return undefined; }
}
