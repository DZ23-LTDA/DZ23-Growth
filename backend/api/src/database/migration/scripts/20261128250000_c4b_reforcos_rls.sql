-- F0-C4b (auditorias Codex, Qwen e DeepSeek da C4). Migração para a frente sobre a
-- 20261128240000; roda na transação do motor. Não reescreve tabela nenhuma.
--
-- 1. billing_onboarding_requests (itens 3 e 10): a política única FOR ALL por chave OU inquilino
--    vira quatro: escopo do inquilino (FOR ALL, só linha já provisionada); busca por chave
--    (sessão do checkout, hash do token de configuração ou e-mail do dono) só FOR SELECT; escrita
--    por chave só da sessão do checkout (INSERT e UPDATE); o e-mail do dono saiu de todo WITH
--    CHECK. Gatilho: depois de provisionada (tenant_id preenchido), a linha não troca de
--    inquilino nem de empresa — nem pela chave do checkout.
-- 2. auth_claim_tokens / auth_team_invitations (item 12): a política por hash do token era
--    FOR ALL. Agora: SELECT e UPDATE pelo hash (aceitar/revogar pelo link); o WITH CHECK do
--    UPDATE exige também o inquilino/empresa do escopo quando a transação traz um; criar a linha
--    só pela política de inquilino. Gatilho: a linha não troca de inquilino nem de empresa.
-- 3. Funções SECURITY DEFINER de plataforma (item 11): list_platform_evolution_instances e
--    platform_ai_memory_audit_* recusam transação sem dz23.platform_actor_id (gravado só por
--    DatabaseService.withPlatformScope, chamado pelo handler do Admin Master).
-- 4. developer_api_key_audit_events (item 15): a recusa de chave anônima (linha sem
--    inquilino/empresa/chave) fica legível no escopo de plataforma — e só nele.
-- 5. cleanup_operational_test_user (item 14): sem EXECUTE para dz23_app (o smoke usa o migrador).
-- 6. Privilégio sem política (item 13): dz23_app perde os privilégios de comando que nenhuma
--    política dele cobre em tabela com RLS (hoje só falhavam em silêncio); a checagem final exige
--    política por comando relevante para todo papel de execução.
-- 7. Evidência append-only (item 13): as cinco tabelas de evidência da linha de base ganham os
--    gatilhos padrão do reject_audit_mutation (linha e TRUNCATE).
--
-- lock_timeout curto: CREATE/DROP POLICY e CREATE TRIGGER pegam trava exclusiva rápida.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $c4b_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_C4B_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$c4b_role$;

-- Gatilho comum: depois que a linha tem inquilino, inquilino e empresa não mudam.
CREATE FUNCTION dz23_private.reject_tenant_scope_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF (pg_catalog.to_jsonb(OLD) ->> 'tenant_id') IS NOT NULL
     AND ((pg_catalog.to_jsonb(NEW) -> 'tenant_id') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) -> 'tenant_id')
       OR (pg_catalog.to_jsonb(NEW) -> 'company_id') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) -> 'company_id')) THEN
    RAISE EXCEPTION 'DZ23_TENANT_SCOPE_IMMUTABLE: %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.reject_tenant_scope_change() FROM PUBLIC;

