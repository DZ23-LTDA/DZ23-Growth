import type { Client } from 'pg';
import type { Erasure } from './erasure-log.js';

/*
 * PEND-345: a cópia de segurança devolve o acesso como ele era na hora dela, e o banco não sabe o que foi removido ou suspenso depois. Na dúvida, nada
 * do que ela trouxe abre o sistema sozinho: tudo volta suspenso ou encerrado, e cada pessoa refaz o seu.
 *
 * A senha trocada e o vínculo encerrado depois da cópia o registro de fora conhece (migração 20261229000910): `restoredEntries` acha os que voltaram e
 * `endRestoredEntry` os encerra de novo. Quando o registro não prova o que mudou, `retireEveryPassword` encerra todas as senhas.
 *
 * Ninguém fica sem entrar: a senha que não mudou, o Google e o aplicativo autenticador continuam valendo, a senha se redefine pelo e-mail, a chave de acesso se
 * reativa na conta com o próprio aparelho, e quem perdeu o segundo fator pede a liberação à Administração Master. Por isso também fica o link da
 * contratação (billing_onboarding_requests): é o único jeito de entrar de quem ainda não criou a senha, e vence em 72 horas.
 */
export const RESTORED_ACCESS_ACTOR = 'sistema:restauracao-de-copia';

const revoke = (table: string, where: string): string => `UPDATE public.${table} SET status = 'revoked', revoked_at = pg_catalog.now(), updated_at = pg_catalog.now() WHERE ${where}`;

/** Tabela por tabela. `seg13-acesso-da-copia.test.ts` exige que toda tabela que guarda um acesso esteja aqui ou diga por que não. */
export const RESTORED_ACCESS: ReadonlyArray<{ name: string; table: string; statement: string }> = [
  { name: 'chavesDeAcesso', table: 'user_passkeys', statement: 'UPDATE public.user_passkeys SET suspended_at = pg_catalog.now() WHERE suspended_at IS NULL' },
  { name: 'pedidosDeChave', table: 'passkey_challenges', statement: 'DELETE FROM public.passkey_challenges' },
  { name: 'sessoes', table: 'auth_sessions', statement: revoke('auth_sessions', "status <> 'revoked'") },
  { name: 'loginsEmAndamento', table: 'user_totp_challenges', statement: 'DELETE FROM public.user_totp_challenges' },
  { name: 'codigosDeRecuperacao', table: 'account_recovery_codes', statement: "UPDATE public.account_recovery_codes SET codes_hash = '{}', updated_at = pg_catalog.now() WHERE pg_catalog.cardinality(codes_hash) > 0" },
  { name: 'codigosDoAplicativo', table: 'user_totp', statement: "UPDATE public.user_totp SET recovery_codes_hash = '{}', updated_at = pg_catalog.now() WHERE pg_catalog.cardinality(recovery_codes_hash) > 0" },
  { name: 'linksDeSenha', table: 'auth_password_reset_tokens', statement: revoke('auth_password_reset_tokens', "status = 'pending'") },
  { name: 'convites', table: 'auth_team_invitations', statement: revoke('auth_team_invitations', "status = 'pending'") },
  { name: 'convitesDeEmpresa', table: 'auth_claim_tokens', statement: revoke('auth_claim_tokens', "status = 'pending'") },
  // As conexões de IA entram por estas chaves.
  { name: 'chavesDeApi', table: 'developer_api_keys', statement: `UPDATE public.developer_api_keys SET active = false, updated_by = '${RESTORED_ACCESS_ACTOR}', updated_at = pg_catalog.now() WHERE active` },
  { name: 'convitesDeFora', table: 'external_access_grants', statement: revoke('external_access_grants', "status = 'pending'") },
  { name: 'sessoesDeFora', table: 'external_sessions', statement: revoke('external_sessions', "status = 'active'") },
  // Aparelho de onde a pessoa saiu não volta a receber avisos: cada um liga de novo.
  { name: 'avisosNoAparelho', table: 'push_subscriptions', statement: 'DELETE FROM public.push_subscriptions' },
  { name: 'linksDeDocumento', table: 'document_shares', statement: 'UPDATE public.document_shares SET revoked_at = pg_catalog.now() WHERE revoked_at IS NULL' },
  { name: 'linksDeOrcamento', table: 'quote_share_links', statement: `UPDATE public.quote_share_links SET revoked_at = pg_catalog.now(), updated_by = '${RESTORED_ACCESS_ACTOR}' WHERE revoked_at IS NULL` },
];

/** Suspende ou encerra tudo de uma vez, na transação de quem chama, e diz quanto havia de cada um. Repetir não muda o que já saiu. */
export async function suspendRestoredAccess(admin: Client): Promise<Record<string, number>> {
  const suspended: Record<string, number> = {};
  for (const { name, statement } of RESTORED_ACCESS) suspended[name] = (await admin.query(statement)).rowCount ?? 0;
  return suspended;
}

