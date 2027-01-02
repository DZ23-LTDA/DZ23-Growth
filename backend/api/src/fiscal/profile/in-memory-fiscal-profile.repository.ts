/**
 * F4-C2: repositório em memória do perfil fiscal e das regras por operação (testes e app de teste). Mesmas regras do
 * banco: o instante de gravação e de fechamento vem do relógio INJETADO (o do banco é o da transação); a versão
 * corrente só é fechada uma vez; nada é apagado; versão N só depois de fechar a N−1.
 */
import { randomUUID } from 'node:crypto';

import { instantKey } from '../tax-rules/index.js';
import { FiscalProfileError } from './fiscal-profile.types.js';

import type { TaxClock } from '../tax-rules/index.js';
import type { FiscalProfileBackend, FiscalProfileRepository, NewOperationRuleRow, NewProfileRow, OperationRuleRow, ProfileRow } from './fiscal-profile.repository.js';
import type { FiscalProfileScope } from './fiscal-profile.types.js';

type Scoped<T> = T & { tenantId: string; companyId: string };

const sameScope = (row: { tenantId: string; companyId: string }, scope: FiscalProfileScope) =>
  row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const knownAtFilter = (knownAt: string | null) => (row: { recordedAt: string; supersededAt: string | null }) => (knownAt === null
  ? row.supersededAt === null
  : instantKey(row.recordedAt) <= instantKey(knownAt) && (row.supersededAt === null || instantKey(knownAt) < instantKey(row.supersededAt)));
const strip = <T extends { tenantId: string; companyId: string }>({ tenantId: _tenant, companyId: _company, ...rest }: T) => structuredClone(rest);

export class InMemoryFiscalProfileRepository implements FiscalProfileRepository<unknown> {
  private readonly establishments = new Set<string>();
  private readonly profiles: Array<Scoped<ProfileRow>> = [];
  private readonly rules: Array<Scoped<OperationRuleRow>> = [];
  /** A-07: fila da trava "instalar padrão" por empresa e quem solta cada trava no fim da transação em memória. */
  private readonly defaultsQueue = new Map<string, Promise<void>>();
  private readonly releases = new Map<object, Array<() => void>>();

  constructor(private readonly clock: TaxClock) {}

  /** Fim da transação em memória: solta as travas que ela pegou (no banco, o fim da transação solta a trava). */
  endTransaction(tx: object): void {
    for (const release of this.releases.get(tx) ?? []) release();
    this.releases.delete(tx);
  }

  async lockOperationRuleDefaults(tx: unknown, scope: FiscalProfileScope): Promise<void> {
    const key = `${scope.tenantId}|${scope.companyId}`;
    const previous = this.defaultsQueue.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    this.defaultsQueue.set(key, previous.then(() => mine));
    const owner = tx as object;
    this.releases.set(owner, [...(this.releases.get(owner) ?? []), release]);
    await previous;
  }

  /** Cadastra um estabelecimento da empresa (no banco: `company_establishments`, A3). */
  addEstablishment(scope: FiscalProfileScope, establishmentId: string): void {
    this.establishments.add(`${scope.tenantId}|${scope.companyId}|${establishmentId}`);
  }

  private instant(): string {
    return instantKey(this.clock.now()).replace(/(\.\d{3})\d{3}Z$/u, '$1Z');
  }

  async establishmentExists(_tx: unknown, scope: FiscalProfileScope, establishmentId: string): Promise<boolean> {
    return this.establishments.has(`${scope.tenantId}|${scope.companyId}|${establishmentId}`);
  }

  async profileRows(_tx: unknown, scope: FiscalProfileScope, establishmentId: string, knownAt: string | null): Promise<ProfileRow[]> {
    return this.profiles.filter((row) => sameScope(row, scope) && row.establishmentId === establishmentId).filter(knownAtFilter(knownAt))
      .sort((a, b) => a.validFrom.localeCompare(b.validFrom)).map(strip);
  }

  async profileRowsOf(tx: unknown, scope: FiscalProfileScope, establishmentIds: readonly string[], knownAt: string | null): Promise<ProfileRow[]> {
    return (await Promise.all(establishmentIds.map((id) => this.profileRows(tx, scope, id, knownAt)))).flat();
  }

  async profileHistory(_tx: unknown, scope: FiscalProfileScope, establishmentId: string): Promise<ProfileRow[]> {
    return this.profiles.filter((row) => sameScope(row, scope) && row.establishmentId === establishmentId).map(strip);
  }

  async profileByRequestKey(_tx: unknown, scope: FiscalProfileScope, requestKey: string): Promise<ProfileRow | null> {
    const row = this.profiles.find((candidate) => sameScope(candidate, scope) && candidate.requestKey === requestKey);
    return row ? strip(row) : null;
  }

