import { EMAIL_PROOF_REVIEW_PENDING, UNDECIDED_REVIEW_SQL } from '../../auth/session-audit/email-proof-review.js';
import { isAccessKind } from './erasure-log.js';

import type { Client } from 'pg';
import type { AccessKind, Erasure } from './erasure-log.js';

/*
 * PEND-345: a cópia de segurança devolve o acesso como ele era na hora dela, e o banco não sabe o que foi removido ou suspenso depois. Na dúvida, nada
 * do que ela trouxe abre o sistema sozinho: tudo volta suspenso ou encerrado, e cada pessoa refaz o seu.
 *
 * O que mudou no acesso depois da cópia o registro de fora conhece (migrações 20261229000910 e 20261229000960): `restoredEntries` acha o que voltou e
 * `endRestoredEntry` o encerra de novo. Ele só diz o que mudou e quando, nunca para quê: o papel volta ao menor, o perfil fica sem permissão e o
 * aplicativo antigo não aceita código, até quem administra decidir. Quando o registro não prova o que mudou, `retireEveryPassword` encerra todas as senhas.
 *
 * Ninguém fica sem entrar: a senha que não mudou, o Google e o aplicativo autenticador continuam valendo (menos para quem administra e ligou o aplicativo
 * depois da cópia: `askEmailProof`), a senha se redefine pelo e-mail, a chave de acesso se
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
  // O pedido que a cópia trouxe pode ter sido recusado ou cancelado depois dela, e a espera dele já teria passado: a pessoa pede de novo.
  { name: 'pedidosDeRecuperacao', table: 'auth_second_factor_requests', statement: `UPDATE public.auth_second_factor_requests SET status = 'cancelled', resolved_at = pg_catalog.now(), resolved_by = '${RESTORED_ACCESS_ACTOR}' WHERE status = 'open'` },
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

/** O que muda de ida e de volta conta pelo último dos dois. */
const SUBJECT_OF: Record<AccessKind, string> = { senha: 'senha', vinculo_fim: 'vinculo', vinculo_volta: 'vinculo', papel: 'papel', perfil: 'perfil', aplicativo_fim: 'aplicativo', aplicativo_volta: 'aplicativo' };

/** Dono, administrador e administração master, pelo identificador da pessoa. */
const ADMINISTERS = (user: string): string => `(EXISTS (SELECT 1 FROM public.tenant_memberships AS m WHERE m.user_id = ${user}::text AND m.status = 'active'
        AND (m.role IN ('tenant_owner', 'tenant_admin') OR pg_catalog.starts_with(m.role, 'platform_')))
      OR EXISTS (SELECT 1 FROM public.company_memberships AS m WHERE m.user_id = ${user}::text AND m.status = 'active'
        AND (m.role IN ('tenant_owner', 'tenant_admin', 'company_owner', 'company_admin') OR pg_catalog.starts_with(m.role, 'platform_'))))`;
const WANTED = 'unnest($1::uuid[], $2::timestamptz[]) AS e (id, at)';
/** O maior passo que o aplicativo aceita guardar: nenhum código de agora em diante é mais novo que ele. */
const NO_MORE_CODES = Number.MAX_SAFE_INTEGER;

