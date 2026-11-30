-- F0-C4 (R-15): RLS por inquilino em toda tabela com tenant_id que a aplicação alcança,
-- auditoria append-only, search_path fixo nos gatilhos INVOKER e reforços de papéis.
-- Migração para a frente sobre 20261128100000_baseline_dz23_v1.sql; roda na transação do motor.
--
-- Padrão das políticas (o mesmo das tabelas já protegidas da linha de base):
--   * <tabela>_app_*     : só para dz23_app, lendo o escopo da transação com
--                          current_setting('dz23.*', true) (falha fechado sem escopo);
--   * <tabela>_migrator  : dz23_migrator irrestrito, como antes (dono das tabelas, scripts de
--                          operação e funções SECURITY DEFINER, que rodam como ele).
-- Buscas que ainda não conhecem o inquilino (webhook, link com token, callback) usam política
-- por chave: só a linha cuja chave está na transação fica visível, e só para SELECT.

-- 1. Papéis de execução não podem herdar nada por filiação (reforço do F0-20, falha fechado).
DO $runtime_membership$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles member ON member.oid = m.member
    WHERE member.rolname IN ('dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier')
  ) THEN
    RAISE EXCEPTION 'DZ23_RUNTIME_ROLE_MEMBERSHIP_FORBIDDEN';
  END IF;
END
$runtime_membership$;

-- 2. RLS forçado e políticas por inquilino.

-- public.agent_execution_audit
ALTER TABLE public.agent_execution_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_execution_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_execution_audit_app_read ON public.agent_execution_audit FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY agent_execution_audit_app_insert ON public.agent_execution_audit FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY agent_execution_audit_migrator ON public.agent_execution_audit TO dz23_migrator USING (true) WITH CHECK (true);

-- public.agent_tool_audit_events
ALTER TABLE public.agent_tool_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_tool_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_tool_audit_events_app_read ON public.agent_tool_audit_events FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY agent_tool_audit_events_app_insert ON public.agent_tool_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY agent_tool_audit_events_migrator ON public.agent_tool_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.agent_tool_grants
ALTER TABLE public.agent_tool_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_tool_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_tool_grants_app_scope ON public.agent_tool_grants TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY agent_tool_grants_migrator ON public.agent_tool_grants TO dz23_migrator USING (true) WITH CHECK (true);

-- public.agent_tool_kill_switches
ALTER TABLE public.agent_tool_kill_switches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_tool_kill_switches FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_tool_kill_switches_app_scope ON public.agent_tool_kill_switches TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY agent_tool_kill_switches_migrator ON public.agent_tool_kill_switches TO dz23_migrator USING (true) WITH CHECK (true);

-- public.agent_tool_limits
ALTER TABLE public.agent_tool_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_tool_limits FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_tool_limits_app_scope ON public.agent_tool_limits TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY agent_tool_limits_migrator ON public.agent_tool_limits TO dz23_migrator USING (true) WITH CHECK (true);

-- public.agent_tool_operations
ALTER TABLE public.agent_tool_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_tool_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_tool_operations_app_scope ON public.agent_tool_operations TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY agent_tool_operations_migrator ON public.agent_tool_operations TO dz23_migrator USING (true) WITH CHECK (true);

-- public.ai_memory_audit_events
ALTER TABLE public.ai_memory_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_memory_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY ai_memory_audit_events_app_read ON public.ai_memory_audit_events FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (current_setting('dz23.company_id'::text, true) = ''::text) OR (company_id = current_setting('dz23.company_id'::text, true))));
CREATE POLICY ai_memory_audit_events_app_insert ON public.ai_memory_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (company_id = current_setting('dz23.company_id'::text, true))));
CREATE POLICY ai_memory_audit_events_migrator ON public.ai_memory_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.auth_claim_tokens
ALTER TABLE public.auth_claim_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_claim_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_claim_tokens_app_token_scope ON public.auth_claim_tokens TO dz23_app USING (token_hash = NULLIF(current_setting('dz23.account_flow_token_hash'::text, true), ''::text)) WITH CHECK (token_hash = NULLIF(current_setting('dz23.account_flow_token_hash'::text, true), ''::text));
CREATE POLICY auth_claim_tokens_app_scope ON public.auth_claim_tokens TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY auth_claim_tokens_migrator ON public.auth_claim_tokens TO dz23_migrator USING (true) WITH CHECK (true);

-- public.auth_team_invitations
ALTER TABLE public.auth_team_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_team_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_team_invitations_app_token_scope ON public.auth_team_invitations TO dz23_app USING (token_hash = NULLIF(current_setting('dz23.account_flow_token_hash'::text, true), ''::text)) WITH CHECK (token_hash = NULLIF(current_setting('dz23.account_flow_token_hash'::text, true), ''::text));
CREATE POLICY auth_team_invitations_app_scope ON public.auth_team_invitations TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY auth_team_invitations_migrator ON public.auth_team_invitations TO dz23_migrator USING (true) WITH CHECK (true);

