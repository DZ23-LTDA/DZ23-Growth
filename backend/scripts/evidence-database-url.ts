/**
 * F0-B7: banco dos scripts de evidência que leem várias empresas (go-live-provider-evidence,
 * sofia-whatsapp-smoke). O papel do app (dz23_app) tem RLS forçada por empresa e veria vazio;
 * o migrador tem a política irrestrita. A sessão é aberta só de leitura logo após conectar.
 */
export const EVIDENCE_READ_ONLY_SQL = 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY';

export function readEvidenceDatabaseUrl(env: NodeJS.ProcessEnv):
  | { ok: true; url: string }
  | { ok: false; code: 'DATABASE_MIGRATION_URL_REQUIRED' } {
  const url = env.DATABASE_MIGRATION_URL?.trim();
  return url ? { ok: true, url } : { ok: false, code: 'DATABASE_MIGRATION_URL_REQUIRED' };
}
