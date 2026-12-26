-- SEG-13: o histórico de atividade também esquece a conversa apagada. Migração para a frente; roda na transação do motor, como
-- dz23_migrator.
--
-- O que muda: a função dz23_private.privacy_purge_conversation_activity tira o nome e o título do retrato guardado em
-- public.workspace_activity_events (que a aplicação só lê) para conversas e tarefas JÁ removidas. Fica quem fez, o quê e quando.
--
-- Dados: a migração não altera nenhuma linha. Reversão manual: scripts/down/20261229000200_seg_atividade_de_conversa_apagada.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $segatv_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ATIVIDADE_CONVERSA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$segatv_role$;

CREATE FUNCTION dz23_private.privacy_purge_conversation_activity(p_tenant_id text, p_company_id text, p_record_ids uuid[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $segatv$
DECLARE
  cleared integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_record_ids IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  UPDATE public.workspace_activity_events e
     SET snapshot = e.snapshot - 'name' - 'title' - 'contactName'
    FROM public.workspace_records w
   WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.id = ANY (p_record_ids)
     AND w.resource IN ('whatsapp', 'tasks') AND w.deleted_at IS NOT NULL
     AND e.tenant_id = w.tenant_id AND e.company_id = w.company_id AND e.record_id = w.id AND e.resource = w.resource
     AND pg_catalog.jsonb_typeof(e.snapshot) = 'object'
     AND e.snapshot ?| ARRAY['name', 'title', 'contactName'];
  GET DIAGNOSTICS cleared = ROW_COUNT;
  RETURN cleared;
END;
$segatv$;
REVOKE ALL ON FUNCTION dz23_private.privacy_purge_conversation_activity(text, text, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_purge_conversation_activity(text, text, uuid[]) TO dz23_app;

-- Conferência final: só a aplicação executa. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $segatv_check$
DECLARE
  runtime_role text;
BEGIN
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_purge_conversation_activity(text, text, uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_SEG_ATIVIDADE_CONVERSA_APP_ACCESS_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_purge_conversation_activity(text, text, uuid[])', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_SEG_ATIVIDADE_CONVERSA_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$segatv_check$;

SET LOCAL search_path TO DEFAULT;