-- public.billing_onboarding_requests
ALTER TABLE public.billing_onboarding_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_onboarding_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_onboarding_requests_app_scope ON public.billing_onboarding_requests TO dz23_app USING (((tenant_id IS NOT NULL) AND ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) OR (checkout_session_id = NULLIF(current_setting('dz23.onboarding_checkout_session_id'::text, true), ''::text)) OR (setup_token_hash = NULLIF(current_setting('dz23.onboarding_setup_token_hash'::text, true), ''::text)) OR (owner_email = NULLIF(current_setting('dz23.onboarding_owner_email'::text, true), ''::text))) WITH CHECK (((tenant_id IS NOT NULL) AND ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))) OR (checkout_session_id = NULLIF(current_setting('dz23.onboarding_checkout_session_id'::text, true), ''::text)) OR (setup_token_hash = NULLIF(current_setting('dz23.onboarding_setup_token_hash'::text, true), ''::text)) OR (owner_email = NULLIF(current_setting('dz23.onboarding_owner_email'::text, true), ''::text)));
CREATE POLICY billing_onboarding_requests_migrator ON public.billing_onboarding_requests TO dz23_migrator USING (true) WITH CHECK (true);

-- public.channel_routing
ALTER TABLE public.channel_routing ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_routing FORCE ROW LEVEL SECURITY;
CREATE POLICY channel_routing_app_scope ON public.channel_routing TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (current_setting('dz23.company_id'::text, true) = ''::text) OR (company_id::text = current_setting('dz23.company_id'::text, true)))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (company_id::text = current_setting('dz23.company_id'::text, true))));
CREATE POLICY channel_routing_app_route_lookup ON public.channel_routing FOR SELECT TO dz23_app USING ((provider = NULLIF(current_setting('dz23.channel_route_provider'::text, true), ''::text)) AND (channel_key = NULLIF(current_setting('dz23.channel_route_key'::text, true), ''::text)));
CREATE POLICY channel_routing_migrator ON public.channel_routing TO dz23_migrator USING (true) WITH CHECK (true);

-- public.company_settings
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY company_settings_app_scope ON public.company_settings TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY company_settings_migrator ON public.company_settings TO dz23_migrator USING (true) WITH CHECK (true);

