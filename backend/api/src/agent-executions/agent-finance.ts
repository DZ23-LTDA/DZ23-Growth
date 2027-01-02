import { MoneyError, toCents } from '../../../shared/src/money.js';
import { decideAccess } from '../access-control/access-policy.js';
import { accessDeniedMessage } from '../access-control/require-access.js';
import { AuditWriteError } from '../audit-trail/audit-writer.js';
import { FinanceLedgerService, PostgresFinancePartyReader, postgresFinanceLedgerDeps } from '../finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../finance/setup/setup.repository.js';
import { AgentExecutionError } from './agent-execution.errors.js';
import { partyReach } from '../parties/party-reach.js';

import type { ReachableParty } from '../parties/party-reach.js';
import type { FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { FinanceActor, FinanceLedgerAuditWriter, FinancePartyReader } from '../finance/ledger/ledger.service.js';
import type { FinanceScope, FinanceSetupRepository } from '../finance/setup/setup.repository.js';
import type { AgentToolContext } from './agent-tool.types.js';

/**
 * F3-C4: a ferramenta de agente "criar conta a receber" (`finance.create_receivable`) lança o título NO
 * RAZÃO pelo `FinanceLedgerService.createDocument` (antes, F1/F2: registro `finance` em workspace_records,
 * no "formato da ferramenta de agente"). Continua passando pela aprovação da operação da Sofia (o serviço
 * de execução só chama `execute` depois da decisão humana).
 *
 * - título `direction: 'receber'`, `origin: 'agente'`, `originRef` = id da execução, categoria de sistema
 *   "Prestação de serviços" (criada com os padrões da empresa se faltar), uma parcela no vencimento,
 *   competência = vencimento, dono = quem pediu/aprovou a execução (`actorId`);
 * - a pessoa (`customerId`) precisa ser da empresa (senão 404 `AGENT_TOOL_CUSTOMER_NOT_FOUND`);
 * - idempotente pela execução: `agent-tool:<execução>:<chave>` (retomar a execução não lança outro título);
 * - a trilha `finance.*` vai como ator "agent" (o agente da execução), na MESMA transação do lançamento.
 * - F3-FIX7a: ANTES de abrir a transação, decide com o perfil de quem executa (`context.access`, o de quem pediu
 *   ou aprovou), pelo mesmo `decideAccess` das telas: `finance_receivables.create` no título que vai nascer (dono =
 *   quem executa, sem conta bancária e sem centro de custo). Sem perfil: 403 ACCESS_CONTEXT_REQUIRED; sem a ação:
 *   403; perfil limitado por conta ou centro de custo: 403 ACCESS_SCOPE_DENIED (o título sairia do escopo dele);
 *   "só os seus" passa (o dono é ele). Só depois disso o razão grava com o ator `system` + via `agente`: a decisão
 *   de acesso já foi tomada aqui, e `system` só marca no evento contábil que quem lançou foi o agente.
 */
export type AgentReceivableInput = {
  customerId: string;
  customerName: string;
  /** Reais (como a ferramenta recebe); vira centavos sem float (`toCents`), no máximo 2 casas. */
  amount: number;
  dueDate: string;
  description: string;
};

export type AgentReceivableResult = { documentId: string; installmentId: string; replayed: boolean };

export interface AgentReceivables {
  create(context: AgentToolContext, input: AgentReceivableInput): Promise<AgentReceivableResult>;
}

const RECEIVABLE_CATEGORY_KEY = 'servicos';

export interface LedgerAgentReceivablesDeps<Tx> {
  /** Serviço do razão já montado com a trilha do agente (ver `agentFinanceAuditWriter`). */
  ledger: (context: AgentToolContext) => FinanceLedgerService<Tx>;
  setup: FinanceSetupRepository<Tx>;
  parties: FinancePartyReader<Tx>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Cria os padrões do financeiro da empresa (idempotente) quando faltam. */
  provision(tx: Tx, scope: FinanceScope): Promise<void>;
}

export function ledgerAgentReceivables<Tx>(deps: LedgerAgentReceivablesDeps<Tx>): AgentReceivables {
  return {
    async create(context, input) {
      const scope = { tenantId: context.tenantId, companyId: context.companyId };
      let amountCents: number;
      try {
        amountCents = toCents(input.amount);
      } catch (error) {
        if (error instanceof MoneyError) throw new AgentExecutionError('AGENT_TOOL_INPUT_INVALID', 'Valor inválido: use reais com no máximo 2 casas decimais.', 422);
        throw error;
      }
      assertMayCreateReceivable(context);
      return deps.transaction(scope, async (tx) => {
        const party = await deps.parties.find(tx, scope, input.customerId);
        if (!party || !agentReachesParty(context, party)) throw new AgentExecutionError('AGENT_TOOL_CUSTOMER_NOT_FOUND', 'O cliente não foi encontrado nesta empresa.', 404);
        const categoryId = await receivableCategory(deps, tx, scope);
        const actor: FinanceActor = { actorId: context.agentId, access: 'system', via: 'agente' };
        const view = await deps.ledger(context).createDocument(tx, actor, scope, {
          direction: 'receber',
          partyId: party.id,
          description: input.description.slice(0, 300),
          competenceDate: input.dueDate,
          origin: 'agente',
          originRef: context.executionId,
          ownerId: context.actorId,
          allocations: [{ categoryId, amountCents }],
          installments: [{ dueDate: input.dueDate, amountCents }],
          notes: `Lançado pelo agente ${context.agentId} na execução ${context.executionId} (cliente informado: ${input.customerName.slice(0, 160)}).`,
          idempotencyKey: `agent-tool:${context.executionId}:${context.idempotencyKey}`.slice(0, 200),
        });
        return { documentId: view.document.id, installmentId: view.installments[0]!.id, replayed: view.replayed };
      });
    },
  };
}

/** F3-FIX7a: o perfil de quem executa pode criar ESTE título (dono = ele, sem conta e sem centro de custo)? */
function assertMayCreateReceivable(context: AgentToolContext): void {
  if (!context.access) {
    throw new AgentExecutionError('ACCESS_CONTEXT_REQUIRED', 'Não foi possível conferir o seu perfil de acesso para criar o título.', 403);
  }
  const target = {
    resource: 'finance_receivables' as const,
    action: 'create' as const,
    record: { ownerId: context.actorId, bankAccountId: null, costCenterId: null },
  };
  const decision = decideAccess(context.actorId, context.access, target);
  if (!decision.allowed) throw new AgentExecutionError(decision.code, accessDeniedMessage(decision.code, target), 403);
}

/** O cliente que a ferramenta cita, pelo perfil de quem executa; sem perfil, nenhum. */
export function agentReachesParty(context: AgentToolContext, party: ReachableParty): boolean {
  return context.access !== undefined && partyReach(context.actorId, context.access, context)(party);
}

async function receivableCategory<Tx>(deps: LedgerAgentReceivablesDeps<Tx>, tx: Tx, scope: FinanceScope): Promise<string> {
  try {
    return (await deps.setup.categoryBySystemKey(tx, scope, RECEIVABLE_CATEGORY_KEY)).id;
  } catch (error) {
    if (!(error && typeof error === 'object' && (error as { code?: unknown }).code === 'FINANCE_SYSTEM_CATEGORY_MISSING')) throw error;
    await deps.provision(tx, scope);
    return (await deps.setup.categoryBySystemKey(tx, scope, RECEIVABLE_CATEGORY_KEY)).id;
  }
}

/**
 * Trilha do lançamento como ator "agent" (o agente da execução), na empresa da execução. No Postgres, na
 * transação do lançamento (se falhar, o título é desfeito); na memória (sem transação), direto.
 * F3-FIX7a: com transação e um sink que não grava nela, falha FECHADA (503, nada gravado fora da transação):
 * antes caía em `record`, fora dela (o título podia ser desfeito e a trilha ficar, ou o contrário).
 */
export function agentFinanceAuditWriter<Tx>(sink: () => AuditSink | undefined, context: AgentToolContext): FinanceLedgerAuditWriter<Tx> {
  const request = { id: context.requestId, ip: undefined, headers: {}, authenticated: false } as unknown as FastifyRequest;
  return async (event, tx) => {
    const target = sink();
    if (!target) throw new AgentExecutionError('AGENT_TOOL_AUDIT_UNAVAILABLE', 'A trilha de auditoria não está disponível; nada foi lançado.', 503);
    const inTransaction = tx !== undefined && tx !== null;
    if (inTransaction && !target.recordInTransaction) {
      throw new AgentExecutionError('AGENT_TOOL_AUDIT_UNAVAILABLE', 'A trilha de auditoria não grava na transação do lançamento; nada foi lançado.', 503);
    }
    const stamped = { ...event, actorKind: 'agent' as const, actorId: context.agentId, scope: { tenantId: context.tenantId, companyId: context.companyId } };
    try {
      if (inTransaction) await target.recordInTransaction!(request, stamped, tx as unknown as DatabaseTransaction);
      else await target.record(request, stamped);
    } catch (error) {
      throw error instanceof AuditWriteError ? error : new AuditWriteError(error);
    }
  };
}

/** Postgres: razão, cadastros e pessoas na RLS da empresa da execução; trilha na mesma transação. */
export function postgresAgentReceivables(database: Pick<DatabaseService, 'withTenantScope'>, sink: () => AuditSink | undefined): AgentReceivables {
  return ledgerAgentReceivables<DatabaseTransaction>({
    ledger: (context) => new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: agentFinanceAuditWriter<DatabaseTransaction>(sink, context) })),
    setup: new DrizzleFinanceSetupRepository(),
    parties: new PostgresFinancePartyReader(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    provision: (tx, scope) => provisionFinanceDefaults(tx, scope),
  });
}
