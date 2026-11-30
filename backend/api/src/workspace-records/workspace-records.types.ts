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
  businessUnitIds?: string[];
};

export type WorkspaceRecordListResult = {
  items: WorkspaceRecordData[];
  total: number;
  page: number;
  pageSize: number;
};

export type WorkspaceRecordCreateInput = {
  tenantId: string;
  companyId: string;
  resource: WorkspaceRecordResource;
  data: WorkspaceRecordData;
  actorId: string;
};

export type WorkspaceRecordUpdateInput = WorkspaceRecordCreateInput & {
  id: string;
};

export type WorkspaceRecordDeleteInput = {
  tenantId: string;
  companyId: string;
  resource: WorkspaceRecordResource;
  id: string;
  actorId: string;
};

export type WorkspaceRecordBulkUpdateInput = {
  tenantId: string;
  companyId: string;
  resource: WorkspaceRecordResource;
  ids: string[];
  data: WorkspaceRecordData;
  actorId: string;
  businessUnitIds?: string[];
};

export type WorkspaceRecordBulkDeleteInput = Omit<WorkspaceRecordBulkUpdateInput, 'data'>;
