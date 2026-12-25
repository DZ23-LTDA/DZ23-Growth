import type {
  CompanyScope, DefinitionChangeOutcome, DefinitionContentChange, DefinitionCreateOutcome, DefinitionsRepository, NewDefinition, StoredDefinition,
  StoredDefinitionVersion,
} from './definitions.repository.js';

/*
 * F6-D1: repositório das definições EM MEMÓRIA (testes e desenvolvimento sem banco). Mesmo contrato do Postgres:
 * - cada empresa tem o seu espaço (id de outra empresa = inexistente, como o RLS);
 * - a transação trabalha numa CÓPIA e só publica no fim (tudo ou nada: se a trilha falhar, nada fica);
 * - criar grava a definição e a versão 1 juntas; mudar o conteúdo grava a versão nova e exige `version = expectedVersion`;
 * - nome único por dono entre as não arquivadas, sem diferenciar maiúsculas; chave de idempotência única por dono.
 * Nenhuma linha é apagada (arquivar = marcar `archivedAt`).
 */

interface CompanyState {
  definitions: Map<string, StoredDefinition>;
  versions: StoredDefinitionVersion[];
}

export interface InMemoryDefinitionsTx {
  readonly key: string;
  readonly state: CompanyState;
}

const keyOf = (scope: CompanyScope): string => `${scope.tenantId}\u0000${scope.companyId}`;
const copyDefinition = (definition: StoredDefinition): StoredDefinition => ({ ...definition, definition: structuredClone(definition.definition) });
const copyState = (state: CompanyState): CompanyState => ({
  definitions: new Map([...state.definitions].map(([id, definition]) => [id, copyDefinition(definition)])),
  versions: state.versions.map((version) => ({ ...version, definition: structuredClone(version.definition) })),
});
const sameName = (left: string, right: string): boolean => left.toLocaleLowerCase('pt-BR') === right.toLocaleLowerCase('pt-BR');

export class InMemoryDefinitionsRepository implements DefinitionsRepository<InMemoryDefinitionsTx> {
  readonly persistent = false;
  private readonly companies = new Map<string, CompanyState>();
  /** A última transação aberta (os testes conferem que a trilha recebeu a MESMA). */
  lastTransaction: InMemoryDefinitionsTx | null = null;

  async transaction<T>(scope: CompanyScope, work: (tx: InMemoryDefinitionsTx) => Promise<T>): Promise<T> {
    const key = keyOf(scope);
    const tx: InMemoryDefinitionsTx = { key, state: copyState(this.companies.get(key) ?? { definitions: new Map(), versions: [] }) };
    this.lastTransaction = tx;
    const result = await work(tx);
    this.companies.set(key, tx.state);
    return result;
  }

  async findDefinition(tx: InMemoryDefinitionsTx, scope: CompanyScope, id: string): Promise<StoredDefinition | null> {
    this.assertScope(tx, scope);
    const found = tx.state.definitions.get(id);
    return found ? copyDefinition(found) : null;
  }

  async findDefinitionByKey(tx: InMemoryDefinitionsTx, scope: CompanyScope, ownerId: string, idempotencyKey: string): Promise<StoredDefinition | null> {
    this.assertScope(tx, scope);
    const found = [...tx.state.definitions.values()].find((definition) => definition.ownerId === ownerId && definition.idempotencyKey === idempotencyKey);
    return found ? copyDefinition(found) : null;
  }

