import type { FinanceScope } from '../../finance/ledger/ledger.types.js';
import type { ExtractionPatch, ExtractionRecord, ExtractionRepository, NewExtraction } from './extraction.repository.js';

const LIVE = new Set<ExtractionRecord['status']>(['lendo', 'aguardando_conferencia', 'confirmada']);
const keyOf = (scope: FinanceScope, id: string) => `${scope.tenantId}\n${scope.companyId}\n${id}`;

/** Para o app de teste e os testes de regra. Não prova trava nem transação: isso é do teste com Postgres. */
export class InMemoryExtractionRepository implements ExtractionRepository<unknown> {
  private readonly rows = new Map<string, ExtractionRecord>();
  private readonly notes = new Set<string>();

  size(): number {
    return this.rows.size;
  }

  addReceivedNotePayable(scope: FinanceScope, accessKey: string): void {
    this.notes.add(keyOf(scope, accessKey));
  }

  async start(_tx: unknown, scope: FinanceScope, input: NewExtraction, at: string): Promise<{ created: boolean; record: ExtractionRecord }> {
    for (const [key, row] of this.rows) if (key.startsWith(keyOf(scope, '')) && row.sha256 === input.sha256 && LIVE.has(row.status)) return { created: false, record: structuredClone(row) };
    const record: ExtractionRecord = { ...input, status: 'lendo', attempt: 1, reader: null, fields: [], installments: [], messageCode: null, documentId: null, documentRefs: [], previewHash: null,
      createdAt: at, updatedAt: at, concludedBy: null, concludedAt: null };
    this.rows.set(keyOf(scope, input.id), record);
    return { created: true, record: structuredClone(record) };
  }

  async find(_tx: unknown, scope: FinanceScope, id: string): Promise<ExtractionRecord | null> {
    return structuredClone(this.rows.get(keyOf(scope, id)) ?? null);
  }

  async update(_tx: unknown, scope: FinanceScope, expected: Pick<ExtractionRecord, 'id' | 'status' | 'attempt'>, patch: ExtractionPatch, at: string): Promise<ExtractionRecord | null> {
    const row = this.rows.get(keyOf(scope, expected.id));
    if (!row || row.status !== expected.status || row.attempt !== expected.attempt) return null;
    const next: ExtractionRecord = { ...row, ...structuredClone(patch), updatedAt: at };
    this.rows.set(keyOf(scope, expected.id), next);
    return structuredClone(next);
  }

  async lockRefs(): Promise<void> {}

  async confirmedWithRefs(_tx: unknown, scope: FinanceScope, refs: readonly string[], exceptId: string): Promise<boolean> {
    return [...this.rows].some(([key, row]) => key.startsWith(keyOf(scope, '')) && row.id !== exceptId && row.status === 'confirmada' && row.documentRefs.some((ref) => refs.includes(ref)));
  }

  async receivedNoteHasPayable(_tx: unknown, scope: FinanceScope, accessKey: string): Promise<boolean> {
    return this.notes.has(keyOf(scope, accessKey));
  }
}
