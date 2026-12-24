-- Reversão de 20270101001830_f7_origem_trilhas_rotas.sql (F7-FIX-SEG-3): tira a origem das trilhas das rotas. RECUSA antes de mudar qualquer
-- coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se uma dessas trilhas já disser que algo veio de uma conexão (apagar
-- isso esconderia que foi a IA).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7seg3_down$
DECLARE
  v_name text;
  v_forced boolean;
  v_rows bigint;
  v_total bigint := 0;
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
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_ORIGEM_ROTAS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001830_f7_origem_trilhas_rotas.sql  depois  COMMIT;';
  END IF;
  -- Ninguém grava enquanto se conta. O RLS forçado esconderia as linhas do migrador: o FORCE sai e volta aqui dentro.
  FOREACH v_name IN ARRAY v_tables LOOP
    EXECUTE pg_catalog.format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', v_name);
    SELECT c.relforcerowsecurity INTO STRICT v_forced FROM pg_catalog.pg_class AS c WHERE c.oid = pg_catalog.to_regclass('public.' || v_name);
    IF v_forced THEN EXECUTE pg_catalog.format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', v_name); END IF;
    PERFORM pg_catalog.set_config('row_security', 'off', true);
    EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I WHERE via_connection_id IS NOT NULL', v_name) INTO v_rows;
    PERFORM pg_catalog.set_config('row_security', 'on', true);
    IF v_forced THEN EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_name); END IF;
    v_total := v_total + v_rows;
  END LOOP;
  IF v_total > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_ORIGEM_ROTAS_DOWN_COM_DADOS:trilhas=%', v_total
      USING HINT = 'Há evento que diz ter vindo de uma conexão. Sem as colunas, isso se perde.';
  END IF;
  FOREACH v_name IN ARRAY v_tables LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I DROP CONSTRAINT %I', v_name, v_name || '_via_check');
    EXECUTE pg_catalog.format('ALTER TABLE public.%I DROP COLUMN via_operation_id, DROP COLUMN via_function_key, DROP COLUMN via_client_name, DROP COLUMN via_connection_id', v_name);
  END LOOP;
END
$f7seg3_down$;

SET LOCAL search_path TO DEFAULT;
