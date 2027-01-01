-- CHAVE-1: chave de acesso, confirmação de identidade e códigos de recuperação da conta. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Não apaga nem altera dado.
--
-- public.account_recovery_codes: uma linha por pessoa, com os códigos que servem à conta inteira e não dependem do aplicativo
--   autenticador. Só o HMAC-SHA-256 (hex) de cada código; o usado sai da lista. Trava de 15 min depois de 10 erros seguidos.
--   Os códigos já gerados com o aplicativo autenticador continuam em public.user_totp, valendo como antes.
-- public.passkey_challenges: finalidade 'step_up' (confirmação da sessão aberta) e a sessão que pediu o desafio.
-- public.google_auth_identities: a pessoa passa a ler a própria identidade Google pela conta, para o servidor saber por onde ela entra.
--   Só leitura; gravar continua exigindo a identidade confirmada pelo Google.
--
-- Reversão manual: scripts/down/20261229000500_chave_de_acesso_e_codigos_da_conta.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $chave_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_CHAVE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$chave_role$;

CREATE TABLE public.account_recovery_codes (
    user_id uuid NOT NULL,
    codes_hash text[] NOT NULL,
    generated_at timestamp with time zone NOT NULL,
    failed_attempts integer DEFAULT 0 NOT NULL,
    locked_until timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT account_recovery_codes_pkey PRIMARY KEY (user_id),
    CONSTRAINT account_recovery_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE,
    CONSTRAINT account_recovery_codes_hash_check
      CHECK (pg_catalog.cardinality(codes_hash) <= 10 AND pg_catalog.array_to_string(codes_hash, ',') ~ '^([0-9a-f]{64}(,[0-9a-f]{64})*)?$'),
    CONSTRAINT account_recovery_codes_failed_attempts_check CHECK (failed_attempts BETWEEN 0 AND 100)
);

-- RLS por pessoa, no mesmo escopo de user_totp: sem escopo, nada é lido nem gravado.
ALTER TABLE public.account_recovery_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.account_recovery_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY account_recovery_codes_app_select ON public.account_recovery_codes FOR SELECT TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY account_recovery_codes_app_insert ON public.account_recovery_codes FOR INSERT TO dz23_app
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY account_recovery_codes_app_update ON public.account_recovery_codes FOR UPDATE TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)))
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY account_recovery_codes_app_delete ON public.account_recovery_codes FOR DELETE TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY account_recovery_codes_migrator ON public.account_recovery_codes TO dz23_migrator
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.account_recovery_codes FROM PUBLIC;
REVOKE ALL ON TABLE public.account_recovery_codes FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_recovery_codes TO dz23_app;

ALTER TABLE public.passkey_challenges ADD COLUMN session_id uuid;
ALTER TABLE public.passkey_challenges DROP CONSTRAINT passkey_challenges_purpose_check;
ALTER TABLE public.passkey_challenges ADD CONSTRAINT passkey_challenges_purpose_check
  CHECK ((purpose = ANY (ARRAY['registration'::text, 'authentication'::text, 'step_up'::text])));
COMMENT ON COLUMN public.passkey_challenges.session_id IS
  'Sessão que pediu o desafio (cadastro e confirmação). Vazio só na entrada, quando ainda não há sessão.';

CREATE POLICY google_auth_identities_own_select ON public.google_auth_identities FOR SELECT TO dz23_app
  USING (((user_id)::text = NULLIF(pg_catalog.current_setting('dz23.credential_user_id'::text, true), ''::text)));

-- Conferência final: privilégio efetivo e RLS forçado. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $chave_check$
DECLARE
  qualified constant text := 'public.account_recovery_codes';
  runtime_role text;
  privilege text;
BEGIN
  FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', qualified, privilege) <> (privilege IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) THEN
      RAISE EXCEPTION 'DZ23_CHAVE_APP_PRIVILEGE:%', privilege;
    END IF;
    IF pg_catalog.has_table_privilege('public', qualified, privilege) THEN
      RAISE EXCEPTION 'DZ23_CHAVE_PUBLIC_ACCESS:%', privilege;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, qualified, privilege) THEN
        RAISE EXCEPTION 'DZ23_CHAVE_RUNTIME_ACCESS:%:%', runtime_role, privilege;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
     WHERE c.oid = qualified::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) OR (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid = qualified::pg_catalog.regclass
  ) <> 5 THEN
    RAISE EXCEPTION 'DZ23_CHAVE_RLS_MISSING:%', qualified;
  END IF;
END
$chave_check$;

SET LOCAL search_path TO DEFAULT;
