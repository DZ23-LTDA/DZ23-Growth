-- F7-C2 (R-F7-13, 60 e 62; ADR-0011 §4.2): API REST v1. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
--   companies.is_test             empresa de teste (sandbox): só ela é alcançada por chave dz23_test_. A marca não sai, e só entra em
--                                 empresa sem venda, título, nota nem movimento de estoque (gatilho).
--   public_api_idempotency_keys   uma linha por credencial + Idempotency-Key. Guarda só resumos, a situação e o id do registro criado;
--                                 nunca o corpo. Uma linha concluída não muda mais. O dz23_app não apaga: a limpeza é a função abaixo.
--   dz23_private.public_api_purge_idempotency   apaga o que não muda há 30 dias, só na empresa da transação.
--   oauth_audit_events            ação "acesso_recusado": chamada recusada sem revogar nada (antes saía como token_revogado).
--
-- Travas: coluna com padrão constante (não reescreve a tabela). Nenhuma empresa é marcada e nenhuma linha da trilha muda.
-- Reversão manual: scripts/down/20270101000850_f7_api_v1.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7c2_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_API_V1_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['companies', 'oauth_audit_events', 'sales_documents', 'fin_documents', 'fiscal_documents', 'inventory_stock_movements'] LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_API_V1_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7c2_role$;

-- 1. Empresa de teste ------------------------------------------------------------------------------------------------

LOCK TABLE public.companies IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.companies ADD COLUMN is_test boolean DEFAULT false NOT NULL;
COMMENT ON COLUMN public.companies.is_test IS 'F7-C2: empresa de teste (sandbox da API). Não volta a ser empresa de verdade.';

CREATE FUNCTION dz23_private.company_test_mark_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.is_test IS NOT DISTINCT FROM OLD.is_test THEN
    RETURN NEW;
  END IF;
  IF OLD.is_test THEN
    RAISE EXCEPTION 'COMPANY_TEST_MARK_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_COMPANY_TEST_MARK_FINAL',
      DETAIL = 'A empresa de teste não volta a ser empresa de verdade.';
  END IF;
  -- As linhas abaixo só aparecem com a empresa na transação; sem ela, "não achei nada" não provaria nada.
  IF NEW.tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR NEW.id::text IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'COMPANY_TEST_MARK_SCOPE' USING ERRCODE = '42501', HINT = 'DZ23_COMPANY_TEST_MARK_SCOPE',
      DETAIL = 'A marca só entra pela própria empresa.';
  END IF;
  PERFORM 1 FROM public.sales_documents AS d WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.id::text
  UNION ALL SELECT 1 FROM public.fin_documents AS d WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.id::text
  UNION ALL SELECT 1 FROM public.fiscal_documents AS d WHERE d.company_id = NEW.id AND d.tenant_id::text = NEW.tenant_id
  UNION ALL SELECT 1 FROM public.inventory_stock_movements AS d WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.id::text
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'COMPANY_TEST_MARK_HAS_DATA' USING ERRCODE = '23514', HINT = 'DZ23_COMPANY_TEST_MARK_HAS_DATA',
      DETAIL = 'A empresa já tem movimento e não pode virar empresa de teste.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.company_test_mark_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.company_test_mark_guard() FROM PUBLIC;
CREATE TRIGGER trg_companies_test_mark BEFORE UPDATE ON public.companies
  FOR EACH ROW EXECUTE FUNCTION dz23_private.company_test_mark_guard();

-- 2. Idempotência ------------------------------------------------------------------------------------------------------

