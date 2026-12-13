import type { PoolClient } from 'pg';

/*
 * F0-C4: auditoria e evidência são append-only (gatilho dz23_private.reject_audit_mutation recusa
 * UPDATE, DELETE e TRUNCATE até do dono). Só a limpeza de fixture de teste, como o migrador (dono
 * das tabelas), desliga esses gatilhos dentro da própria transação e os religa antes do COMMIT —
 * o mesmo padrão do teste de onboarding operacional. A aplicação nunca consegue fazer isso.
 *
 * F4-FIX-O3: as tabelas só-inserção da F3/F4 (razão, regras e cálculos fiscais, perfil fiscal, documentos fiscais v2,
 * certificados, arquivos, transporte…) recusam TRUNCATE com gatilhos próprios (`fin_reject_mutation`,
 * `f4_fiscal_reject_mutation`, `f4_certificates_reject_mutation`…), de propósito. O `TRUNCATE companies … CASCADE` da
 * limpeza de fixture alcança essas tabelas pelas FKs compostas da empresa; por isso a limpeza desliga também todo
 * gatilho de TRUNCATE (só o de instrução: os de linha, que guardam UPDATE/DELETE, continuam ligados), dentro da mesma
 * transação, e religa antes do COMMIT. Nada muda nas migrações: para o app, TRUNCATE continua recusado.
 */
const TRUNCATE_TRIGGER_BIT = 32;

export async function withAuditTriggersDisabled<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  const { rows } = await client.query<{ target: string; trigger: string }>(`
    SELECT format('%I.%I', n.nspname, c.relname) AS target, quote_ident(t.tgname) AS trigger
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE NOT t.tgisinternal
      AND (p.proname = 'reject_audit_mutation' OR (t.tgtype & ${TRUNCATE_TRIGGER_BIT}) <> 0)
  `);
  for (const row of rows) await client.query(`ALTER TABLE ${row.target} DISABLE TRIGGER ${row.trigger}`);
  const result = await work();
  for (const row of rows) await client.query(`ALTER TABLE ${row.target} ENABLE TRIGGER ${row.trigger}`);
  return result;
}
