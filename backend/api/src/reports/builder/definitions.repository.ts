/*
 * F6-D1 (REQ-F6-011; ADR-0009 §2.7): a PORTA do repositório das definições do construtor (`report_definitions` +
 * `report_definition_versions`, migração 20261221000200 da B1). Só tipos e o contrato: este arquivo fica em
 * `reports/builder/`, pasta que o `f6-relatorios-so-leem.test.ts` vigia ("relatório só lê"), então NENHUMA escrita mora
 * aqui. A gravação no Postgres está em `reports/views/views.repository.ts` (`postgresDefinitionsRepository`), fora das pastas
 * vigiadas, e só nas tabelas `report_*`; a de teste, em `in-memory-definitions.repository.ts` (memória, sem banco).
 *
 * Regras que todo repositório cumpre (provadas em `f6-construtor.integration.test.ts` no Postgres e nos testes de serviço):
 * - escopo da empresa SEMPRE (RLS no banco; mapa por inquilino/empresa na memória): id de outra empresa = inexistente;
 * - criar grava a definição E a versão 1 na MESMA transação (exportação e agendamento apontam para a versão — B1);
 * - mudar o conteúdo grava a versão nova (só-inserção) e sobe `version` só se `version = expectedVersion`;
 * - o UPDATE só toca as colunas que a B1 liberou ao `dz23_app`: name, description, dataset_key, definition, version,
 *   visibility, archived_at, updated_at, updated_by (nunca dono, escopo, autoria nem chave de envio);
 * - apagar = arquivar (`archived_at`); nada é apagado.
 */

export type ReportVisibility = 'privada' | 'empresa';

export const REPORT_VISIBILITIES: readonly ReportVisibility[] = Object.freeze(['privada', 'empresa'] as const);

export interface CompanyScope {
  tenantId: string;
  companyId: string;
}

export interface StoredDefinition {
  id: string;
  tenantId: string;
  companyId: string;
  ownerId: string;
  name: string;
  description: string | null;
  datasetKey: string;
  /** A definição NORMALIZADA (saída do zod: padrões preenchidos), nunca o texto cru do pedido. */
  definition: Record<string, unknown>;
  version: number;
  visibility: ReportVisibility;
  idempotencyKey: string | null;
  /** SHA-256 (hex) do corpo normalizado que criou a definição com a chave. */
  requestFingerprint: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface StoredDefinitionVersion {
  definitionId: string;
  version: number;
  datasetKey: string;
  definition: Record<string, unknown>;
  createdAt: string;
  createdBy: string;
}

export interface NewDefinition {
  id: string;
  ownerId: string;
  name: string;
  description: string | null;
  datasetKey: string;
  definition: Record<string, unknown>;
  idempotencyKey: string | null;
  requestFingerprint: string | null;
  actorId: string;
  at: Date;
}

/** O conteúdo novo inteiro (o serviço já juntou o que mudou com o que estava). Sobe a versão e grava a linha da versão. */
export interface DefinitionContentChange {
  expectedVersion: number;
  name: string;
  description: string | null;
  datasetKey: string;
  definition: Record<string, unknown>;
  visibility: ReportVisibility;
  actorId: string;
  at: Date;
}

export type DefinitionCreateOutcome =
  | { kind: 'created'; definition: StoredDefinition }
  /** A chave de idempotência já existe para este dono (corrida): o serviço relê e compara a impressão. */
  | { kind: 'idempotency_taken' }
  /** Já há uma definição NÃO arquivada do mesmo dono com o mesmo nome (sem diferenciar maiúsculas). */
  | { kind: 'name_taken' };

export type DefinitionChangeOutcome =
  | { kind: 'changed'; definition: StoredDefinition }
  | { kind: 'version_conflict' }
  | { kind: 'name_taken' }
  | { kind: 'not_found' };

export interface DefinitionsRepository<Tx> {
  /** `true` quando o `tx` é uma transação do Postgres (a trilha vai na mesma transação). */
  readonly persistent: boolean;
  /** UMA transação da empresa (escrita); tudo ou nada. */
  transaction<T>(scope: CompanyScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** A definição pelo id, arquivada ou não; de outra empresa → `null`. */
  findDefinition(tx: Tx, scope: CompanyScope, id: string): Promise<StoredDefinition | null>;
  findDefinitionByKey(tx: Tx, scope: CompanyScope, ownerId: string, idempotencyKey: string): Promise<StoredDefinition | null>;
  /**
   * As não arquivadas que a pessoa vê: as próprias + as da empresa (+ as privadas de outras pessoas quando
   * `includeOthersPrivate`, para quem edita qualquer uma). Ordem: nome sem maiúsculas, depois id.
   */
  listDefinitions(tx: Tx, scope: CompanyScope, filter: { actorId: string; includeOthersPrivate: boolean }): Promise<StoredDefinition[]>;
  createDefinition(tx: Tx, scope: CompanyScope, input: NewDefinition): Promise<DefinitionCreateOutcome>;
  changeDefinition(tx: Tx, scope: CompanyScope, id: string, change: DefinitionContentChange): Promise<DefinitionChangeOutcome>;
  /** Compartilha com a empresa SEM mudar a versão (o conteúdo é o mesmo da prévia); só se `version = expectedVersion`. */
  shareDefinition(tx: Tx, scope: CompanyScope, id: string, input: { expectedVersion: number; actorId: string; at: Date }): Promise<DefinitionChangeOutcome>;
  /** Arquiva (se ainda não estiver). Devolve a linha como ficou; inexistente → `null`. */
  archiveDefinition(tx: Tx, scope: CompanyScope, id: string, input: { actorId: string; at: Date }): Promise<StoredDefinition | null>;
  definitionVersions(tx: Tx, scope: CompanyScope, id: string): Promise<StoredDefinitionVersion[]>;
}
