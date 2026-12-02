import { randomUUID } from 'node:crypto';

import { demoFixturesFor, markDemoFixtures } from './demo-fixtures.js';

import type { BusinessBranch } from '../../../shared/src/business-branch.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { DemoFixture } from './demo-fixtures.js';

/**
 * Dados de demonstração (F1-F3; F2-I1 no domínio novo). Regras:
 *   - só na empresa da sessão (o escopo vem do plugin; o repositório grava com RLS dessa empresa);
 *   - um lote por vez: `onboarding_state.demoBatchId` guarda o lote atual; carregar de novo é 409;
 *   - F2-I1: pessoas, itens, oportunidades e 2 orçamentos vão para o domínio novo com `is_demo = true`
 *     (ids do lote em `onboarding_state.demoRecords`); tarefas e compromissos seguem nos registros;
 *     nenhuma venda e nenhum título;
 *   - remover tira SÓ o lote atual: no domínio novo, os ids do lote com `is_demo = true`; nos
 *     registros, `data.__demo = true` E `data.__demoBatchId` = lote atual; registro real nunca casa;
 *   - a trilha de auditoria é gravada pelo gancho `onWritten`, na mesma transação quando o
 *     repositório tem uma (se a trilha falhar, a carga/remoção é desfeita).
 */
export type DemoScope = { tenantId: string; companyId: string };

export type DemoStatus = { loaded: boolean; records: number };

export type DemoLoadResult = { batchId: string; created: number; branch: BusinessBranch | null };
/**
 * `kept` (F2-FIX16): pessoas e itens de demonstração que ficaram porque um registro real passou a usá-los
 * (venda, contrato, oportunidade, título, tabela de preço, kit). Ausente = nenhum ficou.
 */
export type DemoRemoveResult = { batchId: string | null; removed: number; kept?: number };

export type DemoLoadInput = {
  batchId: string;
  /** Monta os registros já marcados, a partir do ramo lido na mesma transação. */
  fixturesFor: (branch: BusinessBranch | undefined) => DemoFixture[];
};

/** Chamado depois de gravar, ainda dentro da transação (quando houver uma). */
export type DemoWrittenHook<TResult> = (result: TResult, transaction: DatabaseTransaction | undefined) => Promise<void>;

export interface DemoDataRepository {
  status(scope: DemoScope): Promise<DemoStatus>;
  /** `null` quando já existe um lote carregado (nada é gravado). */
  load(scope: DemoScope & { actorId: string }, input: DemoLoadInput, onWritten?: DemoWrittenHook<DemoLoadResult>): Promise<DemoLoadResult | null>;
  /** Sem lote carregado: `{ batchId: null, removed: 0 }` e o gancho não é chamado. */
  remove(scope: DemoScope & { actorId: string }, onWritten?: DemoWrittenHook<DemoRemoveResult>): Promise<DemoRemoveResult>;
}

export class DemoAlreadyLoadedError extends Error {
  readonly statusCode = 409;
  readonly code = 'DEMO_ALREADY_LOADED';

  constructor() {
    super('Os dados de demonstração já estão carregados. Para carregar de novo, remova a demonstração primeiro.');
    this.name = 'DemoAlreadyLoadedError';
  }
}

export type DemoDataServiceOptions = {
  repository: DemoDataRepository;
  now?: () => Date;
  newBatchId?: () => string;
};

export class DemoDataService {
  private readonly repository: DemoDataRepository;
  private readonly now: () => Date;
  private readonly newBatchId: () => string;

  constructor(options: DemoDataServiceOptions) {
    this.repository = options.repository;
    this.now = options.now ?? (() => new Date());
    this.newBatchId = options.newBatchId ?? (() => randomUUID());
  }

  status(scope: DemoScope): Promise<DemoStatus> {
    return this.repository.status(scope);
  }

  async load(scope: DemoScope & { actorId: string }, onWritten?: DemoWrittenHook<DemoLoadResult>): Promise<DemoLoadResult> {
    const batchId = this.newBatchId();
    const now = this.now();
    const result = await this.repository.load(scope, {
      batchId,
      fixturesFor: (branch) => markDemoFixtures(demoFixturesFor(branch, now), batchId),
    }, onWritten);
    if (!result) throw new DemoAlreadyLoadedError();
    return result;
  }

  /** `{ removed }` e, quando algo ficou por estar em uso por registro real, `kept` (F2-FIX16). */
  async remove(scope: DemoScope & { actorId: string }, onWritten?: DemoWrittenHook<DemoRemoveResult>): Promise<{ removed: number; kept?: number }> {
    const result = await this.repository.remove(scope, onWritten);
    return { removed: result.removed, ...(result.kept ? { kept: result.kept } : {}) };
  }
}