-- public.developer_api_key_audit_events
ALTER TABLE public.developer_api_key_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.developer_api_key_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY developer_api_key_audit_events_app_read ON public.developer_api_key_audit_events FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY developer_api_key_audit_events_app_insert ON public.developer_api_key_audit_events FOR INSERT TO dz23_app WITH CHECK (((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) OR ((tenant_id IS NULL) AND (company_id IS NULL) AND (api_key_id IS NULL)));
CREATE POLICY developer_api_key_audit_events_migrator ON public.developer_api_key_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.developer_api_keys
ALTER TABLE public.developer_api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.developer_api_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY developer_api_keys_app_scope ON public.developer_api_keys TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY developer_api_keys_app_digest_lookup ON public.developer_api_keys FOR SELECT TO dz23_app USING (token_digest = NULLIF(current_setting('dz23.developer_api_key_digest'::text, true), ''::text));
CREATE POLICY developer_api_keys_migrator ON public.developer_api_keys TO dz23_migrator USING (true) WITH CHECK (true);

-- public.document_audit_events
ALTER TABLE public.document_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY document_audit_events_app_read ON public.document_audit_events FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY document_audit_events_app_insert ON public.document_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY document_audit_events_migrator ON public.document_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.document_shares
ALTER TABLE public.document_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_shares FORCE ROW LEVEL SECURITY;
CREATE POLICY document_shares_app_scope ON public.document_shares TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY document_shares_app_token_lookup ON public.document_shares FOR SELECT TO dz23_app USING (token_hash = NULLIF(current_setting('dz23.document_share_token_hash'::text, true), ''::text));
CREATE POLICY document_shares_migrator ON public.document_shares TO dz23_migrator USING (true) WITH CHECK (true);

-- public.document_upload_sessions
ALTER TABLE public.document_upload_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_upload_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY document_upload_sessions_app_scope ON public.document_upload_sessions TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY document_upload_sessions_migrator ON public.document_upload_sessions TO dz23_migrator USING (true) WITH CHECK (true);

-- public.evolution_tenant_instances
ALTER TABLE public.evolution_tenant_instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evolution_tenant_instances FORCE ROW LEVEL SECURITY;
CREATE POLICY evolution_tenant_instances_app_scope ON public.evolution_tenant_instances TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY evolution_tenant_instances_migrator ON public.evolution_tenant_instances TO dz23_migrator USING (true) WITH CHECK (true);

-- public.external_access_grants
ALTER TABLE public.external_access_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.external_access_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY external_access_grants_app_scope ON public.external_access_grants TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY external_access_grants_app_token_lookup ON public.external_access_grants FOR SELECT TO dz23_app USING (token_hash = NULLIF(current_setting('dz23.external_grant_token_hash'::text, true), ''::text));
CREATE POLICY external_access_grants_app_token_lock ON public.external_access_grants FOR UPDATE TO dz23_app USING (token_hash = NULLIF(current_setting('dz23.external_grant_token_hash'::text, true), ''::text)) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY external_access_grants_migrator ON public.external_access_grants TO dz23_migrator USING (true) WITH CHECK (true);

-- public.external_identities
ALTER TABLE public.external_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.external_identities FORCE ROW LEVEL SECURITY;
CREATE POLICY external_identities_app_scope ON public.external_identities TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY external_identities_migrator ON public.external_identities TO dz23_migrator USING (true) WITH CHECK (true);

-- public.external_identity_audit_events
ALTER TABLE public.external_identity_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.external_identity_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY external_identity_audit_events_app_read ON public.external_identity_audit_events FOR SELECT TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY external_identity_audit_events_app_insert ON public.external_identity_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY external_identity_audit_events_migrator ON public.external_identity_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.external_sessions
ALTER TABLE public.external_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.external_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY external_sessions_app_scope ON public.external_sessions TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY external_sessions_app_token_lookup ON public.external_sessions FOR SELECT TO dz23_app USING (token_hash = NULLIF(current_setting('dz23.external_session_token_hash'::text, true), ''::text));
CREATE POLICY external_sessions_migrator ON public.external_sessions TO dz23_migrator USING (true) WITH CHECK (true);

-- public.fiscal_audit_events
ALTER TABLE public.fiscal_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_audit_events_app_read ON public.fiscal_audit_events FOR SELECT TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_audit_events_app_insert ON public.fiscal_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_audit_events_migrator ON public.fiscal_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.fiscal_documents
ALTER TABLE public.fiscal_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_documents_app_scope ON public.fiscal_documents TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_documents_migrator ON public.fiscal_documents TO dz23_migrator USING (true) WITH CHECK (true);

-- public.fiscal_provider_preference_audit
ALTER TABLE public.fiscal_provider_preference_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_provider_preference_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_provider_preference_audit_app_read ON public.fiscal_provider_preference_audit FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_provider_preference_audit_app_insert ON public.fiscal_provider_preference_audit FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_provider_preference_audit_migrator ON public.fiscal_provider_preference_audit TO dz23_migrator USING (true) WITH CHECK (true);

-- public.integration_connection_audit_events
ALTER TABLE public.integration_connection_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_connection_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_connection_audit_events_app_read ON public.integration_connection_audit_events FOR SELECT TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY integration_connection_audit_events_app_insert ON public.integration_connection_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY integration_connection_audit_events_migrator ON public.integration_connection_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.integration_connections
ALTER TABLE public.integration_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_connections_app_scope ON public.integration_connections TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY integration_connections_app_webhook_lookup ON public.integration_connections FOR SELECT TO dz23_app USING (id::text = NULLIF(current_setting('dz23.integration_connection_id'::text, true), ''::text));
CREATE POLICY integration_connections_migrator ON public.integration_connections TO dz23_migrator USING (true) WITH CHECK (true);

-- public.integration_oauth_audit_events
ALTER TABLE public.integration_oauth_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_oauth_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_oauth_audit_events_app_read ON public.integration_oauth_audit_events FOR SELECT TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY integration_oauth_audit_events_app_insert ON public.integration_oauth_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY integration_oauth_audit_events_migrator ON public.integration_oauth_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.integration_oauth_grants
ALTER TABLE public.integration_oauth_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_oauth_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_oauth_grants_app_scope ON public.integration_oauth_grants TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY integration_oauth_grants_migrator ON public.integration_oauth_grants TO dz23_migrator USING (true) WITH CHECK (true);

-- public.integration_oauth_states
ALTER TABLE public.integration_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.integration_oauth_states FORCE ROW LEVEL SECURITY;
CREATE POLICY integration_oauth_states_app_scope ON public.integration_oauth_states TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY integration_oauth_states_migrator ON public.integration_oauth_states TO dz23_migrator USING (true) WITH CHECK (true);

-- public.invoice_history
ALTER TABLE public.invoice_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_history FORCE ROW LEVEL SECURITY;
CREATE POLICY invoice_history_app_read ON public.invoice_history FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (company_id = current_setting('dz23.company_id'::text, true))));
CREATE POLICY invoice_history_app_insert ON public.invoice_history FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (company_id = current_setting('dz23.company_id'::text, true))));
CREATE POLICY invoice_history_migrator ON public.invoice_history TO dz23_migrator USING (true) WITH CHECK (true);

