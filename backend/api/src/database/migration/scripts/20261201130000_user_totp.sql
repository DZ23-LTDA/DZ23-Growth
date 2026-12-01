-- F1-E3: verificação em duas etapas (TOTP) com códigos de recuperação. Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- public.user_totp: uma linha por usuário.
--   secret_encrypted     segredo TOTP cifrado pela aplicação (AES-256-GCM, envelope do
--                        IntegrationCredentialCrypto com keyId auth-totp-v1 e AAD do usuário;
--                        chave derivada do segredo da aplicação). O segredo em claro nunca chega aqui.
--   confirmed_at         NULL = configuração pendente (2FA ainda desligado).
--   recovery_codes_hash  HMAC-SHA-256 (hex) dos 10 códigos de recuperação; o código usado sai da lista.
--   last_used_step       último passo TOTP aceito (o mesmo código não entra duas vezes).
--   failed_attempts, locked_until   trava de 15 min depois de 10 erros seguidos.
-- public.user_totp_challenges: o desafio do login entre a senha e o código. Só o hash do token
--   (o id que o navegador recebe nunca é gravado); morre em 5 erros (CHECK) ou no expires_at.
--
-- Escopo por usuário, como user_credentials: RLS lendo dz23.credential_user_id (o login ainda não
-- tem empresa; a configuração do 2FA é da pessoa, não da empresa). Sem escopo, nada.
-- lock_timeout curto: tabelas novas pegam trava rápida; com fila de bloqueio, falha rápido.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $user_totp_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_USER_TOTP_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('dz23_api.users') IS NULL THEN
    RAISE EXCEPTION 'DZ23_USER_TOTP_USERS_MISSING'
      USING HINT = 'A linha de base (dz23_api.users) precisa estar aplicada.';
  END IF;
END
$user_totp_role$;

CREATE TABLE public.user_totp (
    user_id uuid NOT NULL,
    secret_encrypted bytea NOT NULL,
    confirmed_at timestamp with time zone,
    recovery_codes_hash text[] DEFAULT '{}'::text[] NOT NULL,
    last_used_step bigint,
    failed_attempts integer DEFAULT 0 NOT NULL,
    locked_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_totp_pkey PRIMARY KEY (user_id),
    CONSTRAINT user_totp_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE,
    CONSTRAINT user_totp_secret_check CHECK (pg_catalog.octet_length(secret_encrypted) BETWEEN 16 AND 4096),
    CONSTRAINT user_totp_recovery_codes_check CHECK (pg_catalog.cardinality(recovery_codes_hash) <= 10),
    CONSTRAINT user_totp_last_used_step_check CHECK (last_used_step IS NULL OR last_used_step >= 0),
    CONSTRAINT user_totp_failed_attempts_check CHECK (failed_attempts BETWEEN 0 AND 100)
);

CREATE TABLE public.user_totp_challenges (
    id uuid NOT NULL,
    user_id uuid NOT NULL,
    token_hash text NOT NULL,
    login_context jsonb NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_totp_challenges_pkey PRIMARY KEY (id),
    CONSTRAINT user_totp_challenges_token_hash_key UNIQUE (token_hash),
    CONSTRAINT user_totp_challenges_user_id_fkey FOREIGN KEY (user_id) REFERENCES dz23_api.users(id) ON DELETE CASCADE,
    CONSTRAINT user_totp_challenges_token_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT user_totp_challenges_context_check CHECK (pg_catalog.jsonb_typeof(login_context) = 'object'),
    CONSTRAINT user_totp_challenges_attempts_check CHECK (attempts BETWEEN 0 AND 5)
);

CREATE INDEX idx_user_totp_challenges_user_expires
  ON public.user_totp_challenges USING btree (user_id, expires_at);

-- RLS por usuário (mesmo escopo de user_credentials). current_setting(..., true) devolve NULL sem
-- escopo: a comparação falha e nada é lido nem gravado.
ALTER TABLE public.user_totp ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_totp FORCE ROW LEVEL SECURITY;
CREATE POLICY user_totp_app_select ON public.user_totp FOR SELECT TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY user_totp_app_insert ON public.user_totp FOR INSERT TO dz23_app
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY user_totp_app_update ON public.user_totp FOR UPDATE TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)))
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY user_totp_app_delete ON public.user_totp FOR DELETE TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY user_totp_migrator ON public.user_totp TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.user_totp_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_totp_challenges FORCE ROW LEVEL SECURITY;
CREATE POLICY user_totp_challenges_app_select ON public.user_totp_challenges FOR SELECT TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY user_totp_challenges_app_insert ON public.user_totp_challenges FOR INSERT TO dz23_app
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY user_totp_challenges_app_update ON public.user_totp_challenges FOR UPDATE TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)))
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY user_totp_challenges_app_delete ON public.user_totp_challenges FOR DELETE TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)));
CREATE POLICY user_totp_challenges_migrator ON public.user_totp_challenges TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: nada para PUBLIC nem para os demais papéis de execução; o app lê e mantém.
REVOKE ALL ON TABLE public.user_totp FROM PUBLIC;
REVOKE ALL ON TABLE public.user_totp FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_totp TO dz23_app;
REVOKE ALL ON TABLE public.user_totp_challenges FROM PUBLIC;
REVOKE ALL ON TABLE public.user_totp_challenges FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_totp_challenges TO dz23_app;

-- Conferência final: privilégio efetivo e RLS forçado com as políticas. Se algo sobrar ou
-- faltar, a migração falha e desfaz tudo.
DO $user_totp_check$
DECLARE
  qualified text;
  runtime_role text;
BEGIN
  FOREACH qualified IN ARRAY ARRAY['public.user_totp', 'public.user_totp_challenges'] LOOP
    IF pg_catalog.has_table_privilege('public', qualified, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'DZ23_USER_TOTP_PUBLIC_ACCESS:%', qualified;
    END IF;
    IF pg_catalog.has_table_privilege('dz23_app', qualified, 'TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'DZ23_USER_TOTP_APP_EXCESS:%', qualified;
    END IF;
    IF NOT (pg_catalog.has_table_privilege('dz23_app', qualified, 'SELECT')
            AND pg_catalog.has_table_privilege('dz23_app', qualified, 'INSERT')
            AND pg_catalog.has_table_privilege('dz23_app', qualified, 'UPDATE')
            AND pg_catalog.has_table_privilege('dz23_app', qualified, 'DELETE')) THEN
      RAISE EXCEPTION 'DZ23_USER_TOTP_APP_ACCESS_MISSING:%', qualified;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, qualified, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
        RAISE EXCEPTION 'DZ23_USER_TOTP_RUNTIME_ACCESS:%:%', runtime_role, qualified;
      END IF;
    END LOOP;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = qualified::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
    ) OR (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid = qualified::pg_catalog.regclass
    ) <> 5 THEN
      RAISE EXCEPTION 'DZ23_USER_TOTP_RLS_MISSING:%', qualified;
    END IF;
  END LOOP;
END
$user_totp_check$;

SET LOCAL search_path TO DEFAULT;
