import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { ISSUER_OPERATOR_MESSAGE, ISSUER_WAIT_LIMIT_MS, issuerWaitingSince } from './issuer-account.types.js';
import { prepareIssuerAccount, type PrepareIssuerDeps } from './prepare-issuer.service.js';

import type { IssuerErrorCode } from './issuer-account.types.js';
import type { FinanceJob, FinanceJobContext, FinanceWorkerLogger, FinanceWorkerScope } from '../../scheduler/finance-worker.runtime.js';

/**
 * F7-ON-AUTO: rotina `preparar-emissor` do worker fiscal, a cada minuto. Serve à empresa nova e às que já existiam. Quem não tem emissor vem
 * primeiro; a conferência das prontas (a chave ainda vale? a produção foi liberada?) usa o tempo que sobra, pela fila do banco (`issuer-queue.ts`) e
 * dentro do limite da rodada (`IssuerRound`). No programa contínuo ela tem laço próprio: nem espera as outras rotinas, nem as faz esperar. Ligar
 * todas agora:
 *
 *   npm --prefix backend run worker:fiscal -- --once --force --job=preparar-emissor
 *
 * Falha: o log do worker leva a situação exata para quem opera (código, tentativa e o que fazer), sem chave nem dado da empresa. A rotina
 * `emissor-em-espera` avisa, de hora em hora, quem está sem emissor há mais de 1 hora, seja qual for o motivo: uma linha por empresa até 10 delas, e uma
 * linha só, com o total, acima disso.
 */
export const PREPARE_ISSUER_JOB = 'preparar-emissor';
export const ISSUER_WAIT_JOB = 'emissor-em-espera';

export type PrepareIssuerDepsFactory = () => PrepareIssuerDeps | null;
const holder: { factory: PrepareIssuerDepsFactory | null } = { factory: null };

/** Ligado na subida do worker. `null` (ou a fábrica devolvendo `null`): emissor desligado neste servidor, nada é chamado. */
export function usePrepareIssuer(factory: PrepareIssuerDepsFactory | null): void {
  holder.factory = factory;
}

type Turn = { now: Date; force: boolean; logger: FinanceWorkerLogger };

async function* turns(deps: PrepareIssuerDeps, { now, force }: Turn): AsyncGenerator<FinanceWorkerScope> {
  if (!deps.queue) return;
  deps.round?.begin();
  const { waiting, ready } = await deps.queue.next({ now, vault: deps.vault ?? null, checks: deps.round?.maxChecks ?? Number.POSITIVE_INFINITY, force });
  let newest = false;
  while (waiting.length > 0 && !deps.round?.closed('criar')) {
    newest ||= deps.round?.frontBlocked() === true;
    const scope = (newest ? waiting.pop() : waiting.shift())!;
    if (deps.round) deps.round.crowded = waiting.length > 0;
    yield scope;
  }
  for (const scope of ready) {
    if (deps.round?.closed()) return;
    yield scope;
  }
}

/** Até aqui, um aviso por empresa; acima, um aviso só para todas. */
const ALERTS_ONE_BY_ONE = 10;
const reasonText = (code: string | null) => (code ? `${code}, ${ISSUER_OPERATOR_MESSAGE[code as IssuerErrorCode] ?? 'motivo sem descrição'}` : 'a vez dela na fila ainda não chegou');

async function* late(deps: PrepareIssuerDeps, { now, force, logger }: Turn): AsyncGenerator<FinanceWorkerScope> {
  if (!deps.queue) return;
  const summary = await deps.queue.lateSummary({ now, force, above: ALERTS_ONE_BY_ONE });
  if (!summary) {
    yield* await deps.queue.late({ now, force });
    return;
  }
  if (!summary.due) return;
  logger.error({
    event: 'fiscal.issuer_waiting', job: ISSUER_WAIT_JOB, code: 'EMISSOR_EM_ESPERA', total: summary.total, reason: summary.reason, reasonTotal: summary.reasonTotal,
    companyIds: summary.companyIds,
    message: `${summary.total} empresas sem emissor há mais de 1 hora; motivo mais comum (${summary.reasonTotal}): ${reasonText(summary.reason)}`,
  }, 'empresas esperando o emissor');
}

/** Sem fila (uma empresa pedida à mão): a lista do worker. Emissor desligado: ninguém. */
const choose = (work: typeof turns): NonNullable<FinanceJob['companies']> => (turn) => {
  const deps = holder.factory?.() ?? null;
  if (!deps) return [];
  return deps.queue ? work(deps, turn) : null;
};

type RunContext = Pick<FinanceJobContext, 'now' | 'scope' | 'database'>;

export const prepareIssuerFiscalJob = {
  name: PREPARE_ISSUER_JOB,
  everyMs: 60_000,
  companies: choose(turns),
  async run(ctx: RunContext): Promise<{ processed: number; failed: number }> {
    const deps = holder.factory?.() ?? null;
    if (!deps) return { processed: 0, failed: 0 };
    if (!deps.queue) deps.round?.begin();
    const result = await prepareIssuerAccount(deps, { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId }, ctx.now);
    if (result.outcome === 'falhou') {
      throw new FinanceJobDegradedError(`EMISSOR_${result.code}`,
        `${ISSUER_OPERATOR_MESSAGE[result.code]} (tentativa ${result.attempts}${result.needsOperator ? '; precisa de alguém' : ''})`);
    }
    if (result.outcome === 'atencao') {
      throw new FinanceJobDegradedError(`EMISSOR_${result.code}`, `${ISSUER_OPERATOR_MESSAGE[result.code]} (${result.managed ? 'conta ligada pelo DZ23; precisa de alguém' : 'conexão feita pela própria empresa; ela lê o aviso na tela'})`);
    }
    return { processed: result.outcome === 'pronto' ? 1 : 0, failed: 0 };
  },
} as const;

export const issuerWaitFiscalJob = {
  name: ISSUER_WAIT_JOB,
  everyMs: 60_000,
  companies: choose(late),
  async run(ctx: RunContext): Promise<{ processed: number; failed: number }> {
    const deps = holder.factory?.() ?? null;
    if (!deps) return { processed: 0, failed: 0 };
    const scope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    const state = await deps.store.load(scope);
    const since = issuerWaitingSince(state);
    const waited = since ? ctx.now.getTime() - since.getTime() : 0;
    if (waited < ISSUER_WAIT_LIMIT_MS) return { processed: 0, failed: 0 };
    // A hora do alerta fica no banco: um por hora e por empresa, mesmo com o programa reiniciado.
    if (state.account) await deps.store.patch(scope, { waitingAlertAt: ctx.now }, ctx.now);
    const code = state.account?.lastErrorCode ?? null;
    const reason = `${code ? 'último motivo: ' : ''}${reasonText(code)}`;
    throw new FinanceJobDegradedError('EMISSOR_EM_ESPERA',
      `empresa sem emissor há ${Math.floor(waited / 3_600_000)} h (${state.account?.attempts ?? 0} tentativas; ${reason})`);
  },
} as const;