  async listDefinitions(tx: InMemoryDefinitionsTx, scope: CompanyScope, filter: { actorId: string; includeOthersPrivate: boolean }): Promise<StoredDefinition[]> {
    this.assertScope(tx, scope);
    return [...tx.state.definitions.values()]
      .filter((definition) => definition.archivedAt === null
        && (definition.ownerId === filter.actorId || definition.visibility === 'empresa' || filter.includeOthersPrivate))
      .sort((left, right) => left.name.toLocaleLowerCase('pt-BR').localeCompare(right.name.toLocaleLowerCase('pt-BR'), 'pt-BR') || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .map(copyDefinition);
  }

  async createDefinition(tx: InMemoryDefinitionsTx, scope: CompanyScope, input: NewDefinition): Promise<DefinitionCreateOutcome> {
    this.assertScope(tx, scope);
    const all = [...tx.state.definitions.values()];
    if (input.idempotencyKey !== null && all.some((definition) => definition.ownerId === input.ownerId && definition.idempotencyKey === input.idempotencyKey)) {
      return { kind: 'idempotency_taken' };
    }
    if (all.some((definition) => definition.ownerId === input.ownerId && definition.archivedAt === null && sameName(definition.name, input.name))) return { kind: 'name_taken' };
    const at = input.at.toISOString();
    const definition: StoredDefinition = {
      id: input.id, tenantId: scope.tenantId, companyId: scope.companyId, ownerId: input.ownerId, name: input.name, description: input.description,
      datasetKey: input.datasetKey, definition: structuredClone(input.definition), version: 1, visibility: 'privada',
      idempotencyKey: input.idempotencyKey, requestFingerprint: input.requestFingerprint, archivedAt: null, createdAt: at, updatedAt: at,
      createdBy: input.actorId, updatedBy: null,
    };
    tx.state.definitions.set(definition.id, definition);
    tx.state.versions.push({ definitionId: definition.id, version: 1, datasetKey: input.datasetKey, definition: structuredClone(input.definition), createdAt: at, createdBy: input.actorId });
    return { kind: 'created', definition: copyDefinition(definition) };
  }

  async changeDefinition(tx: InMemoryDefinitionsTx, scope: CompanyScope, id: string, change: DefinitionContentChange): Promise<DefinitionChangeOutcome> {
    this.assertScope(tx, scope);
    const current = tx.state.definitions.get(id);
    if (!current || current.archivedAt !== null) return { kind: 'not_found' };
    if (current.version !== change.expectedVersion) return { kind: 'version_conflict' };
    const clash = [...tx.state.definitions.values()]
      .some((other) => other.id !== id && other.ownerId === current.ownerId && other.archivedAt === null && sameName(other.name, change.name));
    if (clash) return { kind: 'name_taken' };
    const at = change.at.toISOString();
    const next: StoredDefinition = {
      ...current, name: change.name, description: change.description, datasetKey: change.datasetKey, definition: structuredClone(change.definition),
      version: current.version + 1, visibility: change.visibility, updatedAt: at, updatedBy: change.actorId,
    };
    tx.state.definitions.set(id, next);
    tx.state.versions.push({ definitionId: id, version: next.version, datasetKey: next.datasetKey, definition: structuredClone(next.definition), createdAt: at, createdBy: change.actorId });
    return { kind: 'changed', definition: copyDefinition(next) };
  }

  async shareDefinition(tx: InMemoryDefinitionsTx, scope: CompanyScope, id: string, input: { expectedVersion: number; actorId: string; at: Date }): Promise<DefinitionChangeOutcome> {
    this.assertScope(tx, scope);
    const current = tx.state.definitions.get(id);
    if (!current || current.archivedAt !== null) return { kind: 'not_found' };
    if (current.version !== input.expectedVersion) return { kind: 'version_conflict' };
    const next: StoredDefinition = { ...current, visibility: 'empresa', updatedAt: input.at.toISOString(), updatedBy: input.actorId };
    tx.state.definitions.set(id, next);
    return { kind: 'changed', definition: copyDefinition(next) };
  }

  async archiveDefinition(tx: InMemoryDefinitionsTx, scope: CompanyScope, id: string, input: { actorId: string; at: Date }): Promise<StoredDefinition | null> {
    this.assertScope(tx, scope);
    const current = tx.state.definitions.get(id);
    if (!current) return null;
    if (current.archivedAt !== null) return copyDefinition(current);
    const at = input.at.toISOString();
    const next: StoredDefinition = { ...current, archivedAt: at, updatedAt: at, updatedBy: input.actorId };
    tx.state.definitions.set(id, next);
    return copyDefinition(next);
  }

  async definitionVersions(tx: InMemoryDefinitionsTx, scope: CompanyScope, id: string): Promise<StoredDefinitionVersion[]> {
    this.assertScope(tx, scope);
    return tx.state.versions.filter((version) => version.definitionId === id).map((version) => ({ ...version, definition: structuredClone(version.definition) }));
  }

  /* Leituras dos testes (fora de transação). */

  count(scope: CompanyScope): number {
    return this.companies.get(keyOf(scope))?.definitions.size ?? 0;
  }

  versionCount(scope: CompanyScope): number {
    return this.companies.get(keyOf(scope))?.versions.length ?? 0;
  }

  versionsOf(scope: CompanyScope, id: string): StoredDefinitionVersion[] {
    return (this.companies.get(keyOf(scope))?.versions ?? []).filter((version) => version.definitionId === id)
      .map((version) => ({ ...version, definition: structuredClone(version.definition) }));
  }

  private assertScope(tx: InMemoryDefinitionsTx, scope: CompanyScope): void {
    if (tx.key !== keyOf(scope)) throw new Error('REPORT_DEFINITIONS_TX_SCOPE_MISMATCH');
  }
}
