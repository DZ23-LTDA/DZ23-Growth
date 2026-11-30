import { describe, expect, it, vi } from 'vitest';

import {
  queryWorkspaceWhatsappEvidence,
  type WorkspaceEvidenceClient,
} from '../scripts/go-live-provider-evidence.workspace-rls.js';

describe('go-live provider evidence workspace RLS query', () => {
  it('queries each unique tenant/company inside an isolated read-only transaction', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const client: WorkspaceEvidenceClient = {
      connect: vi.fn(async () => undefined),
      end: vi.fn(async () => undefined),
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        calls.push({ sql, ...(values ? { values } : {}) });
        if (sql.includes('FROM workspace_records')) {
          return {
            rows: [{
              tenant_id: 'tenant-a',
              company_id: 'company-a',
              resource: 'whatsapp',
              created_at: '2026-08-09T00:00:00.000Z',
              updated_at: '2026-08-09T00:00:01.000Z',
            }],
          };
        }
        return { rows: [] };
      }),
    };

    const result = await queryWorkspaceWhatsappEvidence({
      connectionString: 'postgresql://runtime.invalid/dz23',
      sinceMinutes: 60,
      scopes: [
        { tenantId: 'tenant-a', companyId: 'company-a' },
        { tenantId: 'tenant-a', companyId: 'company-a' },
        { tenantId: 'tenant-b', companyId: 'company-b' },
      ],
      clientFactory: () => client,
    });

    expect(result).toHaveLength(2);
    expect(client.connect).toHaveBeenCalledOnce();
    expect(client.end).toHaveBeenCalledOnce();
    expect(calls.filter((call) => call.sql === 'BEGIN READ ONLY')).toHaveLength(2);
    expect(calls.filter((call) => call.sql === 'ROLLBACK')).toHaveLength(2);
    expect(calls.filter((call) => call.sql.includes("set_config('dz23.tenant_id'"))).toEqual([
      expect.objectContaining({ values: ['tenant-a', 'company-a'] }),
      expect.objectContaining({ values: ['tenant-b', 'company-b'] }),
    ]);
    expect(calls.filter((call) => call.sql.includes('FROM workspace_records'))).toHaveLength(2);
  });

  it('does not open a database connection when no complete scope exists', async () => {
    const clientFactory = vi.fn();

    await expect(queryWorkspaceWhatsappEvidence({
      connectionString: 'postgresql://runtime.invalid/dz23',
      sinceMinutes: 30,
      scopes: [{ tenantId: 'tenant-a', companyId: ' ' }],
      clientFactory,
    })).resolves.toEqual([]);

    expect(clientFactory).not.toHaveBeenCalled();
  });
});
