-- F7-A5 (REQ-F7-031, REQ-F7-032, REQ-F7-065; ADR-0011; plano da F7, decisões 8 a 10): servidor OAuth 2.1 próprio, usado pela
-- API pública e pelo MCP. Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (5 tabelas, 1
-- função de gatilho, gatilhos, índices e políticas); não muda tabela existente nem apaga dado. Número reservado pelo plano
-- da F7 para a A5 (20270101000300).
--
-- Tabelas:
--   oauth_clients       aplicativo conhecido pela empresa: cadastrado à mão ou CIMD (client_id = endereço do documento).
--   oauth_grants        autorização = família de tokens: pessoa + empresa + aplicativo + escopos + recurso.
--   oauth_codes         código de autorização de uso único (um por autorização), com o desafio PKCE S256.
--   oauth_tokens        tokens de acesso e de renovação; family_id aponta a autorização.
--   oauth_audit_events  trilha só-inserção (dz23_private.reject_audit_mutation, a recusa comum do projeto): ids e códigos.
--
-- Proteções:
--   1. Código, token e segredo do aplicativo ficam SÓ como SHA-256 (hex de 64, conferido por CHECK).
--   2. RLS ligado e forçado; políticas pela empresa da transação. Antes de saber a empresa, código e token são achados só
--      pelo resumo exato (dz23.oauth_code_hash e dz23.oauth_token_hash), só leitura — o padrão de developer_api_keys.
--   3. Uso único e revogação só andam para a frente (dz23_private.oauth_state_forward_only): used_at, revoked_at e
--      disabled_at gravados não mudam nem voltam a nulo.
--   4. No máximo UMA renovação de pé por família (índice único parcial).
--   5. Chaves estrangeiras compostas por empresa; privilégio mínimo ao dz23_app (sem DELETE; UPDATE só por coluna).
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos e funções.
--
-- lock_timeout curto: só objetos novos e vazios. Reversão manual: scripts/down/20270101000300_f7_oauth_servidor.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7a5_role$
DECLARE
  v_role text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regnamespace('dz23_private') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_DEPENDENCY_MISSING:%', 'dz23_private'
      USING HINT = 'As migrações da linha de base precisam estar aplicadas.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.reject_audit_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_DEPENDENCY_MISSING:%', 'reject_audit_mutation';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_DEPENDENCY_MISSING:%', v_role;
    END IF;
  END LOOP;
END
$f7a5_role$;

-- 1. Função de gatilho -----------------------------------------------------------------------------------------------

CREATE FUNCTION dz23_private.oauth_state_forward_only() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $forward$
DECLARE
  v_old jsonb := pg_catalog.to_jsonb(OLD);
  v_new jsonb := pg_catalog.to_jsonb(NEW);
  v_column text;
BEGIN
  FOREACH v_column IN ARRAY ARRAY['used_at', 'revoked_at', 'revoked_reason', 'disabled_at'] LOOP
    IF (v_old ->> v_column) IS NOT NULL AND (v_new ->> v_column) IS DISTINCT FROM (v_old ->> v_column) THEN
      RAISE EXCEPTION 'DZ23_OAUTH_STATE_FORWARD_ONLY' USING ERRCODE = '23514', HINT = 'DZ23_OAUTH_STATE_FORWARD_ONLY',
        DETAIL = pg_catalog.format('%s.%s já gravado não muda.', TG_TABLE_NAME, v_column);
    END IF;
  END LOOP;
  RETURN NEW;
END;
$forward$;
ALTER FUNCTION dz23_private.oauth_state_forward_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.oauth_state_forward_only() FROM PUBLIC;

-- 2. Tabelas ---------------------------------------------------------------------------------------------------------