CREATE TABLE public.public_api_idempotency_keys (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    credential_ref text NOT NULL,
    key_hash text NOT NULL,
    request_hash text NOT NULL,
    status text DEFAULT 'em_andamento'::text NOT NULL,
    attempt integer DEFAULT 1 NOT NULL,
    locked_until timestamp with time zone NOT NULL,
    response_status integer,
    resource_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT public_api_idempotency_keys_pkey PRIMARY KEY (id),
    CONSTRAINT public_api_idempotency_keys_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT public_api_idempotency_keys_credential_check CHECK (credential_ref ~ '^(chave|app):[0-9a-f-]{36}$'::text),
    CONSTRAINT public_api_idempotency_keys_hash_check CHECK (key_hash ~ '^[0-9a-f]{64}$'::text AND request_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT public_api_idempotency_keys_status_check CHECK (status = ANY (ARRAY['em_andamento'::text, 'concluida'::text, 'liberada'::text])),
    CONSTRAINT public_api_idempotency_keys_attempt_check CHECK (attempt >= 1),
    CONSTRAINT public_api_idempotency_keys_result_check CHECK ((status = 'concluida'::text) = (response_status IS NOT NULL AND resource_id IS NOT NULL)
      AND (response_status IS NULL OR response_status BETWEEN 200 AND 299)),
    CONSTRAINT public_api_idempotency_keys_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);
COMMENT ON TABLE public.public_api_idempotency_keys IS 'F7-C2: Idempotency-Key da API pública. Só resumos e ids, nunca o corpo; apagada 30 dias depois da última mudança.';
CREATE UNIQUE INDEX uq_public_api_idempotency_keys ON public.public_api_idempotency_keys USING btree (tenant_id, company_id, credential_ref, key_hash);
CREATE INDEX idx_public_api_idempotency_keys_age ON public.public_api_idempotency_keys USING btree (tenant_id, company_id, updated_at);

CREATE FUNCTION dz23_private.public_api_idempotency_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF OLD.status = 'concluida' THEN
    RAISE EXCEPTION 'PUBLIC_API_IDEMPOTENCY_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_PUBLIC_API_IDEMPOTENCY_FINAL',
      DETAIL = 'A chave concluída não muda.';
  END IF;
  -- Outro corpo só entra quando o pedido anterior foi recusado sem gravar nada.
  IF NEW.request_hash IS DISTINCT FROM OLD.request_hash AND OLD.status <> 'liberada' THEN
    RAISE EXCEPTION 'PUBLIC_API_IDEMPOTENCY_REQUEST_CHANGED' USING ERRCODE = '23514', HINT = 'DZ23_PUBLIC_API_IDEMPOTENCY_REQUEST_CHANGED',
      DETAIL = 'A mesma chave não serve para outro pedido.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.public_api_idempotency_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.public_api_idempotency_guard() FROM PUBLIC;
CREATE TRIGGER trg_public_api_idempotency_keys_guard BEFORE UPDATE ON public.public_api_idempotency_keys
  FOR EACH ROW EXECUTE FUNCTION dz23_private.public_api_idempotency_guard();

ALTER TABLE public.public_api_idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.public_api_idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY public_api_idempotency_keys_app_select ON public.public_api_idempotency_keys FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY public_api_idempotency_keys_app_insert ON public.public_api_idempotency_keys FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY public_api_idempotency_keys_app_update ON public.public_api_idempotency_keys FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY public_api_idempotency_keys_migrator ON public.public_api_idempotency_keys TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão tudo ao dz23_app em tabela nova: tira antes do mínimo.
REVOKE ALL ON TABLE public.public_api_idempotency_keys FROM PUBLIC;
REVOKE ALL ON TABLE public.public_api_idempotency_keys FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.public_api_idempotency_keys TO dz23_app;
GRANT UPDATE (request_hash, status, attempt, locked_until, response_status, resource_id) ON TABLE public.public_api_idempotency_keys TO dz23_app;

CREATE FUNCTION dz23_private.public_api_purge_idempotency(p_tenant_id text, p_company_id text, p_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  v_count integer;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PUBLIC_API_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501', DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'PUBLIC_API_PURGE_LIMIT_INVALID' USING ERRCODE = '22023';
  END IF;
  DELETE FROM public.public_api_idempotency_keys AS k WHERE k.id IN (
    SELECT old.id FROM public.public_api_idempotency_keys AS old
     WHERE old.tenant_id = p_tenant_id AND old.company_id = p_company_id AND old.updated_at < pg_catalog.clock_timestamp() - '30 days'::interval
     ORDER BY old.updated_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$purge$;
ALTER FUNCTION dz23_private.public_api_purge_idempotency(text, text, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.public_api_purge_idempotency(text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.public_api_purge_idempotency(text, text, integer) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.public_api_purge_idempotency(text, text, integer) TO dz23_app;

-- 3. Trilha do OAuth ---------------------------------------------------------------------------------------------------

LOCK TABLE public.oauth_audit_events IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.oauth_audit_events DROP CONSTRAINT oauth_audit_events_action_check;
ALTER TABLE public.oauth_audit_events ADD CONSTRAINT oauth_audit_events_action_check CHECK (action = ANY (ARRAY['cliente_cadastrado'::text, 'cliente_desativado'::text,
  'autorizacao_concedida'::text, 'codigo_trocado'::text, 'codigo_recusado'::text, 'token_renovado'::text, 'renovacao_recusada'::text, 'token_revogado'::text,
  'familia_revogada'::text, 'acesso_recusado'::text]));

-- 4. Conferência final: qualquer desvio desfaz a migração inteira ------------------------------------------------------

DO $f7c2_check$
DECLARE
  v_function oid := 'dz23_private.public_api_purge_idempotency(text, text, integer)'::pg_catalog.regprocedure;
  v_owner oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app');
  v_name text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['companies', 'public_api_idempotency_keys', 'oauth_audit_events'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = pg_catalog.to_regclass('public.' || v_name) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_API_V1_RLS_MISSING:%', v_name;
    END IF;
    IF pg_catalog.has_table_privilege('dz23_app', 'public.' || v_name, 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_F7_API_V1_PRIVILEGE:%:DELETE', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'credential_ref', 'key_hash', 'created_at', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.public_api_idempotency_keys', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F7_API_V1_PRIVILEGE:%:UPDATE', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['trg_companies_test_mark', 'trg_public_api_idempotency_keys_guard'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgname = v_name) THEN
      RAISE EXCEPTION 'DZ23_F7_API_V1_TRIGGER_MISSING:%', v_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_function AND p.proowner = v_owner AND p.prosecdef
       AND p.proconfig = ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee NOT IN (v_owner, v_app)))
     OR NOT pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_API_V1_FUNCTION_UNSAFE:%', 'public_api_purge_idempotency';
  END IF;
END
$f7c2_check$;

SET LOCAL search_path TO DEFAULT;
