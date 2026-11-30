import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  outerExecute: vi.fn(),
  transactionExecute: vi.fn(),
  transaction: vi.fn(),
  shutdown: vi.fn(),
  cleanupUrls: [] as string[],
  cleanupQueries: [] as string[],
  cleanupConnect: vi.fn(async () => undefined),
  cleanupEnd: vi.fn(async () => undefined),
}));

// F0-B8: a limpeza roda numa conexão SEPARADA, aberta só com a URL do migrador.
function createCleanupClient(connectionString: string) {
  state.cleanupUrls.push(connectionString);
  return {
    connect: state.cleanupConnect,
    query: (text: string, params: unknown[]) => {
      state.cleanupQueries.push(text);
      return state.transactionExecute(params);
    },
    end: state.cleanupEnd,
  };
}

vi.mock('../api/src/config/config.service.js', () => ({
  ConfigService: { fromEnv: vi.fn(() => ({})) },
}));

vi.mock('../api/src/database/index.js', () => ({
  DatabaseService: class {
    getClient() {
      const transactionClient = { execute: state.transactionExecute };
      return {
        execute: state.outerExecute,
        transaction: state.transaction.mockImplementation(async (callback: (client: typeof transactionClient) => unknown) => callback(transactionClient)),
      };
    }

    shutdown() {
      return state.shutdown();
    }
  },
}));

import { runTestUserCleanupCommand } from '../scripts/test-user-cleanup.js';