-- public.licenses
ALTER TABLE public.licenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.licenses FORCE ROW LEVEL SECURITY;
CREATE POLICY licenses_app_scope ON public.licenses TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY licenses_migrator ON public.licenses TO dz23_migrator USING (true) WITH CHECK (true);

-- public.observability_audit_events
ALTER TABLE public.observability_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.observability_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY observability_audit_events_app_read ON public.observability_audit_events FOR SELECT TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY observability_audit_events_app_insert ON public.observability_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY observability_audit_events_migrator ON public.observability_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.observability_incidents
ALTER TABLE public.observability_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.observability_incidents FORCE ROW LEVEL SECURITY;
CREATE POLICY observability_incidents_app_scope ON public.observability_incidents TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY observability_incidents_migrator ON public.observability_incidents TO dz23_migrator USING (true) WITH CHECK (true);

-- public.observability_integration_audit_events
ALTER TABLE public.observability_integration_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.observability_integration_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY observability_integration_audit_events_app_read ON public.observability_integration_audit_events FOR SELECT TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY observability_integration_audit_events_app_insert ON public.observability_integration_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY observability_integration_audit_events_migrator ON public.observability_integration_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.observability_integrations
ALTER TABLE public.observability_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.observability_integrations FORCE ROW LEVEL SECURITY;
CREATE POLICY observability_integrations_app_scope ON public.observability_integrations TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY observability_integrations_migrator ON public.observability_integrations TO dz23_migrator USING (true) WITH CHECK (true);

-- public.observability_metric_snapshots
ALTER TABLE public.observability_metric_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.observability_metric_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY observability_metric_snapshots_app_scope ON public.observability_metric_snapshots TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY observability_metric_snapshots_migrator ON public.observability_metric_snapshots TO dz23_migrator USING (true) WITH CHECK (true);

-- public.payment_attempts
ALTER TABLE public.payment_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY payment_attempts_app_scope ON public.payment_attempts TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (company_id = current_setting('dz23.company_id'::text, true)))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (company_id = current_setting('dz23.company_id'::text, true))));
CREATE POLICY payment_attempts_migrator ON public.payment_attempts TO dz23_migrator USING (true) WITH CHECK (true);

-- public.pos_finance_ledger_entries
ALTER TABLE public.pos_finance_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_finance_ledger_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_finance_ledger_entries_app_scope ON public.pos_finance_ledger_entries TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY pos_finance_ledger_entries_migrator ON public.pos_finance_ledger_entries TO dz23_migrator USING (true) WITH CHECK (true);

-- public.privacy_audit_events
ALTER TABLE public.privacy_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_audit_events_app_read ON public.privacy_audit_events FOR SELECT TO dz23_app USING (((user_id)::text = NULLIF(current_setting('dz23.privacy_user_id'::text, true), ''::text)) AND ((NULLIF(current_setting('dz23.tenant_id'::text, true), ''::text) IS NULL) OR (tenant_id = current_setting('dz23.tenant_id'::text, true))));
CREATE POLICY privacy_audit_events_app_insert ON public.privacy_audit_events FOR INSERT TO dz23_app WITH CHECK (((user_id)::text = NULLIF(current_setting('dz23.privacy_user_id'::text, true), ''::text)) AND (tenant_id = current_setting('dz23.tenant_id'::text, true)));
CREATE POLICY privacy_audit_events_migrator ON public.privacy_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.privacy_erasure_requests
ALTER TABLE public.privacy_erasure_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_erasure_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_erasure_requests_app_scope ON public.privacy_erasure_requests TO dz23_app USING (((user_id)::text = NULLIF(current_setting('dz23.privacy_user_id'::text, true), ''::text)) AND ((NULLIF(current_setting('dz23.tenant_id'::text, true), ''::text) IS NULL) OR (tenant_id = current_setting('dz23.tenant_id'::text, true)))) WITH CHECK (((user_id)::text = NULLIF(current_setting('dz23.privacy_user_id'::text, true), ''::text)) AND (tenant_id = current_setting('dz23.tenant_id'::text, true)));
CREATE POLICY privacy_erasure_requests_migrator ON public.privacy_erasure_requests TO dz23_migrator USING (true) WITH CHECK (true);

-- public.push_subscriptions
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.push_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY push_subscriptions_app_scope ON public.push_subscriptions TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY push_subscriptions_migrator ON public.push_subscriptions TO dz23_migrator USING (true) WITH CHECK (true);

