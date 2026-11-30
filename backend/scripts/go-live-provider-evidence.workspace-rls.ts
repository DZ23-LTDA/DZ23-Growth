import { Client } from 'pg';

export type WorkspaceWhatsappEvidenceRow = {
  tenant_id: string;
  company_id: string;
  resource: string;
  created_at: Date | string;
  updated_at: Date | string;
};

export type WorkspaceEvidenceScope = {
  tenantId: string;
  companyId: string;
};

export interface WorkspaceEvidenceClient {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
}

export type WorkspaceEvidenceClientFactory = (connectionString: string) => WorkspaceEvidenceClient;

const defaultClientFactory: WorkspaceEvidenceClientFactory = (connectionString) => {
  const client = new Client({ connectionString });
  return {
    async connect() {
      await client.connect();
    },
    async end() {
      await client.end();
    },
    async query<Row extends Record<string, unknown>>(sql: string, values?: unknown[]) {
      const result = await client.query<Row>(sql, values);
      return { rows: result.rows };
    },
  };
};

export async function queryWorkspaceWhatsappEvidence(input: {
  connectionString: string;
  sinceMinutes: number;
  scopes: readonly WorkspaceEvidenceScope[];
  clientFactory?: WorkspaceEvidenceClientFactory;
}): Promise<WorkspaceWhatsappEvidenceRow[]> {
  if (!input.connectionString.trim()) throw new Error('DATABASE_URL_REQUIRED');
  if (!Number.isInteger(input.sinceMinutes) || input.sinceMinutes <= 0) {
    throw new Error('EVIDENCE_SINCE_MINUTES_INVALID');
  }

  const scopes = uniqueScopes(input.scopes);
  if (scopes.length === 0) return [];

  const client = (input.clientFactory ?? defaultClientFactory)(input.connectionString);
  const rows: WorkspaceWhatsappEvidenceRow[] = [];
  await client.connect();

  try {
    for (const scope of scopes) {
      await client.query('BEGIN READ ONLY');
      try {
        await client.query(
          `SELECT set_config('dz23.tenant_id', $1, true),
                  set_config('dz23.company_id', $2, true)`,
          [scope.tenantId, scope.companyId],
        );
        const result = await client.query<WorkspaceWhatsappEvidenceRow>(`
          SELECT tenant_id, company_id, resource, created_at, updated_at
          FROM workspace_records
          WHERE deleted_at IS NULL
            AND resource = 'whatsapp'
            AND updated_at >= now() - ($1::int * interval '1 minute')
          ORDER BY updated_at DESC
          LIMIT 20
        `, [input.sinceMinutes]);
        rows.push(...result.rows);
      } finally {
        await client.query('ROLLBACK');
      }
    }
  } finally {
    await client.end();
  }

  return rows;
}

function uniqueScopes(scopes: readonly WorkspaceEvidenceScope[]): WorkspaceEvidenceScope[] {
  const unique = new Map<string, WorkspaceEvidenceScope>();
  for (const scope of scopes) {
    const tenantId = scope.tenantId.trim();
    const companyId = scope.companyId.trim();
    if (!tenantId || !companyId) continue;
    unique.set(`${tenantId}\u0000${companyId}`, { tenantId, companyId });
  }
  return [...unique.values()];
}