/** O acesso que a cópia trouxe de volta, contra a última mudança que o registro conhece de cada um. Só lê. */
export async function restoredEntries(admin: Client, entries: readonly Erasure[]): Promise<Erasure[]> {
  const last = new Map<string, Erasure>();
  for (const entry of entries) {
    if (!isAccessKind(entry.kind)) continue;
    const key = `${SUBJECT_OF[entry.kind]}:${entry.subjectId}`;
    if (!(Date.parse(last.get(key)?.erasedAt ?? '') > Date.parse(entry.erasedAt))) last.set(key, entry);
  }
  const back = async (kind: Erasure['kind'], query: string): Promise<Erasure[]> => {
    const wanted = [...last.values()].filter((entry) => entry.kind === kind);
    if (wanted.length === 0) return [];
    const found = new Set((await admin.query<{ id: string }>(query, [wanted.map((entry) => entry.subjectId), wanted.map((entry) => entry.erasedAt)])).rows.map((row) => row.id));
    return wanted.filter((entry) => found.has(entry.subjectId));
  };
  return [
    // Vem primeiro: quem administra é visto pelo papel que a cópia trouxe, antes de ele voltar ao menor.
    // Sem o aplicativo na cópia, a conta que já pedia o código abriria sem ele: pela senha dela ou, para quem administra, também pelo Google.
    ...await back('aplicativo_volta', `SELECT e.id::text AS id FROM ${WANTED} LEFT JOIN public.user_totp AS t ON t.user_id = e.id AND t.confirmed_at IS NOT NULL
      WHERE t.confirmed_at < e.at OR (t.user_id IS NULL AND EXISTS (SELECT 1 FROM public.user_credentials AS c
        WHERE c.user_id = e.id AND c.status = 'active' AND (c.password_changed_at IS NULL OR c.password_changed_at < e.at)))
        OR (t.user_id IS NULL AND EXISTS (SELECT 1 FROM dz23_api.users AS u WHERE u.id = e.id) AND ${ADMINISTERS('e.id')}
        AND NOT EXISTS (SELECT 1 FROM public.user_credentials AS c
          WHERE c.user_id = e.id AND ((c.status = 'revoked' AND NOT c.email_verified) OR (c.status = 'active' AND c.password_changed_at >= e.at))))`),
    ...await back('senha', `SELECT c.user_id::text AS id FROM public.user_credentials AS c JOIN ${WANTED} ON e.id = c.user_id
      WHERE c.status = 'active' AND (c.password_changed_at IS NULL OR c.password_changed_at < e.at)`),
    ...await back('vinculo_fim', `SELECT m.id::text AS id FROM (SELECT id, status FROM public.tenant_memberships UNION ALL SELECT id, status FROM public.company_memberships) AS m
      JOIN ${WANTED} ON e.id = m.id WHERE m.status IN ('active', 'invited')`),
    ...await back('papel', `SELECT m.id::text AS id FROM (SELECT id, access_changed_at FROM public.tenant_memberships UNION ALL SELECT id, access_changed_at FROM public.company_memberships) AS m
      JOIN ${WANTED} ON e.id = m.id WHERE m.access_changed_at IS NULL OR m.access_changed_at < e.at`),
    ...await back('perfil', `SELECT p.id::text AS id FROM public.access_profiles AS p JOIN ${WANTED} ON e.id = p.id WHERE NOT p.is_system AND (p.access_changed_at IS NULL OR p.access_changed_at < e.at)`),
    ...await back('aplicativo_fim', `SELECT t.user_id::text AS id FROM public.user_totp AS t JOIN ${WANTED} ON e.id = t.user_id WHERE t.confirmed_at < e.at`),
  ];
}

/**
 * O registro não diz se a pessoa foi suspensa ou removida, nem para que papel foi: fica suspensa, que não entra, com o menor papel, e quem administra a
 * empresa decide. O aplicativo desligado sai; o trocado continua pedindo o código, mas não aceita nenhum: a liberação é da Administração Master.
 */
export async function endRestoredEntry(admin: Client, { kind, subjectId, erasedAt }: Erasure): Promise<void> {
  if (kind === 'senha') {
    await admin.query("UPDATE public.user_credentials SET status = 'revoked', password_changed_at = $2, updated_at = pg_catalog.now() WHERE user_id = $1 AND status = 'active'", [subjectId, erasedAt]);
  } else if (kind === 'vinculo_fim') {
    for (const table of ['tenant_memberships', 'company_memberships']) {
      await admin.query(`UPDATE public.${table} SET status = 'suspended', updated_at = pg_catalog.now() WHERE id = $1 AND status IN ('active', 'invited')`, [subjectId]);
    }
  } else if (kind === 'papel') {
    // Uma vez só: quem reativar a pessoa escolhe o papel de novo, em vez de devolver o antigo com um clique.
    for (const [table, none] of [['tenant_memberships', ''], ['company_memberships', ', access_profile_id = NULL']] as const) {
      await admin.query(`UPDATE public.${table} SET role = 'viewer'${none}, status = CASE WHEN status IN ('active', 'invited') THEN 'suspended' ELSE status END, access_changed_at = $2, updated_at = pg_catalog.now()
        WHERE id = $1 AND (access_changed_at IS NULL OR access_changed_at < $2)`, [subjectId, erasedAt]);
    }
  } else if (kind === 'perfil') {
    await admin.query('DELETE FROM public.access_profile_grants WHERE profile_id = $1', [subjectId]);
    await admin.query('UPDATE public.access_profiles SET access_changed_at = $2, updated_at = pg_catalog.now() WHERE id = $1', [subjectId, erasedAt]);
  } else if (kind === 'aplicativo_fim') {
    await admin.query('DELETE FROM public.user_totp WHERE user_id = $1 AND confirmed_at < $2', [subjectId, erasedAt]);
  } else if (kind === 'aplicativo_volta') {
    const { rowCount } = await admin.query('UPDATE public.user_totp SET last_used_step = $3, confirmed_at = $2, updated_at = pg_catalog.now() WHERE user_id = $1 AND confirmed_at IS NOT NULL', [subjectId, erasedAt, NO_MORE_CODES]);
    if (rowCount === 0) await admin.query("UPDATE public.user_credentials SET status = 'revoked', updated_at = pg_catalog.now() WHERE user_id = $1 AND status = 'active'", [subjectId]);
    if (rowCount === 0) await askEmailProof(admin, subjectId);
  }
}