-- public.sofia_conversation_log
ALTER TABLE public.sofia_conversation_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sofia_conversation_log FORCE ROW LEVEL SECURITY;
CREATE POLICY sofia_conversation_log_app_scope ON public.sofia_conversation_log TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (current_setting('dz23.company_id'::text, true) = ''::text) OR (company_id::text = current_setting('dz23.company_id'::text, true)))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (company_id::text = current_setting('dz23.company_id'::text, true))));
CREATE POLICY sofia_conversation_log_app_message_lookup ON public.sofia_conversation_log FOR SELECT TO dz23_app USING (message_id = NULLIF(current_setting('dz23.sofia_message_id'::text, true), ''::text));
CREATE POLICY sofia_conversation_log_migrator ON public.sofia_conversation_log TO dz23_migrator USING (true) WITH CHECK (true);

-- public.sofia_human_queue
ALTER TABLE public.sofia_human_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sofia_human_queue FORCE ROW LEVEL SECURITY;
CREATE POLICY sofia_human_queue_app_scope ON public.sofia_human_queue TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (current_setting('dz23.company_id'::text, true) = ''::text) OR (company_id::text = current_setting('dz23.company_id'::text, true)))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND ((company_id IS NULL) OR (company_id::text = current_setting('dz23.company_id'::text, true))));
CREATE POLICY sofia_human_queue_app_message_lookup ON public.sofia_human_queue FOR SELECT TO dz23_app USING (message_id = NULLIF(current_setting('dz23.sofia_message_id'::text, true), ''::text));
CREATE POLICY sofia_human_queue_migrator ON public.sofia_human_queue TO dz23_migrator USING (true) WITH CHECK (true);

-- public.sofia_response_evaluations
ALTER TABLE public.sofia_response_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sofia_response_evaluations FORCE ROW LEVEL SECURITY;
CREATE POLICY sofia_response_evaluations_app_scope ON public.sofia_response_evaluations TO dz23_app USING ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id::text = current_setting('dz23.tenant_id'::text, true)) AND (company_id::text = current_setting('dz23.company_id'::text, true)));
CREATE POLICY sofia_response_evaluations_migrator ON public.sofia_response_evaluations TO dz23_migrator USING (true) WITH CHECK (true);

-- public.storage_audit_events
ALTER TABLE public.storage_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storage_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY storage_audit_events_app_read ON public.storage_audit_events FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND ((current_setting('dz23.company_id'::text, true) = ''::text) OR (company_id = current_setting('dz23.company_id'::text, true))));
CREATE POLICY storage_audit_events_app_insert ON public.storage_audit_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY storage_audit_events_migrator ON public.storage_audit_events TO dz23_migrator USING (true) WITH CHECK (true);

-- public.subscription_audit
ALTER TABLE public.subscription_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY subscription_audit_app_read ON public.subscription_audit FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY subscription_audit_app_insert ON public.subscription_audit FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY subscription_audit_migrator ON public.subscription_audit TO dz23_migrator USING (true) WITH CHECK (true);

-- public.subscription_items
ALTER TABLE public.subscription_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_items FORCE ROW LEVEL SECURITY;
CREATE POLICY subscription_items_app_scope ON public.subscription_items TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY subscription_items_migrator ON public.subscription_items TO dz23_migrator USING (true) WITH CHECK (true);

-- public.tenant_documents
ALTER TABLE public.tenant_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_documents_app_scope ON public.tenant_documents TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY tenant_documents_migrator ON public.tenant_documents TO dz23_migrator USING (true) WITH CHECK (true);

-- public.usage_counters
ALTER TABLE public.usage_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_counters FORCE ROW LEVEL SECURITY;
CREATE POLICY usage_counters_app_scope ON public.usage_counters TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY usage_counters_migrator ON public.usage_counters TO dz23_migrator USING (true) WITH CHECK (true);

-- public.whatsapp_channel_preference_audit
ALTER TABLE public.whatsapp_channel_preference_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_channel_preference_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY whatsapp_channel_preference_audit_app_read ON public.whatsapp_channel_preference_audit FOR SELECT TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY whatsapp_channel_preference_audit_app_insert ON public.whatsapp_channel_preference_audit FOR INSERT TO dz23_app WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY whatsapp_channel_preference_audit_migrator ON public.whatsapp_channel_preference_audit TO dz23_migrator USING (true) WITH CHECK (true);

-- public.workspaces
ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspaces FORCE ROW LEVEL SECURITY;
CREATE POLICY workspaces_app_scope ON public.workspaces TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)));
CREATE POLICY workspaces_migrator ON public.workspaces TO dz23_migrator USING (true) WITH CHECK (true);