  async supersedeProfiles(_tx: unknown, scope: FiscalProfileScope, ids: readonly string[]): Promise<void> {
    const rows = this.profiles.filter((row) => sameScope(row, scope) && ids.includes(row.id) && row.supersededAt === null);
    if (rows.length !== ids.length) throw new FiscalProfileError('FISCAL_PREVIEW_STALE');
    const at = this.instant();
    for (const row of rows) row.supersededAt = at;
  }

  async insertProfile(_tx: unknown, scope: FiscalProfileScope, row: NewProfileRow, actorId: string): Promise<ProfileRow> {
    if (row.requestKey !== null && this.profiles.some((candidate) => sameScope(candidate, scope) && candidate.requestKey === row.requestKey)) {
      throw new FiscalProfileError('FISCAL_PROFILE_IDEMPOTENCY_CONFLICT');
    }
    const stored: Scoped<ProfileRow> = {
      ...structuredClone(row), id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, recordedAt: this.instant(), supersededAt: null,
      changedBy: actorId,
    };
    this.profiles.push(stored);
    return strip(stored);
  }

  async operationRules(_tx: unknown, scope: FiscalProfileScope, knownAt: string | null): Promise<OperationRuleRow[]> {
    return this.rules.filter((row) => sameScope(row, scope)).filter(knownAtFilter(knownAt))
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.validFrom.localeCompare(b.validFrom)).map(strip);
  }

  async operationRuleVersions(_tx: unknown, scope: FiscalProfileScope, ruleId: string): Promise<OperationRuleRow[]> {
    return this.rules.filter((row) => sameScope(row, scope) && row.id === ruleId).sort((a, b) => a.version - b.version).map(strip);
  }

  async lockCurrentOperationRule(_tx: unknown, scope: FiscalProfileScope, ruleId: string): Promise<OperationRuleRow | null> {
    const row = this.rules.find((candidate) => sameScope(candidate, scope) && candidate.id === ruleId && candidate.supersededAt === null);
    return row ? strip(row) : null;
  }

  async operationRuleExists(_tx: unknown, scope: FiscalProfileScope, ruleId: string): Promise<boolean> {
    return this.rules.some((row) => sameScope(row, scope) && row.id === ruleId);
  }

  async operationRuleByRequestKey(_tx: unknown, scope: FiscalProfileScope, requestKey: string): Promise<OperationRuleRow | null> {
    const row = this.rules.find((candidate) => sameScope(candidate, scope) && candidate.requestKey === requestKey);
    return row ? strip(row) : null;
  }

  async supersedeOperationRule(_tx: unknown, scope: FiscalProfileScope, ruleId: string, version: number): Promise<void> {
    const row = this.rules.find((candidate) => sameScope(candidate, scope) && candidate.id === ruleId && candidate.version === version);
    if (!row || row.supersededAt !== null) throw new FiscalProfileError('FISCAL_OPERATION_RULE_VERSION_CONFLICT');
    row.supersededAt = this.instant();
  }

  async insertOperationRule(_tx: unknown, scope: FiscalProfileScope, row: NewOperationRuleRow, actorId: string): Promise<OperationRuleRow> {
    const versions = this.rules.filter((candidate) => sameScope(candidate, scope) && candidate.id === row.ruleId);
    const previous = versions.find((candidate) => candidate.version === row.version - 1);
    if (versions.some((candidate) => candidate.version >= row.version) || (row.version > 1 && previous?.supersededAt === null)) {
      throw new FiscalProfileError('FISCAL_OPERATION_RULE_VERSION_CONFLICT');
    }
    const { ruleId, taxes, ...content } = structuredClone(row);
    const stored: Scoped<OperationRuleRow> = {
      ...content, ...taxes, id: ruleId, tenantId: scope.tenantId, companyId: scope.companyId, recordedAt: this.instant(), supersededAt: null,
      changedBy: actorId,
    };
    this.rules.push(stored);
    return strip(stored);
  }
}

export type InMemoryFiscalProfileBackend = FiscalProfileBackend<unknown> & {
  readonly memory: InMemoryFiscalProfileRepository;
};

export function inMemoryFiscalProfileBackend(options: { clock: TaxClock }): InMemoryFiscalProfileBackend {
  const repository = new InMemoryFiscalProfileRepository(options.clock);
  return {
    repository,
    transaction: async (_scope, work) => {
      const tx = {};
      try {
        return await work(tx);
      } finally {
        repository.endTransaction(tx);
      }
    },
    auditTransaction: () => undefined,
    memory: repository,
  };
}
