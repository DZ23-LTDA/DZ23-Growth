-- F7-FIX-SEG-3 (B1; REQ-F7-050, 053 e 059; ADR-0012): a origem "feito pela IA X, autorizada por Y" nas outras trilhas em que fica o nome de uma
-- pessoa. A 20270101001820 cobriu quatro (geral, atendimento, fiscal e OAuth); estas são as das próprias rotas: integrações, documentos, arquivos,
-- consentimento, agentes, chaves de API, assinatura e os históricos de venda, compra, OS, caixa, funil e nota. Roda na transação do motor, como
-- dz23_migrator.
--
-- As mesmas quatro colunas, a mesma regra e o mesmo valor padrão: ele lê a origem que o app deixa na transação (dz23.via_*). Vazia = a pessoa.
-- Gatilhos, RLS e privilégios não mudam, e nenhuma linha antiga é tocada. O padrão não é volátil e vale NULL agora: nenhuma tabela é reescrita.
-- Ficam de fora, de propósito, os registros que não são obra de uma pessoa ou que uma IA não alcança: ver tests/f7-origem-trilhas-rotas.
-- Reversão manual: scripts/down/20270101001830_f7_origem_trilhas_rotas.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7seg3_columns$
DECLARE
  v_name text;
  v_tables CONSTANT text[] := ARRAY[
    'integration_oauth_audit_events', 'integration_connection_audit_events', 'document_audit_events', 'storage_audit_events',
    'tenant_asset_audit_events', 'tenant_branding_audit_events', 'messaging_consent_events', 'agent_execution_audit', 'agent_tool_audit_events',
    'ai_memory_audit_events', 'sofia_forget_audit_events', 'developer_api_key_audit_events', 'subscription_audit', 'fiscal_document_events',
    'fiscal_provider_preference_audit', 'whatsapp_channel_preference_audit', 'sales_document_events', 'purchase_order_events',
    'service_order_events', 'pos_shift_events', 'crm_stage_history', 'report_schedule_events', 'marketplace_order_events',
    'workspace_activity_events', 'observability_audit_events', 'observability_integration_audit_events', 'operational_onboarding_audit_events',
    'privacy_audit_events'
  ];
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ORIGEM_ROTAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY v_tables LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_ORIGEM_ROTAS_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY v_tables LOOP
    EXECUTE pg_catalog.format($ddl$ALTER TABLE public.%I
      ADD COLUMN via_connection_id uuid DEFAULT NULLIF(pg_catalog.current_setting('dz23.via_connection_id', true), '')::uuid,
      ADD COLUMN via_client_name text DEFAULT NULLIF(pg_catalog.current_setting('dz23.via_client_name', true), ''),
      ADD COLUMN via_function_key text DEFAULT NULLIF(pg_catalog.current_setting('dz23.via_function_key', true), ''),
      ADD COLUMN via_operation_id uuid DEFAULT NULLIF(pg_catalog.current_setting('dz23.via_operation_id', true), '')::uuid$ddl$, v_name);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (
      (via_connection_id IS NULL AND via_client_name IS NULL AND via_function_key IS NULL AND via_operation_id IS NULL)
      OR (via_connection_id IS NOT NULL AND via_client_name IS NOT NULL AND pg_catalog.char_length(via_client_name) BETWEEN 1 AND 200
        AND via_function_key IS NOT NULL AND pg_catalog.char_length(via_function_key) BETWEEN 1 AND 200)) NOT VALID', v_name, v_name || '_via_check');
    EXECUTE pg_catalog.format('COMMENT ON COLUMN public.%I.via_connection_id IS %L', v_name, 'F7-FIX-SEG-3: a conexão (aplicativo ou chave) que fez isto em nome da pessoa. Vazia = a própria pessoa.');
  END LOOP;
END
$f7seg3_columns$;

SET LOCAL search_path TO DEFAULT;