-- 1. billing_onboarding_requests.
DROP POLICY billing_onboarding_requests_app_scope ON public.billing_onboarding_requests;
CREATE POLICY billing_onboarding_requests_app_tenant_scope ON public.billing_onboarding_requests TO dz23_app
  USING ((tenant_id IS NOT NULL) AND (tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id IS NOT NULL) AND (tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY billing_onboarding_requests_app_key_lookup ON public.billing_onboarding_requests FOR SELECT TO dz23_app
  USING ((checkout_session_id = NULLIF(pg_catalog.current_setting('dz23.onboarding_checkout_session_id'::text, true), ''::text))
      OR (setup_token_hash = NULLIF(pg_catalog.current_setting('dz23.onboarding_setup_token_hash'::text, true), ''::text))
      OR (owner_email = NULLIF(pg_catalog.current_setting('dz23.onboarding_owner_email'::text, true), ''::text)));
CREATE POLICY billing_onboarding_requests_app_checkout_insert ON public.billing_onboarding_requests FOR INSERT TO dz23_app
  WITH CHECK (checkout_session_id = NULLIF(pg_catalog.current_setting('dz23.onboarding_checkout_session_id'::text, true), ''::text));
CREATE POLICY billing_onboarding_requests_app_checkout_update ON public.billing_onboarding_requests FOR UPDATE TO dz23_app
  USING (checkout_session_id = NULLIF(pg_catalog.current_setting('dz23.onboarding_checkout_session_id'::text, true), ''::text))
  WITH CHECK (checkout_session_id = NULLIF(pg_catalog.current_setting('dz23.onboarding_checkout_session_id'::text, true), ''::text));
CREATE TRIGGER trg_billing_onboarding_requests_scope_immutable BEFORE UPDATE ON public.billing_onboarding_requests
  FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_tenant_scope_change();

-- 2. Convite e reivindicação.
DROP POLICY auth_claim_tokens_app_token_scope ON public.auth_claim_tokens;
CREATE POLICY auth_claim_tokens_app_token_lookup ON public.auth_claim_tokens FOR SELECT TO dz23_app
  USING (token_hash = NULLIF(pg_catalog.current_setting('dz23.account_flow_token_hash'::text, true), ''::text));
CREATE POLICY auth_claim_tokens_app_token_update ON public.auth_claim_tokens FOR UPDATE TO dz23_app
  USING (token_hash = NULLIF(pg_catalog.current_setting('dz23.account_flow_token_hash'::text, true), ''::text))
  WITH CHECK ((token_hash = NULLIF(pg_catalog.current_setting('dz23.account_flow_token_hash'::text, true), ''::text))
    AND ((NULLIF(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) IS NULL)
      OR ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true))
        AND ((NULLIF(pg_catalog.current_setting('dz23.company_id'::text, true), ''::text) IS NULL)
          OR (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))))));
CREATE TRIGGER trg_auth_claim_tokens_scope_immutable BEFORE UPDATE ON public.auth_claim_tokens
  FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_tenant_scope_change();

DROP POLICY auth_team_invitations_app_token_scope ON public.auth_team_invitations;
CREATE POLICY auth_team_invitations_app_token_lookup ON public.auth_team_invitations FOR SELECT TO dz23_app
  USING (token_hash = NULLIF(pg_catalog.current_setting('dz23.account_flow_token_hash'::text, true), ''::text));
CREATE POLICY auth_team_invitations_app_token_update ON public.auth_team_invitations FOR UPDATE TO dz23_app
  USING (token_hash = NULLIF(pg_catalog.current_setting('dz23.account_flow_token_hash'::text, true), ''::text))
  WITH CHECK ((token_hash = NULLIF(pg_catalog.current_setting('dz23.account_flow_token_hash'::text, true), ''::text))
    AND ((NULLIF(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) IS NULL)
      OR ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true))
        AND ((NULLIF(pg_catalog.current_setting('dz23.company_id'::text, true), ''::text) IS NULL)
          OR (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))))));
CREATE TRIGGER trg_auth_team_invitations_scope_immutable BEFORE UPDATE ON public.auth_team_invitations
  FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_tenant_scope_change();

-- 3. Escopo de plataforma nas funções de leitura entre inquilinos.
CREATE FUNCTION dz23_private.assert_platform_scope() RETURNS void
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id', true)), '') IS NULL THEN
    RAISE EXCEPTION 'DZ23_PLATFORM_SCOPE_REQUIRED' USING ERRCODE = '42501';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.assert_platform_scope() FROM PUBLIC;