CREATE TABLE public.oauth_clients (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kind text NOT NULL,
    client_id text NOT NULL,
    name text NOT NULL,
    redirect_uris jsonb NOT NULL,
    secret_hash text,
    refresh_allowed boolean NOT NULL,
    disabled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT oauth_clients_pkey PRIMARY KEY (id),
    CONSTRAINT oauth_clients_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT oauth_clients_client_id_key UNIQUE (tenant_id, company_id, client_id),
    CONSTRAINT oauth_clients_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT oauth_clients_kind_check CHECK ((kind = 'cadastrado'::text AND client_id ~ '^dz23_app_[0-9a-f]{32}$'::text)
      OR (kind = 'cimd'::text AND client_id ~ '^https://[^/?#]+/.'::text AND pg_catalog.char_length(client_id) <= 2048 AND secret_hash IS NULL)),
    CONSTRAINT oauth_clients_name_check CHECK (pg_catalog.btrim(name) <> ''::text AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT oauth_clients_redirect_uris_check CHECK (pg_catalog.jsonb_typeof(redirect_uris) = 'array'::text AND pg_catalog.jsonb_array_length(redirect_uris) BETWEEN 1 AND 20),
    CONSTRAINT oauth_clients_secret_hash_check CHECK (secret_hash IS NULL OR secret_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT oauth_clients_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, ''::text)) <= 200)
);

