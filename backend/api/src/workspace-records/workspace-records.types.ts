// Recursos do núcleo do ERP (PLANO-MESTRE.md, D3/D12). Segmentos e módulos fora da v1 não existem aqui.
export const workspaceRecordResources = [
  'contacts',
  'products',
  'tasks',
  'projects',
  'deals',
  'finance',
  'finance-categories',
  'finance-cost-centers',
  'inventory',
  'calendar',
  'whatsapp',
  'automations',
  'documents',
  'contracts',
  'agents',
  'knowledge',
  'purchases',
  'modules',
  'reports',
  'health-score-settings',
  'companies',
  'users',
  'financial-documents',
  'pos-suspended-sales',
  'pos-quotes',
  'pos-returns',
  'pos-commission-rules',
  'pos-commissions',
  'pos-operators',
  'pos-audit',
] as const;

export const KEPT_RESOURCES = workspaceRecordResources;

export type WorkspaceRecordResource = typeof workspaceRecordResources[number];

/** Recursos filtrados pela unidade de negócio do usuário (uma só definição para handler e plugin). */
export const UNIT_SCOPED_RESOURCES: ReadonlySet<WorkspaceRecordResource> = new Set<WorkspaceRecordResource>([
  'tasks', 'calendar', 'projects', 'purchases', 'inventory',
]);

/** A regra da lista para quem soma ou junta registros: o da unidade da pessoa e o que é da empresa toda. `all` = o dono. */
export function inBusinessUnits(resource: string, data: Record<string, unknown>, units: readonly string[] | 'all'): boolean {
  const unit = data.businessUnitId;
  return units === 'all' || unit === undefined || unit === null || !UNIT_SCOPED_RESOURCES.has(resource as WorkspaceRecordResource) || units.includes(String(unit));
}

export type WorkspaceRecordData = Record<string, unknown>;

export type WorkspaceRecord = {
  id: string;
  tenantId: string;
  companyId: string;
  resource: WorkspaceRecordResource;
  data: WorkspaceRecordData;
  createdBy?: string;
  updatedBy?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type WorkspaceRecordListInput = {
  tenantId: string;
  companyId: string;
  resource: WorkspaceRecordResource;
  q?: string;
  page: number;
  pageSize: number;
  recordTypes?: string[];
  /** SEG-13: igualdade exata em campo de texto do registro (o filtro vai na consulta, antes do limite). */
  fields?: Readonly<Record<string, string>>;
  /** SEG-13: sem o histórico de quem tinha o número antes (é assim que a Sofia lê). */
  currentOwnerOnly?: boolean;
  businessUnitIds?: string[];
};

export type WorkspaceRecordListResult = {
  items: WorkspaceRecordData[];
  total: number;
  page: number;
  pageSize: number;
};

/*
 * F1-D3: `afterWrite` roda DENTRO da transação da escrita (depois dela, antes do COMMIT), com a
 * transação de `withTenantScope`. Se ele lançar erro, a escrita é desfeita. É por onde a trilha de
 * auditoria grava o evento junto da mudança. Sem banco (memória), roda sem transação e antes de
 * aplicar a mudança.
 */
/**
 * A transação da escrita (no Postgres, a `DatabaseTransaction` de `withTenantScope`). Opaca aqui de
 * propósito: este arquivo também é lido pelo frontend (espelho dos recursos) e não pode puxar o
 * módulo de banco.
 */
export type WorkspaceRecordWriteTransaction = object;

type WorkspaceRecordWriteBase = {
  tenantId: string;
  companyId: string;
  resource: WorkspaceRecordResource;
  data: WorkspaceRecordData;
  actorId: string;
};

export type WorkspaceRecordCreateInput = WorkspaceRecordWriteBase & {
  afterWrite?: (record: WorkspaceRecordData, transaction?: WorkspaceRecordWriteTransaction) => Promise<void>;
};

export type WorkspaceRecordUpdateInput = WorkspaceRecordWriteBase & {
  id: string;
  /** Roda na mesma transação, antes de o registro ser travado: quem precisa travar outra linha primeiro (a pessoa) faz isso aqui. */
  beforeWrite?: (transaction: WorkspaceRecordWriteTransaction) => Promise<void>;
  /** `previous` é o registro lido (e travado) na mesma transação, antes da escrita. */
  afterWrite?: (record: WorkspaceRecordData, previous: WorkspaceRecordData, transaction?: WorkspaceRecordWriteTransaction) => Promise<void>;
};

export type WorkspaceRecordDeleteInput = {
  tenantId: string;
  companyId: string;
  resource: WorkspaceRecordResource;
  id: string;
  actorId: string;
  /** Como em `WorkspaceRecordUpdateInput`. */
  beforeWrite?: (transaction: WorkspaceRecordWriteTransaction) => Promise<void>;
  afterWrite?: (previous: WorkspaceRecordData, transaction?: WorkspaceRecordWriteTransaction) => Promise<void>;
};

export type WorkspaceRecordBulkUpdateInput = {
  tenantId: string;
  companyId: string;
  resource: WorkspaceRecordResource;
  ids: string[];
  data: WorkspaceRecordData;
  actorId: string;
  businessUnitIds?: string[];
  /** Os registros afetados, já com a mudança. */
  afterWrite?: (records: WorkspaceRecordData[], transaction?: WorkspaceRecordWriteTransaction) => Promise<void>;
};

export type WorkspaceRecordBulkDeleteInput = Omit<WorkspaceRecordBulkUpdateInput, 'data' | 'afterWrite'> & {
  /** Os registros excluídos, como estavam antes da exclusão. */
  afterWrite?: (records: WorkspaceRecordData[], transaction?: WorkspaceRecordWriteTransaction) => Promise<void>;
};