-- 3. Auditoria e evidência append-only: sem UPDATE/DELETE/TRUNCATE para os papéis de execução e
-- gatilho que recusa mudança de linha até do dono (o migrador).
CREATE FUNCTION dz23_private.reject_audit_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  RAISE EXCEPTION 'DZ23_AUDIT_APPEND_ONLY: %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.reject_audit_mutation() FROM PUBLIC;

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.agent_execution_audit FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_agent_execution_audit_append_only BEFORE DELETE OR UPDATE ON public.agent_execution_audit FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_agent_execution_audit_no_truncate BEFORE TRUNCATE ON public.agent_execution_audit FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.agent_tool_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_agent_tool_audit_events_append_only BEFORE DELETE OR UPDATE ON public.agent_tool_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_agent_tool_audit_events_no_truncate BEFORE TRUNCATE ON public.agent_tool_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.ai_memory_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_ai_memory_audit_events_append_only BEFORE DELETE OR UPDATE ON public.ai_memory_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_ai_memory_audit_events_no_truncate BEFORE TRUNCATE ON public.ai_memory_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.auth_session_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_auth_session_audit_events_append_only BEFORE DELETE OR UPDATE ON public.auth_session_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_auth_session_audit_events_no_truncate BEFORE TRUNCATE ON public.auth_session_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.developer_api_key_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_developer_api_key_audit_events_append_only BEFORE DELETE OR UPDATE ON public.developer_api_key_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_developer_api_key_audit_events_no_truncate BEFORE TRUNCATE ON public.developer_api_key_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.document_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_document_audit_events_append_only BEFORE DELETE OR UPDATE ON public.document_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_document_audit_events_no_truncate BEFORE TRUNCATE ON public.document_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.external_identity_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_external_identity_audit_events_append_only BEFORE DELETE OR UPDATE ON public.external_identity_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_external_identity_audit_events_no_truncate BEFORE TRUNCATE ON public.external_identity_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.fiscal_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_fiscal_audit_events_append_only BEFORE DELETE OR UPDATE ON public.fiscal_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_fiscal_audit_events_no_truncate BEFORE TRUNCATE ON public.fiscal_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.fiscal_provider_preference_audit FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_fiscal_provider_preference_audit_append_only BEFORE DELETE OR UPDATE ON public.fiscal_provider_preference_audit FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_fiscal_provider_preference_audit_no_truncate BEFORE TRUNCATE ON public.fiscal_provider_preference_audit FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.inbox_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_inbox_audit_events_append_only BEFORE DELETE OR UPDATE ON public.inbox_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_inbox_audit_events_no_truncate BEFORE TRUNCATE ON public.inbox_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.integration_connection_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_integration_connection_audit_events_append_only BEFORE DELETE OR UPDATE ON public.integration_connection_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_integration_connection_audit_events_no_truncate BEFORE TRUNCATE ON public.integration_connection_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.integration_oauth_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_integration_oauth_audit_events_append_only BEFORE DELETE OR UPDATE ON public.integration_oauth_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_integration_oauth_audit_events_no_truncate BEFORE TRUNCATE ON public.integration_oauth_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.invoice_history FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_invoice_history_append_only BEFORE DELETE OR UPDATE ON public.invoice_history FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_invoice_history_no_truncate BEFORE TRUNCATE ON public.invoice_history FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.observability_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_observability_audit_events_append_only BEFORE DELETE OR UPDATE ON public.observability_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_observability_audit_events_no_truncate BEFORE TRUNCATE ON public.observability_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.observability_integration_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_observability_integration_audit_events_append_only BEFORE DELETE OR UPDATE ON public.observability_integration_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_observability_integration_audit_events_no_truncate BEFORE TRUNCATE ON public.observability_integration_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.privacy_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_privacy_audit_events_append_only BEFORE DELETE OR UPDATE ON public.privacy_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_privacy_audit_events_no_truncate BEFORE TRUNCATE ON public.privacy_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.sofia_forget_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_sofia_forget_audit_events_append_only BEFORE DELETE OR UPDATE ON public.sofia_forget_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_sofia_forget_audit_events_no_truncate BEFORE TRUNCATE ON public.sofia_forget_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.storage_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_storage_audit_events_append_only BEFORE DELETE OR UPDATE ON public.storage_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_storage_audit_events_no_truncate BEFORE TRUNCATE ON public.storage_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.subscription_audit FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_subscription_audit_append_only BEFORE DELETE OR UPDATE ON public.subscription_audit FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_subscription_audit_no_truncate BEFORE TRUNCATE ON public.subscription_audit FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.tenant_asset_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_tenant_asset_audit_events_append_only BEFORE DELETE OR UPDATE ON public.tenant_asset_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_tenant_asset_audit_events_no_truncate BEFORE TRUNCATE ON public.tenant_asset_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.tenant_branding_audit_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_tenant_branding_audit_events_append_only BEFORE DELETE OR UPDATE ON public.tenant_branding_audit_events FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_tenant_branding_audit_events_no_truncate BEFORE TRUNCATE ON public.tenant_branding_audit_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.whatsapp_channel_preference_audit FROM dz23_app, dz23_scheduler, dz23_rotation_verifier;
CREATE TRIGGER trg_whatsapp_channel_preference_audit_append_only BEFORE DELETE OR UPDATE ON public.whatsapp_channel_preference_audit FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_whatsapp_channel_preference_audit_no_truncate BEFORE TRUNCATE ON public.whatsapp_channel_preference_audit FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();