/**
 * Quem administra e não tem o aplicativo na cópia só volta depois de abrir o link do e-mail e ativar a proteção de novo: nem a senha da cópia nem o
 * Google bastam. Sem `userId`, quando o registro não prova quem tinha o aplicativo, vale para todos. Entram na conferência do servidor
 * (scripts/platform-owner-access-review.ts). Diz quantos.
 */
export async function askEmailProof(admin: Client, userId: string | null = null): Promise<number> {
  const { rows } = await admin.query<{ id: string }>(`INSERT INTO public.user_credentials AS c (id, user_id, password_hash, password_algorithm, password_version, status, email_verified)
    SELECT pg_catalog.gen_random_uuid(), u.id, '!', 'argon2id', 1, 'revoked', false FROM dz23_api.users AS u
     WHERE ($1::uuid IS NULL OR u.id = $1::uuid) AND ${ADMINISTERS('u.id')}
       AND NOT EXISTS (SELECT 1 FROM public.user_totp AS t WHERE t.user_id = u.id AND t.confirmed_at IS NOT NULL)
    ON CONFLICT (user_id) DO UPDATE SET status = 'revoked', email_verified = false, updated_at = pg_catalog.now()
    RETURNING c.user_id::text AS id`, [userId]);
  const asked = [rows.map((row) => row.id)];
  await admin.query('SELECT public.second_factor_end_grace(u.id) FROM pg_catalog.unnest($1::uuid[]) AS u (id)', asked);
  await admin.query(`INSERT INTO public.auth_session_audit_events (id, user_id, action, status, reason_code)
    SELECT pg_catalog.gen_random_uuid(), u.id, 'session_validated', 'success', '${EMAIL_PROOF_REVIEW_PENDING}' FROM pg_catalog.unnest($1::uuid[]) AS u (id)
     WHERE NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events AS pending WHERE pending.user_id = u.id AND ${UNDECIDED_REVIEW_SQL})`, asked);
  return rows.length;
}

/** Nenhuma senha da cópia vale: cada pessoa cria a sua pelo e-mail. Diz quantas caíram agora. */
export async function retireEveryPassword(admin: Client): Promise<number> {
  return (await admin.query("UPDATE public.user_credentials SET status = 'revoked', updated_at = pg_catalog.now() WHERE status = 'active'")).rowCount ?? 0;
}

/** Empresas em que alguém saiu ou mudou de papel, segundo o registro, e que ficaram sem quem as administre: quem entrou no lugar não está na cópia. */
export async function companiesWithoutAdmin(admin: Client, entries: readonly Erasure[]): Promise<Array<{ tenantId: string; companyId: string }>> {
  const tenants = [...new Set(entries.filter((entry) => entry.kind === 'vinculo_fim' || entry.kind === 'papel').map((entry) => entry.tenantId))];
  if (tenants.length === 0) return [];
  // A mesma regra de quem administra que protege o último administrador (membership.database-client.ts).
  return (await admin.query<{ tenantId: string; companyId: string }>(`SELECT c.tenant_id::text AS "tenantId", c.id::text AS "companyId" FROM public.companies AS c
     WHERE c.tenant_id::text = ANY ($1::text[]) AND c.status = 'active' AND NOT EXISTS (
       SELECT 1 FROM public.company_memberships AS m JOIN public.tenant_memberships AS t ON t.tenant_id = m.tenant_id AND t.user_id = m.user_id
        WHERE m.tenant_id = c.tenant_id::text AND m.company_id = c.id::text AND m.status = 'active' AND t.status = 'active'
          AND (t.role IN ('tenant_owner', 'tenant_admin') OR (t.role NOT IN ('platform_owner', 'system') AND m.role IN ('tenant_owner', 'tenant_admin', 'company_owner', 'company_admin'))))
     ORDER BY 1, 2`, [tenants])).rows;
}