CREATE TABLE public.oauth_grants (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    user_id text NOT NULL,
    client_ref uuid NOT NULL,
    client_id text NOT NULL,
    scopes jsonb NOT NULL,
    resource text NOT NULL,
    refresh_allowed boolean NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT oauth_grants_pkey PRIMARY KEY (id),
    CONSTRAINT oauth_grants_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT oauth_grants_client_fkey FOREIGN KEY (tenant_id, company_id, client_ref)
      REFERENCES public.oauth_clients (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT oauth_grants_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT oauth_grants_user_check CHECK (pg_catalog.btrim(user_id) <> ''::text AND pg_catalog.char_length(user_id) <= 200),
    CONSTRAINT oauth_grants_scopes_check CHECK (pg_catalog.jsonb_typeof(scopes) = 'array'::text AND pg_catalog.jsonb_array_length(scopes) BETWEEN 1 AND 50),
    CONSTRAINT oauth_grants_resource_check CHECK (resource ~ '^https?://[^#]+$'::text AND pg_catalog.char_length(resource) <= 2048),
    CONSTRAINT oauth_grants_revoked_check CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL) AND (revoked_reason IS NULL OR revoked_reason ~ '^[a-z_]{3,40}$'::text)),
    CONSTRAINT oauth_grants_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.oauth_codes (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    grant_id uuid NOT NULL,
    code_hash text NOT NULL,
    code_challenge text NOT NULL,
    redirect_uri text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT oauth_codes_pkey PRIMARY KEY (id),
    CONSTRAINT oauth_codes_hash_key UNIQUE (code_hash),
    CONSTRAINT oauth_codes_grant_key UNIQUE (tenant_id, company_id, grant_id),
    CONSTRAINT oauth_codes_grant_fkey FOREIGN KEY (tenant_id, company_id, grant_id)
      REFERENCES public.oauth_grants (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT oauth_codes_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT oauth_codes_hash_check CHECK (code_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT oauth_codes_challenge_check CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'::text),
    CONSTRAINT oauth_codes_redirect_check CHECK (redirect_uri ~ '^https?://[^#]+$'::text AND pg_catalog.char_length(redirect_uri) <= 2048),
    CONSTRAINT oauth_codes_expiry_check CHECK (expires_at > created_at AND expires_at <= created_at + '00:10:00'::interval),
    CONSTRAINT oauth_codes_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.oauth_tokens (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    family_id uuid NOT NULL,
    kind text NOT NULL,
    token_hash text NOT NULL,
    user_id text NOT NULL,
    client_id text NOT NULL,
    scopes jsonb NOT NULL,
    resource text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT oauth_tokens_pkey PRIMARY KEY (id),
    CONSTRAINT oauth_tokens_hash_key UNIQUE (token_hash),
    CONSTRAINT oauth_tokens_family_fkey FOREIGN KEY (tenant_id, company_id, family_id)
      REFERENCES public.oauth_grants (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT oauth_tokens_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT oauth_tokens_kind_check CHECK (kind = ANY (ARRAY['acesso'::text, 'renovacao'::text])),
    CONSTRAINT oauth_tokens_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT oauth_tokens_used_check CHECK (used_at IS NULL OR kind = 'renovacao'::text),
    CONSTRAINT oauth_tokens_scopes_check CHECK (pg_catalog.jsonb_typeof(scopes) = 'array'::text AND pg_catalog.jsonb_array_length(scopes) BETWEEN 1 AND 50),
    CONSTRAINT oauth_tokens_expiry_check CHECK (expires_at > created_at AND expires_at <= created_at + CASE kind WHEN 'acesso'::text THEN '01:00:00'::interval ELSE '720:00:00'::interval END),
    CONSTRAINT oauth_tokens_revoked_check CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL) AND (revoked_reason IS NULL OR revoked_reason ~ '^[a-z_]{3,40}$'::text)),
    CONSTRAINT oauth_tokens_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.oauth_audit_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    reason_code text,
    grant_id uuid,
    client_id text NOT NULL,
    user_id text NOT NULL,
    request_id text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT oauth_audit_events_pkey PRIMARY KEY (id),
    CONSTRAINT oauth_audit_events_grant_fkey FOREIGN KEY (tenant_id, company_id, grant_id)
      REFERENCES public.oauth_grants (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT oauth_audit_events_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT oauth_audit_events_action_check CHECK (action = ANY (ARRAY['cliente_cadastrado'::text, 'cliente_desativado'::text, 'autorizacao_concedida'::text, 'codigo_trocado'::text,
      'codigo_recusado'::text, 'token_renovado'::text, 'renovacao_recusada'::text, 'token_revogado'::text, 'familia_revogada'::text])),
    CONSTRAINT oauth_audit_events_outcome_check CHECK (outcome = ANY (ARRAY['sucesso'::text, 'recusado'::text])),
    CONSTRAINT oauth_audit_events_reason_check CHECK ((reason_code IS NULL OR reason_code ~ '^[a-z_]{3,40}$'::text) AND (outcome <> 'recusado'::text OR reason_code IS NOT NULL)),
    CONSTRAINT oauth_audit_events_request_check CHECK (pg_catalog.char_length(request_id) BETWEEN 1 AND 200),
    CONSTRAINT oauth_audit_events_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.oauth_clients IS 'F7-A5: aplicativos conhecidos pela empresa (cadastrado ou CIMD). O segredo fica só como SHA-256. ADR-0011.';
COMMENT ON TABLE public.oauth_grants IS 'F7-A5: autorização = família de tokens (pessoa + empresa + aplicativo + escopos + recurso). ADR-0011.';
COMMENT ON TABLE public.oauth_codes IS 'F7-A5: códigos de autorização de uso único, só o SHA-256. ADR-0011.';
COMMENT ON TABLE public.oauth_tokens IS 'F7-A5: tokens de acesso e de renovação, só o SHA-256. ADR-0011.';
COMMENT ON TABLE public.oauth_audit_events IS 'F7-A5: trilha do OAuth, só inserção: ids e códigos, nunca token, código ou segredo. ADR-0011.';

-- 3. Índices ---------------------------------------------------------------------------------------------------------

CREATE UNIQUE INDEX uq_oauth_tokens_refresh_ativa ON public.oauth_tokens USING btree (tenant_id, company_id, family_id) WHERE (kind = 'renovacao'::text AND used_at IS NULL AND revoked_at IS NULL);
CREATE INDEX idx_oauth_tokens_family ON public.oauth_tokens USING btree (tenant_id, company_id, family_id, revoked_at);
CREATE INDEX idx_oauth_grants_user ON public.oauth_grants USING btree (tenant_id, company_id, user_id, last_used_at DESC) WHERE (revoked_at IS NULL);
CREATE INDEX idx_oauth_grants_client ON public.oauth_grants USING btree (tenant_id, company_id, client_ref);
CREATE INDEX idx_oauth_audit_events_scope ON public.oauth_audit_events USING btree (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX idx_oauth_audit_events_grant ON public.oauth_audit_events USING btree (tenant_id, company_id, grant_id);

-- 4. Gatilhos --------------------------------------------------------------------------------------------------------

CREATE TRIGGER trg_oauth_audit_events_append_only BEFORE UPDATE OR DELETE ON public.oauth_audit_events
  FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_oauth_audit_events_no_truncate BEFORE TRUNCATE ON public.oauth_audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_oauth_clients_forward_only BEFORE UPDATE ON public.oauth_clients
  FOR EACH ROW EXECUTE FUNCTION dz23_private.oauth_state_forward_only();
CREATE TRIGGER trg_oauth_grants_forward_only BEFORE UPDATE ON public.oauth_grants
  FOR EACH ROW EXECUTE FUNCTION dz23_private.oauth_state_forward_only();
CREATE TRIGGER trg_oauth_codes_forward_only BEFORE UPDATE ON public.oauth_codes
  FOR EACH ROW EXECUTE FUNCTION dz23_private.oauth_state_forward_only();
CREATE TRIGGER trg_oauth_tokens_forward_only BEFORE UPDATE ON public.oauth_tokens
  FOR EACH ROW EXECUTE FUNCTION dz23_private.oauth_state_forward_only();

-- 5. RLS e privilégios ---------------------------------------------------------------------------------------------

ALTER TABLE public.oauth_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_clients FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_clients_app_select ON public.oauth_clients FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_clients_app_insert ON public.oauth_clients FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_clients_app_update ON public.oauth_clients FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_clients_migrator ON public.oauth_clients TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.oauth_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_grants_app_select ON public.oauth_grants FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_grants_app_insert ON public.oauth_grants FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_grants_app_update ON public.oauth_grants FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_grants_migrator ON public.oauth_grants TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.oauth_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_codes_app_select ON public.oauth_codes FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_codes_app_insert ON public.oauth_codes FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_codes_app_update ON public.oauth_codes FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_codes_migrator ON public.oauth_codes TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.oauth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_tokens_app_select ON public.oauth_tokens FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_tokens_app_insert ON public.oauth_tokens FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_tokens_app_update ON public.oauth_tokens FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_tokens_migrator ON public.oauth_tokens TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.oauth_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.oauth_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY oauth_audit_events_app_select ON public.oauth_audit_events FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_audit_events_app_insert ON public.oauth_audit_events FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY oauth_audit_events_migrator ON public.oauth_audit_events TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Antes de saber a empresa: só a linha do resumo exato da transação, e só leitura.
CREATE POLICY oauth_codes_app_hash_lookup ON public.oauth_codes FOR SELECT TO dz23_app
  USING (code_hash = NULLIF(pg_catalog.current_setting('dz23.oauth_code_hash'::text, true), ''::text));
CREATE POLICY oauth_tokens_app_hash_lookup ON public.oauth_tokens FOR SELECT TO dz23_app
  USING (token_hash = NULLIF(pg_catalog.current_setting('dz23.oauth_token_hash'::text, true), ''::text));

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE ao dz23_app em tabela nova: tira tudo antes do mínimo.
REVOKE ALL ON TABLE public.oauth_clients FROM PUBLIC;
REVOKE ALL ON TABLE public.oauth_clients FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.oauth_grants FROM PUBLIC;
REVOKE ALL ON TABLE public.oauth_grants FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.oauth_codes FROM PUBLIC;
REVOKE ALL ON TABLE public.oauth_codes FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.oauth_tokens FROM PUBLIC;
REVOKE ALL ON TABLE public.oauth_tokens FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.oauth_audit_events FROM PUBLIC;
REVOKE ALL ON TABLE public.oauth_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;

GRANT SELECT, INSERT ON TABLE public.oauth_clients TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.oauth_grants TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.oauth_codes TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.oauth_tokens TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.oauth_audit_events TO dz23_app;
-- UPDATE só nas colunas de estado; nunca id, escopo, pessoa, aplicativo, escopos, recurso, resumo nem vencimento.
GRANT UPDATE (name, redirect_uris, refresh_allowed, disabled_at, updated_at, updated_by) ON TABLE public.oauth_clients TO dz23_app;
GRANT UPDATE (last_used_at, revoked_at, revoked_reason) ON TABLE public.oauth_grants TO dz23_app;
GRANT UPDATE (used_at) ON TABLE public.oauth_codes TO dz23_app;
GRANT UPDATE (used_at, revoked_at, revoked_reason) ON TABLE public.oauth_tokens TO dz23_app;

-- 6. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------
DO $f7a5_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_mutable text[] := ARRAY['oauth_clients', 'oauth_grants', 'oauth_codes', 'oauth_tokens'];
  v_updatable text[] := ARRAY['name', 'redirect_uris', 'refresh_allowed', 'disabled_at', 'updated_at', 'updated_by', 'last_used_at', 'revoked_at', 'revoked_reason', 'used_at'];
  v_name text;
  v_table pg_catalog.regclass;
  v_policies text[];
  v_role text;
  v_privilege text;
  v_column text;
BEGIN
  FOREACH v_name IN ARRAY v_mutable || 'oauth_audit_events'::text LOOP
    v_table := pg_catalog.to_regclass('public.' || v_name);
    IF v_table IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_RLS_MISSING:%', v_name;
    END IF;
    v_policies := ARRAY[v_name || '_app_select', v_name || '_app_insert', v_name || '_migrator'];
    IF v_name = ANY (v_mutable) THEN v_policies := v_policies || (v_name || '_app_update'); END IF;
    IF v_name IN ('oauth_codes', 'oauth_tokens') THEN v_policies := v_policies || (v_name || '_app_hash_lookup'); END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table AND NOT (p.polname = ANY (v_policies)))
       OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> pg_catalog.array_length(v_policies, 1) THEN
      RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_POLICY:%', v_name;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege)
           OR (v_privilege = 'REFERENCES' AND pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege)) THEN
          RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_PRIVILEGE:%:%:%', v_name, v_role, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'INSERT')
                                    OR pg_catalog.has_any_column_privilege(v_role, v_table, 'UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_PRIVILEGE:%:%:leitura', v_name, v_role;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_PRIVILEGE:%:dz23_app:acesso-minimo', v_name;
    END IF;
    FOR v_column IN SELECT a.attname::text FROM pg_catalog.pg_attribute AS a WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped LOOP
      IF pg_catalog.has_column_privilege('dz23_app', v_table, v_column, 'UPDATE') AND NOT (v_name = ANY (v_mutable) AND v_column = ANY (v_updatable)) THEN
        RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_PRIVILEGE:%:dz23_app:UPDATE:%', v_name, v_column;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.aclexplode((SELECT c.relacl FROM pg_catalog.pg_class AS c WHERE c.oid = v_table)) AS acl WHERE acl.grantee = 0) THEN
      RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_PRIVILEGE:%:PUBLIC', v_name;
    END IF;
    IF v_name = ANY (v_mutable) AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = v_table AND t.tgname = 'trg_' || v_name || '_forward_only'
         AND NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgfoid = 'dz23_private.oauth_state_forward_only()'::pg_catalog.regprocedure) THEN
      RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_TRIGGER_MISSING:%', v_name;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.oauth_audit_events'::pg_catalog.regclass
        AND t.tgname IN ('trg_oauth_audit_events_append_only', 'trg_oauth_audit_events_no_truncate') AND NOT t.tgisinternal AND t.tgenabled <> 'D'
        AND t.tgfoid = 'dz23_private.reject_audit_mutation()'::pg_catalog.regprocedure) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_TRIGGER_MISSING:%', 'oauth_audit_events';
  END IF;
  IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = 'dz23_private.oauth_state_forward_only()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
         AND (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_FUNCTION_UNSAFE:%', 'oauth_state_forward_only';
  END IF;
END
$f7a5_check$;

SET LOCAL search_path TO DEFAULT;