-- 4. search_path fixo nos gatilhos SECURITY INVOKER que leem tabelas sem qualificar o esquema.
ALTER FUNCTION public.enforce_business_unit_company_scope() SET search_path TO 'pg_catalog', 'public';
ALTER FUNCTION public.enforce_developer_api_key_audit_scope_match() SET search_path TO 'pg_catalog', 'public';
ALTER FUNCTION public.enforce_evolution_tenant_company_scope() SET search_path TO 'pg_catalog', 'public';
ALTER FUNCTION public.enforce_external_identity_scope_match() SET search_path TO 'pg_catalog', 'public';
ALTER FUNCTION public.enforce_fiscal_audit_scope() SET search_path TO 'pg_catalog', 'public';
ALTER FUNCTION public.enforce_integration_audit_connection_scope() SET search_path TO 'pg_catalog', 'public';
ALTER FUNCTION public.enforce_integration_tenant_company_scope() SET search_path TO 'pg_catalog', 'public';

-- 5. Funções estreitas para caminhos de plataforma que precisam de todas as empresas.
-- Inventário de instâncias Evolution do Admin Master (sem segredo).
CREATE FUNCTION dz23_api.list_platform_evolution_instances() RETURNS TABLE(id uuid, tenant_id uuid, company_id uuid, instance_name text, lifecycle_status text, connection_state text, created_by text, webhook_configured_at timestamp with time zone, ownership_confirmed_at timestamp with time zone, created_at timestamp with time zone, updated_at timestamp with time zone, deleted_at timestamp with time zone)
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
REVOKE ALL ON FUNCTION dz23_api.list_platform_evolution_instances() FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.list_platform_evolution_instances() TO dz23_app;

-- Limpeza de estados OAuth vencidos de todas as empresas; nunca apaga estado ainda válido.
CREATE FUNCTION dz23_api.purge_expired_integration_oauth_states(p_before timestamp with time zone) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  removed integer;
BEGIN
  IF p_before IS NULL OR p_before > clock_timestamp() THEN
    RAISE EXCEPTION 'OAUTH_STATE_PURGE_CUTOFF_INVALID' USING ERRCODE = '22023';
  END IF;
  DELETE FROM public.integration_oauth_states AS state WHERE state.expires_at < p_before;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
REVOKE ALL ON FUNCTION dz23_api.purge_expired_integration_oauth_states(p_before timestamp with time zone) FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.purge_expired_integration_oauth_states(p_before timestamp with time zone) TO dz23_app;

-- Painel de memória do Admin Master: só agregados e eventos sem conteúdo (sem consulta, sem texto).
CREATE FUNCTION dz23_api.platform_ai_memory_audit_summary() RETURNS TABLE(total_events bigint, successful bigint, denied bigint, failed bigint, indexed_documents bigint, completed_searches bigint, returned_results bigint, unique_tenants bigint, last_event_at timestamp with time zone)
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
REVOKE ALL ON FUNCTION dz23_api.platform_ai_memory_audit_summary() FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.platform_ai_memory_audit_summary() TO dz23_app;

