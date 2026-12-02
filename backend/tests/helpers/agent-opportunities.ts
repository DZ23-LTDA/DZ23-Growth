import type { AgentOpportunities, AgentOpportunity } from '../../api/src/agent-executions/agent-commercial.js';
import type { WorkspaceRecordData } from '../../api/src/workspace-records/index.js';

type Scope = { tenantId: string; companyId: string };

/** Linhas de teste com dono (o "negócio" dos testes de acesso da F1, agora oportunidade do funil). */
export interface OpportunityRows {
  get(input: Scope & { resource: 'deals'; id: string }): Promise<WorkspaceRecordData | undefined>;
  getMany?(input: Scope & { resource: 'deals'; ids: string[] }): Promise<WorkspaceRecordData[]>;
  update(input: Scope & { resource: 'deals'; id: string; data: WorkspaceRecordData }): Promise<WorkspaceRecordData | undefined>;
}

function toOpportunity(row: WorkspaceRecordData | undefined): AgentOpportunity | null {
  return row && typeof row.id === 'string' ? { id: row.id, ownerId: typeof row.ownerId === 'string' ? row.ownerId : '' } : null;
}

/**
 * F2-I2: porta `AgentOpportunities` sobre as linhas em memória dos testes de acesso das ferramentas
 * (F1-FIX17/18/19). Esses testes provam QUEM pode pedir/aprovar (dono, "só os seus", leitura que
 * falha); o efeito real no funil (valor, observações, trilha `crm.*`) está em `agent-tools-crm-f2.test.ts`.
 * Lê e grava pelos métodos do próprio armazenamento do teste (contagem de leituras e falhas valem).
 */
export function opportunitiesOverRows(rows: OpportunityRows): AgentOpportunities {
  return {
    get: async (scope, id) => toOpportunity(await rows.get({ ...scope, resource: 'deals', id })),
    getMany: async (scope, ids) => {
      const found = rows.getMany
        ? await rows.getMany({ ...scope, resource: 'deals', ids: [...ids] })
        : await Promise.all(ids.map((id) => rows.get({ ...scope, resource: 'deals', id })));
      return found.map(toOpportunity).filter((item): item is AgentOpportunity => item !== null);
    },
    applyDiscount: async (context, input) => {
      const scope = { tenantId: context.tenantId, companyId: context.companyId };
      if (!await rows.get({ ...scope, resource: 'deals', id: input.id })) return null;
      return toOpportunity(await rows.update({ ...scope, resource: 'deals', id: input.id, data: { discountPercent: input.discountPercent, discountReason: input.reason } }));
    },
  };
}
