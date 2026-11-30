import type { PoolClient } from 'pg';

/*
 * F0-C4: auditoria e evidência são append-only (gatilho dz23_private.reject_audit_mutation recusa
 * UPDATE, DELETE e TRUNCATE até do dono). Só a limpeza de fixture de teste, como o migrador (dono
 * das tabelas), desliga esses gatilhos dentro da própria transação e os religa antes do COMMIT —
 * o mesmo padrão do teste de onboarding operacional. A aplicação nunca consegue fazer isso.
 */
export async function withAuditTriggersDisabled<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  const { rows } = await client.query<{ target: string; trigger: string }>(`
    SELECT format('%I.%I', n.nspname, c.relname) AS target, quote_ident(t.tgname) AS trigger
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE p.proname = 'reject_audit_mutation' AND NOT t.tgisinternal
  `);
  for (const row of rows) await client.query(`ALTER TABLE ${row.target} DISABLE TRIGGER ${row.trigger}`);
  const result = await work();
  for (const row of rows) await client.query(`ALTER TABLE ${row.target} ENABLE TRIGGER ${row.trigger}`);
  return result;
}