/** A senha e os vínculos que a cópia trouxe de volta, contra a última mudança que o registro conhece de cada um. Só lê. */
export async function restoredEntries(admin: Client, entries: readonly Erasure[]): Promise<Erasure[]> {
  const last = new Map<string, Erasure>();
  for (const entry of entries) {
    if (entry.kind !== 'senha' && entry.kind !== 'vinculo_fim' && entry.kind !== 'vinculo_volta') continue;
    const key = `${entry.kind === 'senha'}:${entry.subjectId}`;
    if (!(Date.parse(last.get(key)?.erasedAt ?? '') > Date.parse(entry.erasedAt))) last.set(key, entry);
  }
  const back = async (kind: Erasure['kind'], query: string): Promise<Erasure[]> => {
    const wanted = [...last.values()].filter((entry) => entry.kind === kind);
    if (wanted.length === 0) return [];
    const found = new Set((await admin.query<{ id: string }>(query, [wanted.map((entry) => entry.subjectId), wanted.map((entry) => entry.erasedAt)])).rows.map((row) => row.id));
    return wanted.filter((entry) => found.has(entry.subjectId));
  };
  return [
    ...await back('senha', `SELECT c.user_id::text AS id FROM public.user_credentials AS c JOIN unnest($1::uuid[], $2::timestamptz[]) AS e (id, at) ON e.id = c.user_id
      WHERE c.status = 'active' AND (c.password_changed_at IS NULL OR c.password_changed_at < e.at)`),
    ...await back('vinculo_fim', `SELECT m.id::text AS id FROM (SELECT id, status FROM public.tenant_memberships UNION ALL SELECT id, status FROM public.company_memberships) AS m
      JOIN unnest($1::uuid[], $2::timestamptz[]) AS e (id, at) ON e.id = m.id WHERE m.status IN ('active', 'invited')`),
  ];
}

/** O registro não diz se a pessoa foi suspensa ou removida: fica suspensa, que também não entra, e quem administra a empresa decide. */
export async function endRestoredEntry(admin: Client, { kind, subjectId, erasedAt }: Erasure): Promise<void> {
  if (kind === 'senha') {
    await admin.query("UPDATE public.user_credentials SET status = 'revoked', password_changed_at = $2, updated_at = pg_catalog.now() WHERE user_id = $1 AND status = 'active'", [subjectId, erasedAt]);
  } else if (kind === 'vinculo_fim') {
    for (const table of ['tenant_memberships', 'company_memberships']) {
      await admin.query(`UPDATE public.${table} SET status = 'suspended', updated_at = pg_catalog.now() WHERE id = $1 AND status IN ('active', 'invited')`, [subjectId]);
    }
  }
}

/** Nenhuma senha da cópia vale: cada pessoa cria a sua pelo e-mail. Diz quantas caíram agora. */
export async function retireEveryPassword(admin: Client): Promise<number> {
  return (await admin.query("UPDATE public.user_credentials SET status = 'revoked', updated_at = pg_catalog.now() WHERE status = 'active'")).rowCount ?? 0;
}

/** Empresas em que alguém saiu, segundo o registro, e que ficaram sem quem as administre: quem entrou no lugar não está na cópia. */
export async function companiesWithoutAdmin(admin: Client, entries: readonly Erasure[]): Promise<Array<{ tenantId: string; companyId: string }>> {
  const tenants = [...new Set(entries.filter((entry) => entry.kind === 'vinculo_fim').map((entry) => entry.tenantId))];
  if (tenants.length === 0) return [];
  // A mesma regra de quem administra que protege o último administrador (membership.database-client.ts).
  return (await admin.query<{ tenantId: string; companyId: string }>(`SELECT c.tenant_id::text AS "tenantId", c.id::text AS "companyId" FROM public.companies AS c
     WHERE c.tenant_id::text = ANY ($1::text[]) AND c.status = 'active' AND NOT EXISTS (
       SELECT 1 FROM public.company_memberships AS m JOIN public.tenant_memberships AS t ON t.tenant_id = m.tenant_id AND t.user_id = m.user_id
        WHERE m.tenant_id = c.tenant_id::text AND m.company_id = c.id::text AND m.status = 'active' AND t.status = 'active'
          AND (t.role IN ('tenant_owner', 'tenant_admin') OR (t.role NOT IN ('platform_owner', 'system') AND m.role IN ('tenant_owner', 'tenant_admin', 'company_owner', 'company_admin'))))
     ORDER BY 1, 2`, [tenants])).rows;
}
