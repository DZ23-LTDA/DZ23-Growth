/**
 * Limpeza do usuário criado pelo smoke de licença (F0-C4b item 14, F0-B7).
 *
 * A função public.cleanup_operational_test_user não é executável pelo dz23_app; roda com o
 * migrador (DATABASE_MIGRATION_URL). A limpeza só conta como comprovada quando a função
 * devolve a sua linha de contagem; qualquer outro desfecho (sem URL, conexão recusada,
 * erro na função) é "não comprovada" e o smoke falha. A conexão abre dentro do try, para
 * uma recusa de conexão não escapar como exceção solta no finally do smoke.
 */
export type CleanupClient = {
  connect(): Promise<unknown>;
  query(sql: string, params: unknown[]): Promise<{ rowCount: number | null }>;
  end(): Promise<unknown>;
};

export type CleanupResult =
  | { attempted: false; proven: true }
  | { attempted: true; proven: true }
  | { attempted: true; proven: false; reason: 'DATABASE_MIGRATION_URL_MISSING' | 'CLEANUP_FAILED' | 'CLEANUP_NOT_PROVEN' };

export const CLEANUP_OPERATIONAL_TEST_USER_SQL = `SELECT credentials, sessions, tenant_memberships, company_memberships, users
       FROM public.cleanup_operational_test_user($1)`;

export async function cleanupOperationalTestUser(input: {
  userId: string | undefined;
  migrationUrl: string | undefined;
  createClient: (connectionString: string) => CleanupClient;
}): Promise<CleanupResult> {
  if (!input.userId) return { attempted: false, proven: true };
  if (!input.migrationUrl) return { attempted: true, proven: false, reason: 'DATABASE_MIGRATION_URL_MISSING' };

  const client = input.createClient(input.migrationUrl);
  try {
    await client.connect();
    const result = await client.query(CLEANUP_OPERATIONAL_TEST_USER_SQL, [input.userId]);
    return result.rowCount === 1
      ? { attempted: true, proven: true }
      : { attempted: true, proven: false, reason: 'CLEANUP_NOT_PROVEN' };
  } catch {
    return { attempted: true, proven: false, reason: 'CLEANUP_FAILED' };
  } finally {
    await client.end().catch(() => undefined);
  }
}