describe('operational test-user cleanup command', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.cleanupUrls.length = 0;
    state.cleanupQueries.length = 0;
  });

  it('reports fixture shell counts returned by the transactional cleanup RPC', async () => {
    state.outerExecute.mockResolvedValueOnce({ rows: [{ id: '00000000-0000-4000-8000-000000000001' }] });
    state.transactionExecute.mockResolvedValueOnce({ rowCount: 1,
        rows: [{
          credentials: 1,
          sessions: 2,
          tenant_memberships: 1,
          company_memberships: 1,
          billing_customers: 1,
          subscriptions: 1,
          licenses: 1,
          workspaces: 1,
          companies: 1,
          tenants: 1,
          users: 1,
        }],
      });
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const code = await runTestUserCleanupCommand({
      NODE_ENV: 'production',
      TEST_USER_EMAIL: 'e2e+cleanup@dz23.com.br',
      TEST_USER_CLEANUP_CONFIRM: 'yes',
      DATABASE_URL: 'postgresql://dz23_app:placeholder@127.0.0.1:55433/dz23',
      DATABASE_MIGRATION_URL: 'postgresql://dz23_migrator:placeholder@127.0.0.1:55433/dz23',
    }, [], { createCleanupClient });

    expect(code).toBe(0);
    expect(state.transactionExecute).toHaveBeenCalledOnce();
    expect(state.transactionExecute).toHaveBeenCalledWith(['00000000-0000-4000-8000-000000000001']);
    expect(state.cleanupEnd).toHaveBeenCalledOnce();
    expect(output).toHaveBeenCalledOnce();
    const receipt = JSON.parse(String(output.mock.calls[0]?.[0])) as {
      email: string;
      revoked: Record<string, number>;
    };
    expect(receipt.email).not.toContain('cleanup');
    expect(receipt.revoked).toMatchObject({
      credentials: 1,
      sessions: 2,
      tenantMemberships: 1,
      companyMemberships: 1,
      billingCustomers: 1,
      subscriptions: 1,
      licenses: 1,
      workspaces: 1,
      companies: 1,
      tenants: 1,
      users: 1,
    });
    output.mockRestore();
  });

  it('returns a sanitized failure when the fail-closed RPC rejects the scope', async () => {
    state.outerExecute.mockResolvedValueOnce({ rows: [{ id: '00000000-0000-4000-8000-000000000001' }] });
    state.transactionExecute.mockRejectedValueOnce(new Error('operational E2E scope is shared'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const code = await runTestUserCleanupCommand({
      NODE_ENV: 'production',
      TEST_USER_EMAIL: 'e2e+cleanup@dz23.com.br',
      TEST_USER_CLEANUP_CONFIRM: 'yes',
      DATABASE_URL: 'postgresql://dz23_app:placeholder@127.0.0.1:55433/dz23',
      DATABASE_MIGRATION_URL: 'postgresql://dz23_migrator:placeholder@127.0.0.1:55433/dz23',
    }, [], { createCleanupClient });

    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('TEST_USER_CLEANUP_FAILED'));
    expect(state.cleanupEnd).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining('scope is shared'));
    expect(state.shutdown).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  // F0-B7 (auditoria Qwen da C4b): a função de limpeza não é executável pelo dz23_app.
  // F0-B8: a URL do migrador vale SÓ para a chamada de limpeza, numa conexão separada; a busca do
  // usuário e o resto do comando usam o DatabaseService com o DATABASE_URL normal (dz23_app).
  it('F0-B8: DatabaseService com DATABASE_URL do app; só a limpeza abre conexão com o migrador', async () => {
    state.outerExecute.mockResolvedValueOnce({ rows: [{ id: '00000000-0000-4000-8000-000000000001' }] });
    state.transactionExecute.mockResolvedValueOnce({ rowCount: 1, rows: [{
      credentials: 0, sessions: 0, tenant_memberships: 0, company_memberships: 0, billing_customers: 0,
      subscriptions: 0, licenses: 0, workspaces: 0, companies: 0, tenants: 0, users: 1,
    }] });
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { ConfigService } = await import('../api/src/config/config.service.js');

    const code = await runTestUserCleanupCommand({
      NODE_ENV: 'development',
      TEST_USER_EMAIL: 'e2e+cleanup@dz23.com.br',
      DATABASE_URL: 'postgresql://dz23_app:placeholder@127.0.0.1:55433/dz23',
      DATABASE_MIGRATION_URL: 'postgresql://dz23_migrator:placeholder@127.0.0.1:55433/dz23',
    }, [], { createCleanupClient });

    expect(code).toBe(0);
    expect(ConfigService.fromEnv).toHaveBeenCalledOnce();
    const env = vi.mocked(ConfigService.fromEnv).mock.calls[0]?.[0] as NodeJS.ProcessEnv;
    expect(env.DATABASE_URL).toBe('postgresql://dz23_app:placeholder@127.0.0.1:55433/dz23');
    expect(state.transaction).not.toHaveBeenCalled();
    expect(state.cleanupUrls).toEqual(['postgresql://dz23_migrator:placeholder@127.0.0.1:55433/dz23']);
    // A busca usa a função do esquema public (a de dz23_api não existe).
    expect(JSON.stringify(state.outerExecute.mock.calls[0]?.[0])).toContain('public.lookup_user_by_email');
    output.mockRestore();
  });

  it('F0-B8: usuário não encontrado não abre conexão com o migrador', async () => {
    state.outerExecute.mockResolvedValueOnce({ rows: [] });
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const code = await runTestUserCleanupCommand({
      NODE_ENV: 'development',
      TEST_USER_EMAIL: 'e2e+cleanup@dz23.com.br',
      DATABASE_URL: 'postgresql://dz23_app:placeholder@127.0.0.1:55433/dz23',
      DATABASE_MIGRATION_URL: 'postgresql://dz23_migrator:placeholder@127.0.0.1:55433/dz23',
    }, [], { createCleanupClient });

    expect(code).toBe(0);
    expect(state.cleanupUrls).toEqual([]);
    expect(state.shutdown).toHaveBeenCalledOnce();
    output.mockRestore();
  });

  it('F0-B7: sem DATABASE_MIGRATION_URL recusa com código fechado e não conecta', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ConfigService } = await import('../api/src/config/config.service.js');

    const code = await runTestUserCleanupCommand({
      NODE_ENV: 'development',
      TEST_USER_EMAIL: 'e2e+cleanup@dz23.com.br',
      DATABASE_URL: 'postgresql://dz23_app:placeholder@127.0.0.1:55433/dz23',
    });

    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('TEST_USER_CLEANUP_MIGRATION_URL_REQUIRED'));
    expect(ConfigService.fromEnv).not.toHaveBeenCalled();
    error.mockRestore();
  });

  // F0-E1 (auditoria Qwen da B8): o teste confere o TEXTO do comando de limpeza, não só os
  // parâmetros — uma troca de função ou de coluna no SQL tem que quebrar o teste.
  it('F0-E1: o comando de limpeza chama dz23_api.cleanup_operational_test_fixture($1) com as colunas esperadas', async () => {
    state.outerExecute.mockResolvedValueOnce({ rows: [{ id: '00000000-0000-4000-8000-000000000001' }] });
    state.transactionExecute.mockResolvedValueOnce({ rowCount: 1, rows: [{
      credentials: 0, sessions: 0, tenant_memberships: 0, company_memberships: 0, billing_customers: 0,
      subscriptions: 0, licenses: 0, workspaces: 0, companies: 0, tenants: 0, users: 1,
    }] });
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const code = await runTestUserCleanupCommand({
      NODE_ENV: 'development',
      TEST_USER_EMAIL: 'e2e+cleanup@dz23.com.br',
      DATABASE_URL: 'postgresql://dz23_app:placeholder@127.0.0.1:55433/dz23',
      DATABASE_MIGRATION_URL: 'postgresql://dz23_migrator:placeholder@127.0.0.1:55433/dz23',
    }, [], { createCleanupClient });

    expect(code).toBe(0);
    expect(state.cleanupQueries).toHaveLength(1);
    const text = state.cleanupQueries[0]!.replace(/\s+/gu, ' ').trim();
    expect(text).toBe('SELECT credentials, sessions, tenant_memberships, company_memberships, '
      + 'billing_customers, subscriptions, licenses, workspaces, companies, tenants, users '
      + 'FROM dz23_api.cleanup_operational_test_fixture($1)');
    expect(state.transactionExecute).toHaveBeenCalledWith(['00000000-0000-4000-8000-000000000001']);
    output.mockRestore();
  });

  // F0-E1 (auditoria Qwen da B8): falha ao fechar a conexão do migrador não some em silêncio;
  // é registrada com código fixo e só o nome do erro (sem mensagem, que pode trazer a URL).
  it('F0-E1: erro no end() da conexão do migrador é registrado sem dados sensíveis e não muda o resultado', async () => {
    state.outerExecute.mockResolvedValueOnce({ rows: [{ id: '00000000-0000-4000-8000-000000000001' }] });
    state.transactionExecute.mockResolvedValueOnce({ rowCount: 1, rows: [{
      credentials: 0, sessions: 0, tenant_memberships: 0, company_memberships: 0, billing_customers: 0,
      subscriptions: 0, licenses: 0, workspaces: 0, companies: 0, tenants: 0, users: 1,
    }] });
    state.cleanupEnd.mockRejectedValueOnce(new TypeError('end failed: segredo-x dz23_migrator postgresql e2e+cleanup@dz23.com.br'));
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const code = await runTestUserCleanupCommand({
      NODE_ENV: 'development',
      TEST_USER_EMAIL: 'e2e+cleanup@dz23.com.br',
      DATABASE_URL: 'postgresql://dz23_app:placeholder@127.0.0.1:55433/dz23',
      DATABASE_MIGRATION_URL: 'postgresql://dz23_migrator:placeholder@127.0.0.1:55433/dz23',
    }, [], { createCleanupClient });

    expect(code).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
    const logged = String(warn.mock.calls[0]?.[0]);
    expect(JSON.parse(logged)).toEqual({ event: 'TEST_USER_CLEANUP_CLIENT_END_FAILED', errorName: 'TypeError' });
    expect(logged).not.toMatch(/segredo|postgresql|dz23_migrator|e2e\+cleanup/u);
    output.mockRestore();
    warn.mockRestore();
  });
});
