-- Desfaz a 20261128250000_c4b_reforcos_rls.sql (F0-C4b, reforços de RLS).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128250000_c4b_reforcos_rls.sql  COMMIT;
-- Depois apague a linha 20261128250000_c4b_reforcos_rls.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Volta as políticas, funções e privilégios da C4: política FOR ALL por chave OU inquilino em
-- billing_onboarding_requests e por hash do token em auth_claim_tokens/auth_team_invitations, funções de
-- plataforma sem a guarda de escopo, cleanup_operational_test_user executável pelo app, os privilégios
-- de comando sem política, sem os gatilhos de inquilino imutável e sem os gatilhos append-only das cinco
-- tabelas de evidência.
--
-- REABRE BRECHAS de segurança (itens 3, 10, 11, 12, 13, 14 e 15 das auditorias da C4): só roda com a
-- chave dz23.allow_weaker_security_down = 'on' na transação.
--
-- RECUSA (não muda nada) quando:
--   - falta a chave dz23.allow_weaker_security_down = 'on' (sempre, antes de mudar qualquer coisa).
-- O que se perde: nada de dado; as proteções da C4b.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0c4b_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0c4b_down_role$;

-- Reabre uma brecha que a up fechou: só com a chave explícita na transação (banco descartável, ou
-- reversão decidida com revisão). Sem a chave, recusa antes de mudar qualquer coisa.
DO $f0c4b_down_weaker$
BEGIN
  IF pg_catalog.current_setting('dz23.allow_weaker_security_down', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_WEAKENS_SECURITY:C4b'
      USING HINT = 'Este down volta uma proteção mais fraca. Se for mesmo o caso, rode na mesma transação: SELECT pg_catalog.set_config(''dz23.allow_weaker_security_down'', ''on'', true);';
  END IF;
END
$f0c4b_down_weaker$;

-- 7. Gatilhos append-only somados pela C4b (os antigos de cada tabela ficam).
DROP TRIGGER trg_operational_onboarding_audit_events_reject_mutation ON public.operational_onboarding_audit_events;
DROP TRIGGER trg_operational_onboarding_audit_events_no_truncate ON public.operational_onboarding_audit_events;
DROP TRIGGER trg_provider_webhook_evidence_reject_mutation ON public.provider_webhook_evidence;
DROP TRIGGER trg_provider_webhook_evidence_no_truncate ON public.provider_webhook_evidence;
DROP TRIGGER trg_secret_rotation_attestations_reject_mutation ON public.secret_rotation_attestations;
DROP TRIGGER trg_secret_rotation_attestations_no_truncate ON public.secret_rotation_attestations;
DROP TRIGGER trg_secret_rotation_provider_verification_components_reject_mutation ON public.secret_rotation_provider_verification_components;
DROP TRIGGER trg_secret_rotation_provider_verification_components_no_truncate ON public.secret_rotation_provider_verification_components;
DROP TRIGGER trg_secret_rotation_provider_verifications_reject_mutation ON public.secret_rotation_provider_verifications;
DROP TRIGGER trg_secret_rotation_provider_verifications_no_truncate ON public.secret_rotation_provider_verifications;

-- 6. Privilégios de comando da linha de base.
GRANT UPDATE, DELETE ON TABLE public.auth_login_attempts TO dz23_app;
GRANT DELETE ON TABLE public.companies TO dz23_app;
GRANT DELETE ON TABLE public.company_memberships TO dz23_app;
GRANT DELETE ON TABLE public.tenant_memberships TO dz23_app;
GRANT INSERT, UPDATE, DELETE ON TABLE public.tenants TO dz23_app;
GRANT DELETE ON TABLE public.user_credentials TO dz23_app;

-- 5. Limpeza do usuário E2E executável pelo app, como na C4.
GRANT ALL ON FUNCTION public.cleanup_operational_test_user(p_user_id text) TO dz23_app;

-- 4. Recusa de chave anônima legível pela plataforma.
DROP POLICY developer_api_key_audit_events_app_platform_anonymous_read ON public.developer_api_key_audit_events;

-- 3. Funções de plataforma com os corpos da C4 (sem a guarda de escopo).
CREATE OR REPLACE FUNCTION dz23_api.list_platform_evolution_instances() RETURNS TABLE(id uuid, tenant_id uuid, company_id uuid, instance_name text, lifecycle_status text, connection_state text, created_by text, webhook_configured_at timestamp with time zone, ownership_confirmed_at timestamp with time zone, created_at timestamp with time zone, updated_at timestamp with time zone, deleted_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT instance.id, instance.tenant_id, instance.company_id, instance.instance_name, instance.lifecycle_status,
         instance.connection_state, instance.created_by, instance.webhook_configured_at,
         instance.ownership_confirmed_at, instance.created_at, instance.updated_at, instance.deleted_at
  FROM public.evolution_tenant_instances AS instance
  WHERE instance.deleted_at IS NULL
  ORDER BY instance.instance_name, instance.id
$$;

CREATE OR REPLACE FUNCTION dz23_api.platform_ai_memory_audit_summary() RETURNS TABLE(total_events bigint, successful bigint, denied bigint, failed bigint, indexed_documents bigint, completed_searches bigint, returned_results bigint, unique_tenants bigint, last_event_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT count(*),
         count(*) FILTER (WHERE event.status = 'success'),
         count(*) FILTER (WHERE event.status = 'denied'),
         count(*) FILTER (WHERE event.status = 'failed'),
         count(*) FILTER (WHERE event.action = 'memory_index_stored'),
         count(*) FILTER (WHERE event.action = 'memory_search_completed'),
         coalesce(sum(event.result_count), 0)::bigint,
         count(DISTINCT event.tenant_id),
         max(event.created_at)
  FROM public.ai_memory_audit_events AS event
$$;

CREATE OR REPLACE FUNCTION dz23_api.platform_ai_memory_audit_modules(p_limit integer) RETURNS TABLE(module text, events bigint, failed bigint, last_event_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT event.module, count(*), count(*) FILTER (WHERE event.status = 'failed'), max(event.created_at)
  FROM public.ai_memory_audit_events AS event
  GROUP BY event.module
  ORDER BY count(*) DESC, event.module
  LIMIT least(greatest(coalesce(p_limit, 100), 1), 100)
$$;

CREATE OR REPLACE FUNCTION dz23_api.platform_ai_memory_audit_recent(p_limit integer) RETURNS TABLE(id uuid, tenant_id text, company_id text, action text, status text, module text, sensitivity text, result_count integer, error_code text, occurred_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT event.id, event.tenant_id, event.company_id, event.action, event.status, event.module, event.sensitivity,
         event.result_count, event.error_code, event.created_at
  FROM public.ai_memory_audit_events AS event
  ORDER BY event.created_at DESC, event.id
  LIMIT least(greatest(coalesce(p_limit, 50), 1), 50)
$$;

DROP FUNCTION dz23_private.assert_platform_scope();

-- 2. Convite e reivindicação: política única por hash do token, como na C4.
DROP TRIGGER trg_auth_team_invitations_scope_immutable ON public.auth_team_invitations;
DROP POLICY auth_team_invitations_app_token_update ON public.auth_team_invitations;
DROP POLICY auth_team_invitations_app_token_lookup ON public.auth_team_invitations;
CREATE POLICY auth_team_invitations_app_token_scope ON public.auth_team_invitations TO dz23_app USING (token_hash = NULLIF(current_setting('dz23.account_flow_token_hash'::text, true), ''::text)) WITH CHECK (token_hash = NULLIF(current_setting('dz23.account_flow_token_hash'::text, true), ''::text));
DROP TRIGGER trg_auth_claim_tokens_scope_immutable ON public.auth_claim_tokens;
DROP POLICY auth_claim_tokens_app_token_update ON public.auth_claim_tokens;
DROP POLICY auth_claim_tokens_app_token_lookup ON public.auth_claim_tokens;
CREATE POLICY auth_claim_tokens_app_token_scope ON public.auth_claim_tokens TO dz23_app USING (token_hash = NULLIF(current_setting('dz23.account_flow_token_hash'::text, true), ''::text)) WITH CHECK (token_hash = NULLIF(current_setting('dz23.account_flow_token_hash'::text, true), ''::text));

-- 1. billing_onboarding_requests: política única da C4.
DROP TRIGGER trg_billing_onboarding_requests_scope_immutable ON public.billing_onboarding_requests;
DROP POLICY billing_onboarding_requests_app_checkout_update ON public.billing_onboarding_requests;
DROP POLICY billing_onboarding_requests_app_checkout_insert ON public.billing_onboarding_requests;
DROP POLICY billing_onboarding_requests_app_key_lookup ON public.billing_onboarding_requests;
DROP POLICY billing_onboarding_requests_app_tenant_scope ON public.billing_onboarding_requests;
CREATE POLICY billing_onboarding_requests_app_scope ON public.billing_onboarding_requests TO dz23_app USING (((tenant_id IS NOT NULL) AND ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) OR (checkout_session_id = NULLIF(current_setting('dz23.onboarding_checkout_session_id'::text, true), ''::text)) OR (setup_token_hash = NULLIF(current_setting('dz23.onboarding_setup_token_hash'::text, true), ''::text)) OR (owner_email = NULLIF(current_setting('dz23.onboarding_owner_email'::text, true), ''::text))) WITH CHECK (((tenant_id IS NOT NULL) AND ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) OR (checkout_session_id = NULLIF(current_setting('dz23.onboarding_checkout_session_id'::text, true), ''::text)) OR (setup_token_hash = NULLIF(current_setting('dz23.onboarding_setup_token_hash'::text, true), ''::text)) OR (owner_email = NULLIF(current_setting('dz23.onboarding_owner_email'::text, true), ''::text)));

DROP FUNCTION dz23_private.reject_tenant_scope_change();

SET LOCAL search_path TO DEFAULT;