CREATE OR REPLACE FUNCTION dz23_api.list_platform_evolution_instances() RETURNS TABLE(id uuid, tenant_id uuid, company_id uuid, instance_name text, lifecycle_status text, connection_state text, created_by text, webhook_configured_at timestamp with time zone, ownership_confirmed_at timestamp with time zone, created_at timestamp with time zone, updated_at timestamp with time zone, deleted_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT instance.id, instance.tenant_id, instance.company_id, instance.instance_name, instance.lifecycle_status,
         instance.connection_state, instance.created_by, instance.webhook_configured_at,
         instance.ownership_confirmed_at, instance.created_at, instance.updated_at, instance.deleted_at
  FROM public.evolution_tenant_instances AS instance
  WHERE instance.deleted_at IS NULL
  ORDER BY instance.instance_name, instance.id;
END;
$$;
REVOKE ALL ON FUNCTION dz23_api.list_platform_evolution_instances() FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.list_platform_evolution_instances() TO dz23_app;

CREATE OR REPLACE FUNCTION dz23_api.platform_ai_memory_audit_summary() RETURNS TABLE(total_events bigint, successful bigint, denied bigint, failed bigint, indexed_documents bigint, completed_searches bigint, returned_results bigint, unique_tenants bigint, last_event_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT count(*),
         count(*) FILTER (WHERE event.status = 'success'),
         count(*) FILTER (WHERE event.status = 'denied'),
         count(*) FILTER (WHERE event.status = 'failed'),
         count(*) FILTER (WHERE event.action = 'memory_index_stored'),
         count(*) FILTER (WHERE event.action = 'memory_search_completed'),
         coalesce(sum(event.result_count), 0)::bigint,
         count(DISTINCT event.tenant_id),
         max(event.created_at)
  FROM public.ai_memory_audit_events AS event;
END;
$$;
REVOKE ALL ON FUNCTION dz23_api.platform_ai_memory_audit_summary() FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.platform_ai_memory_audit_summary() TO dz23_app;

CREATE OR REPLACE FUNCTION dz23_api.platform_ai_memory_audit_modules(p_limit integer) RETURNS TABLE(module text, events bigint, failed bigint, last_event_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT event.module, count(*), count(*) FILTER (WHERE event.status = 'failed'), max(event.created_at)
  FROM public.ai_memory_audit_events AS event
  GROUP BY event.module
  ORDER BY count(*) DESC, event.module
  LIMIT least(greatest(coalesce(p_limit, 100), 1), 100);
END;
$$;
REVOKE ALL ON FUNCTION dz23_api.platform_ai_memory_audit_modules(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.platform_ai_memory_audit_modules(p_limit integer) TO dz23_app;

CREATE OR REPLACE FUNCTION dz23_api.platform_ai_memory_audit_recent(p_limit integer) RETURNS TABLE(id uuid, tenant_id text, company_id text, action text, status text, module text, sensitivity text, result_count integer, error_code text, occurred_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT event.id, event.tenant_id, event.company_id, event.action, event.status, event.module, event.sensitivity,
         event.result_count, event.error_code, event.created_at
  FROM public.ai_memory_audit_events AS event
  ORDER BY event.created_at DESC, event.id
  LIMIT least(greatest(coalesce(p_limit, 50), 1), 50);
END;
$$;
REVOKE ALL ON FUNCTION dz23_api.platform_ai_memory_audit_recent(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.platform_ai_memory_audit_recent(p_limit integer) TO dz23_app;

-- 4. Recusa de chave de API anônima legível pela plataforma.
CREATE POLICY developer_api_key_audit_events_app_platform_anonymous_read ON public.developer_api_key_audit_events FOR SELECT TO dz23_app
  USING ((tenant_id IS NULL) AND (company_id IS NULL) AND (api_key_id IS NULL)
    AND (NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'::text, true)), ''::text) IS NOT NULL));

-- 5. Limpeza do usuário E2E fora do papel da aplicação.
REVOKE ALL ON FUNCTION public.cleanup_operational_test_user(p_user_id text) FROM dz23_app;

-- 6. Privilégio de comando sem política que o cubra (falhava em silêncio).
REVOKE UPDATE, DELETE ON TABLE public.auth_login_attempts FROM dz23_app;
REVOKE DELETE ON TABLE public.companies FROM dz23_app;
REVOKE DELETE ON TABLE public.company_memberships FROM dz23_app;
REVOKE DELETE ON TABLE public.tenant_memberships FROM dz23_app;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.tenants FROM dz23_app;
REVOKE DELETE ON TABLE public.user_credentials FROM dz23_app;

-- 7. Append-only amarrado ao reject_audit_mutation (item 13): cinco tabelas de evidência da linha
--    de base tinham só o gatilho próprio de linha (sem o de TRUNCATE). Somam-se os dois gatilhos
--    padrão; os antigos ficam (recusam do mesmo jeito).
CREATE TRIGGER trg_operational_onboarding_audit_events_reject_mutation BEFORE DELETE OR UPDATE ON public.operational_onboarding_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_operational_onboarding_audit_events_no_truncate BEFORE TRUNCATE ON public.operational_onboarding_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_provider_webhook_evidence_reject_mutation BEFORE DELETE OR UPDATE ON public.provider_webhook_evidence FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_provider_webhook_evidence_no_truncate BEFORE TRUNCATE ON public.provider_webhook_evidence FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_secret_rotation_attestations_reject_mutation BEFORE DELETE OR UPDATE ON public.secret_rotation_attestations FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_secret_rotation_attestations_no_truncate BEFORE TRUNCATE ON public.secret_rotation_attestations FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_secret_rotation_provider_verification_components_reject_mutation BEFORE DELETE OR UPDATE ON public.secret_rotation_provider_verification_components FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_secret_rotation_provider_verification_components_no_truncate BEFORE TRUNCATE ON public.secret_rotation_provider_verification_components FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_secret_rotation_provider_verifications_reject_mutation BEFORE DELETE OR UPDATE ON public.secret_rotation_provider_verifications FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_secret_rotation_provider_verifications_no_truncate BEFORE TRUNCATE ON public.secret_rotation_provider_verifications FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();

-- Checagens finais no próprio banco, falha fechado.
DO $c4b_check$
DECLARE
  problems text;
BEGIN
  -- Nenhuma política de escrita da aplicação aceita só o e-mail do dono ou o token de configuração.
  SELECT string_agg(policy.polname, ', ' ORDER BY policy.polname) INTO problems
  FROM pg_catalog.pg_policy policy
  WHERE policy.polrelid = 'public.billing_onboarding_requests'::pg_catalog.regclass
    AND policy.polcmd <> 'r'
    AND (coalesce(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), '') || coalesce(pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid), ''))
        ~ '(onboarding_owner_email|onboarding_setup_token_hash)';
  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_ONBOARDING_KEY_WRITE_POLICY: %', problems;
  END IF;

  -- Nenhuma política FOR ALL/INSERT/DELETE da aplicação por hash de token de convite/reivindicação.
  SELECT string_agg(policy.polname, ', ' ORDER BY policy.polname) INTO problems
  FROM pg_catalog.pg_policy policy
  WHERE policy.polrelid IN ('public.auth_claim_tokens'::pg_catalog.regclass, 'public.auth_team_invitations'::pg_catalog.regclass)
    AND policy.polcmd IN ('*', 'a', 'd')
    AND (coalesce(pg_catalog.pg_get_expr(policy.polqual, policy.polrelid), '') || coalesce(pg_catalog.pg_get_expr(policy.polwithcheck, policy.polrelid), ''))
        ~ 'account_flow_token_hash';
  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_ACCOUNT_TOKEN_WRITE_POLICY: %', problems;
  END IF;

  -- Gatilho de inquilino imutável nas três tabelas, ligado à função certa e ativo.
  IF (SELECT count(DISTINCT trigger.tgrelid) FROM pg_catalog.pg_trigger trigger
      WHERE trigger.tgfoid = 'dz23_private.reject_tenant_scope_change()'::pg_catalog.regprocedure
        AND NOT trigger.tgisinternal AND trigger.tgenabled <> 'D'
        AND trigger.tgrelid IN ('public.billing_onboarding_requests'::pg_catalog.regclass,
                                'public.auth_claim_tokens'::pg_catalog.regclass,
                                'public.auth_team_invitations'::pg_catalog.regclass)) <> 3 THEN
    RAISE EXCEPTION 'DZ23_TENANT_SCOPE_TRIGGER_MISSING';
  END IF;

  -- Funções de plataforma: guarda de escopo, search_path fixo, sem PUBLIC.
  SELECT string_agg(proc.oid::pg_catalog.regprocedure::text, ', ') INTO problems
  FROM pg_catalog.pg_proc proc
  WHERE proc.oid IN ('dz23_api.list_platform_evolution_instances()'::pg_catalog.regprocedure,
                     'dz23_api.platform_ai_memory_audit_summary()'::pg_catalog.regprocedure,
                     'dz23_api.platform_ai_memory_audit_modules(integer)'::pg_catalog.regprocedure,
                     'dz23_api.platform_ai_memory_audit_recent(integer)'::pg_catalog.regprocedure)
    AND (proc.prosrc !~ 'dz23_private\.assert_platform_scope\(\)'
      OR NOT ('search_path=pg_catalog' = ANY (coalesce(proc.proconfig, ARRAY[]::text[])))
      OR pg_catalog.has_function_privilege('public', proc.oid, 'EXECUTE'));
  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_PLATFORM_FUNCTION_UNGUARDED: %', problems;
  END IF;

  -- As cinco tabelas de evidência têm os dois gatilhos padrão (linha e TRUNCATE) ativos.
  SELECT string_agg(relation.relname, ', ' ORDER BY relation.relname) INTO problems
  FROM pg_catalog.pg_class relation
  WHERE relation.oid IN ('public.operational_onboarding_audit_events'::pg_catalog.regclass,
                         'public.provider_webhook_evidence'::pg_catalog.regclass,
                         'public.secret_rotation_attestations'::pg_catalog.regclass,
                         'public.secret_rotation_provider_verification_components'::pg_catalog.regclass,
                         'public.secret_rotation_provider_verifications'::pg_catalog.regclass)
    AND (SELECT count(*) FROM pg_catalog.pg_trigger trigger
         WHERE trigger.tgrelid = relation.oid AND NOT trigger.tgisinternal AND trigger.tgenabled <> 'D'
           AND trigger.tgfoid = 'dz23_private.reject_audit_mutation()'::pg_catalog.regprocedure
           AND ((trigger.tgtype & 27) = 27 OR (trigger.tgtype & 35) = 34)) <> 2;
  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_EVIDENCE_APPEND_ONLY_TRIGGER_MISSING: %', problems;
  END IF;

  IF pg_catalog.has_function_privilege('dz23_app', 'public.cleanup_operational_test_user(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_E2E_CLEANUP_EXECUTABLE_BY_APP';
  END IF;

  IF pg_catalog.has_function_privilege('public', 'dz23_private.reject_tenant_scope_change()', 'EXECUTE')
     OR pg_catalog.has_function_privilege('public', 'dz23_private.assert_platform_scope()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_C4B_PRIVATE_FUNCTION_PUBLIC';
  END IF;

  -- Todo privilégio de comando de papel de execução em tabela com RLS tem política que o cubra.
  SELECT string_agg(item, ', ' ORDER BY item) INTO problems
  FROM (
    SELECT namespace.nspname || '.' || relation.relname || ' ' || role.rolname || ' ' || command.privilege AS item
    FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
    CROSS JOIN pg_catalog.pg_roles role
    CROSS JOIN (VALUES ('SELECT', 'r'::"char"), ('INSERT', 'a'::"char"), ('UPDATE', 'w'::"char"), ('DELETE', 'd'::"char")) AS command(privilege, cmd)
    WHERE relation.relkind IN ('r', 'p') AND relation.relrowsecurity
      AND namespace.nspname IN ('public', 'dz23_api', 'dz23_private')
      AND role.rolname IN ('dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker')
      AND pg_catalog.has_table_privilege(role.oid, relation.oid, command.privilege)
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy policy
        WHERE policy.polrelid = relation.oid AND policy.polcmd IN ('*', command.cmd)
          AND (0::oid = ANY (policy.polroles) OR role.oid = ANY (policy.polroles))
      )
  ) AS uncovered;
  IF problems IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_PRIVILEGE_WITHOUT_POLICY: %', problems;
  END IF;
END
$c4b_check$;

SET LOCAL search_path TO DEFAULT;