CREATE FUNCTION dz23_api.platform_ai_memory_audit_modules(p_limit integer) RETURNS TABLE(module text, events bigint, failed bigint, last_event_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT event.module, count(*), count(*) FILTER (WHERE event.status = 'failed'), max(event.created_at)
  FROM public.ai_memory_audit_events AS event
  GROUP BY event.module
  ORDER BY count(*) DESC, event.module
  LIMIT least(greatest(coalesce(p_limit, 100), 1), 100)
$$;
REVOKE ALL ON FUNCTION dz23_api.platform_ai_memory_audit_modules(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.platform_ai_memory_audit_modules(p_limit integer) TO dz23_app;

CREATE FUNCTION dz23_api.platform_ai_memory_audit_recent(p_limit integer) RETURNS TABLE(id uuid, tenant_id text, company_id text, action text, status text, module text, sensitivity text, result_count integer, error_code text, occurred_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT event.id, event.tenant_id, event.company_id, event.action, event.status, event.module, event.sensitivity,
         event.result_count, event.error_code, event.created_at
  FROM public.ai_memory_audit_events AS event
  ORDER BY event.created_at DESC, event.id
  LIMIT least(greatest(coalesce(p_limit, 50), 1), 50)
$$;
REVOKE ALL ON FUNCTION dz23_api.platform_ai_memory_audit_recent(p_limit integer) FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.platform_ai_memory_audit_recent(p_limit integer) TO dz23_app;

-- 6. Reforços citados nas auditorias da C2.
-- Gatilho SECURITY DEFINER: ninguém chama direto.
REVOKE ALL ON FUNCTION public.record_workspace_activity() FROM PUBLIC;

-- Limpeza do usuário E2E com as mesmas guardas da versão _scoped: trava a linha, exige e-mail
-- marcado e recusa usuário com vínculo a inquilino/empresa que não seja fixture E2E marcada.
CREATE OR REPLACE FUNCTION public.cleanup_operational_test_user(p_user_id text) RETURNS TABLE(credentials integer, sessions integer, tenant_memberships integer, company_memberships integer, users integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  operational_email text;
  operational_user_id uuid;
BEGIN
  SELECT account.id, account.email
  INTO operational_user_id, operational_email
  FROM dz23_api.users account
  WHERE account.id::text = p_user_id
  FOR UPDATE;

  IF operational_email IS NULL
     OR operational_email !~ '^e2e(\+|-route\+)[a-z0-9._-]+@dz23\.com\.br$' THEN
    RAISE EXCEPTION 'operational E2E user required';
  END IF;

  -- Uma identidade E2E nunca pode estar ligada a um inquilino ou empresa de cliente.
  IF EXISTS (
    SELECT 1
    FROM dz23_api.tenant_memberships membership
    LEFT JOIN dz23_api.tenants tenant ON tenant.id::text = membership.tenant_id
    WHERE membership.user_id = operational_user_id::text
      AND (tenant.id IS NULL OR tenant.slug !~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$')
  ) OR EXISTS (
    SELECT 1
    FROM dz23_api.company_memberships membership
    LEFT JOIN dz23_api.companies company
      ON company.id::text = membership.company_id
     AND company.tenant_id = membership.tenant_id
    WHERE membership.user_id = operational_user_id::text
      AND (company.id IS NULL OR company.slug !~ '^e2e-[a-z0-9]+(?:-[a-z0-9]+)*$')
  ) THEN
    RAISE EXCEPTION 'operational E2E user has non-fixture memberships';
  END IF;

  UPDATE dz23_api.user_credentials credential
  SET status = 'revoked', updated_at = clock_timestamp()
  WHERE credential.user_id = operational_user_id
    AND credential.status <> 'revoked';
  GET DIAGNOSTICS credentials = ROW_COUNT;

  UPDATE dz23_api.auth_sessions session
  SET status = 'revoked', revoked_at = clock_timestamp(), updated_at = clock_timestamp()
  WHERE session.user_id = operational_user_id AND session.status = 'active';
  GET DIAGNOSTICS sessions = ROW_COUNT;

  UPDATE dz23_api.tenant_memberships membership
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE membership.user_id = operational_user_id::text AND membership.status = 'active';
  GET DIAGNOSTICS tenant_memberships = ROW_COUNT;

  UPDATE dz23_api.company_memberships membership
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE membership.user_id = operational_user_id::text AND membership.status = 'active';
  GET DIAGNOSTICS company_memberships = ROW_COUNT;

  UPDATE dz23_api.users account
  SET status = 'inactive', updated_at = clock_timestamp()
  WHERE account.id = operational_user_id
    AND account.status <> 'inactive';
  GET DIAGNOSTICS users = ROW_COUNT;

  RETURN NEXT;
END
$_$;
REVOKE ALL ON FUNCTION public.cleanup_operational_test_user(p_user_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.cleanup_operational_test_user(p_user_id text) TO dz23_app;

-- 7. Conferência final, falha fechado: nenhuma tabela com tenant_id alcançada pela aplicação
-- ficou sem RLS forçado e política para ela.
DO $rls_coverage$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(n.nspname || '.' || c.relname, ', ' ORDER BY c.relname)
  INTO missing
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p')
    AND n.nspname IN ('public', 'dz23_api', 'dz23_private')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
    AND pg_catalog.has_table_privilege('dz23_app', c.oid, 'SELECT,INSERT,UPDATE,DELETE')
    AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity OR NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = c.oid
        AND (0::oid = ANY (p.polroles) OR (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_app') = ANY (p.polroles))
    ));
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_TENANT_TABLE_WITHOUT_RLS: %', missing;
  END IF;
END
$rls_coverage$;
