-- F2-FIX12: a anonimização do titular (F2-H3) troca o motivo de perda livre também no histórico de etapas
-- (crm_stage_history.reason). Migração para a frente; roda na transação do motor, como dz23_migrator.
-- Cria 2 funções e 1 gatilho e recria o gatilho só-inserção da tabela com uma condição; não altera tabela,
-- não mexe em privilégio de tabela e não apaga nem altera dado.
--
-- Por quê: a FIX11 já troca o motivo livre de crm_opportunities.lost_reason por "Motivo removido (LGPD)"
-- (pode citar a pessoa), mas o funil grava uma CÓPIA do motivo em crm_stage_history.reason, que é
-- só-inserção (gatilho trg_crm_stage_history_append_only → reject_audit_mutation: nem o dono altera).
-- A pendência ficou registrada na FIX11; o coordenador decidiu abrir a exceção SÓ para a anonimização.
--
--   dz23_private.privacy_redact_stage_history(tenant, empresa, pessoa, motivos_que_ficam text[]) RETURNS integer
--     SECURITY DEFINER (dono dz23_migrator, search_path fixo), no padrão da FIX10: só age quando a
--     empresa passada é a da transação (as mesmas variáveis do RLS) E a pessoa daquela empresa já está
--     anonimizada. Troca, nas linhas do histórico das oportunidades da pessoa (só desta empresa), o
--     motivo livre por "Motivo removido (LGPD)"; o motivo que está na lista que fica (os padrão da tela,
--     CRM_STANDARD_LOST_REASONS de backend/shared/src/privacy-anonymization.ts, o da cópia antiga e o
--     próprio texto de removido; comparação sem caixa e sem espaço nas pontas) e o vazio não mudam.
--     Idempotente (de novo devolve 0). Devolve quantas linhas trocou (sem dado pessoal).
--     Só dz23_app executa (agendador e workers não).
--
--   Como a exceção fica fechada para todo o resto (o gatilho NÃO é desligado para ninguém):
--     1. o gatilho só-inserção continua o MESMO (reject_audit_mutation, antes de UPDATE/DELETE, por linha)
--        e ganha a condição: pula só quando o papel atual é o dono (dz23_migrator — dentro da função
--        SECURITY DEFINER) E a chave local da transação dz23.privacy_stage_history_redaction está 'on'.
--        A chave só é ligada pela função (set_config local, is_local = true) em volta do UPDATE e volta a
--        vazio logo depois. Chave nunca ligada = NULL; por isso IS DISTINCT FROM (NULL na condição pularia
--        o gatilho — falha fechada).
--     2. gatilho novo trg_crm_stage_history_privacy_redaction (dz23_private.crm_stage_history_redaction_guard,
--        SECURITY INVOKER): quando a exceção está ativa, DELETE é recusado e o UPDATE só passa se mudar
--        apenas reason, de um texto para "Motivo removido (LGPD)", em oportunidade de pessoa anonimizada
--        da mesma empresa; senão recusa com o mesmo DZ23_AUDIT_APPEND_ONLY. Fora da exceção não decide nada
--        (o gatilho só-inserção decide).
--     3. o app continua sem UPDATE/DELETE na tabela (privilégio): ligar a chave por conta própria não
--        adianta, e o app nunca é o dono. O TRUNCATE continua recusado (gatilho de comando intacto).
--   A função compartilhada reject_audit_mutation (usada por ~25 tabelas) NÃO muda.
--
-- DROP/CREATE TRIGGER pega trava forte em crm_stage_history (tabela só-inserção, gravada ao mover/ganhar/
-- perder oportunidade): lock_timeout curto — com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261202002900_f2_lgpd_historico_etapas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_lgpd_historico_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.crm_stage_history', 'public.crm_opportunities', 'public.parties'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202002800 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.reject_audit_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_DEPENDENCY_MISSING:%', 'dz23_private.reject_audit_mutation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t
                  WHERE t.tgrelid = 'public.crm_stage_history'::pg_catalog.regclass
                    AND t.tgname = 'trg_crm_stage_history_append_only' AND NOT t.tgisinternal) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_DEPENDENCY_MISSING:%', 'trg_crm_stage_history_append_only (20261202001300)';
  END IF;
END
$f2_lgpd_historico_role$;

CREATE FUNCTION dz23_private.privacy_redact_stage_history(p_tenant_id text, p_company_id text, p_party_id uuid, p_kept_reasons text[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $redact$
DECLARE
  v_removed CONSTANT text := 'Motivo removido (LGPD)';
  v_kept text[];
  redacted integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  PERFORM 1 FROM public.parties p
   WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
     AND p.anonymized_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada desta empresa tem o histórico de etapas limpo.';
  END IF;

  -- Motivos que ficam, sem caixa e sem espaço nas pontas (o próprio texto de removido também fica).
  SELECT COALESCE(pg_catalog.array_agg(pg_catalog.lower(pg_catalog.btrim(k.reason))), ARRAY[]::text[]) INTO v_kept
    FROM pg_catalog.unnest(COALESCE(p_kept_reasons, ARRAY[]::text[])) AS k(reason)
   WHERE k.reason IS NOT NULL;
  v_kept := v_kept || pg_catalog.lower(v_removed);

  -- A exceção do gatilho só-inserção: chave local da transação, ligada só em volta deste UPDATE.
  PERFORM pg_catalog.set_config('dz23.privacy_stage_history_redaction', 'on', true);
  UPDATE public.crm_stage_history h
     SET reason = v_removed
   WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id
     AND h.reason IS NOT NULL
     AND pg_catalog.lower(pg_catalog.btrim(h.reason)) <> ALL (v_kept)
     AND EXISTS (SELECT 1 FROM public.crm_opportunities o
                  WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id
                    AND o.id = h.opportunity_id AND o.party_id = p_party_id);
  GET DIAGNOSTICS redacted = ROW_COUNT;
  PERFORM pg_catalog.set_config('dz23.privacy_stage_history_redaction', '', true);

  RETURN redacted;
END;
$redact$;
ALTER FUNCTION dz23_private.privacy_redact_stage_history(text, text, uuid, text[]) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_redact_stage_history(text, text, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_redact_stage_history(text, text, uuid, text[]) TO dz23_app;

-- Guarda da exceção (SECURITY INVOKER: roda com o papel de quem grava — o dono, dentro da função acima).
CREATE FUNCTION dz23_private.crm_stage_history_redaction_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  -- Fora da exceção quem decide é o gatilho só-inserção (que não pulou); aqui nada muda.
  IF CURRENT_USER <> 'dz23_migrator'
     OR pg_catalog.current_setting('dz23.privacy_stage_history_redaction', true) IS DISTINCT FROM 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DZ23_AUDIT_APPEND_ONLY: %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = '42501',
      DETAIL = 'A anonimização só troca o motivo; nunca apaga linha do histórico.';
  END IF;
  IF (pg_catalog.to_jsonb(NEW) - 'reason') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'reason')
     OR OLD.reason IS NULL
     OR NEW.reason IS DISTINCT FROM 'Motivo removido (LGPD)'
     OR NOT EXISTS (SELECT 1 FROM public.crm_opportunities o
                      JOIN public.parties p ON p.tenant_id = o.tenant_id AND p.company_id = o.company_id AND p.id = o.party_id
                     WHERE o.tenant_id = OLD.tenant_id AND o.company_id = OLD.company_id AND o.id = OLD.opportunity_id
                       AND p.anonymized_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_AUDIT_APPEND_ONLY: %.%', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = '42501',
      DETAIL = 'Fora da regra da anonimização: só o motivo, só para "Motivo removido (LGPD)", só de pessoa anonimizada.';
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.crm_stage_history_redaction_guard() FROM PUBLIC;

DROP TRIGGER trg_crm_stage_history_append_only ON public.crm_stage_history;
CREATE TRIGGER trg_crm_stage_history_append_only BEFORE DELETE OR UPDATE ON public.crm_stage_history FOR EACH ROW
  WHEN ((CURRENT_USER <> 'dz23_migrator'::name) OR (pg_catalog.current_setting('dz23.privacy_stage_history_redaction'::text, true) IS DISTINCT FROM 'on'::text))
  EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_crm_stage_history_privacy_redaction BEFORE DELETE OR UPDATE ON public.crm_stage_history FOR EACH ROW EXECUTE FUNCTION dz23_private.crm_stage_history_redaction_guard();

-- Conferência final: funções no lugar (SECURITY DEFINER só a da anonimização, search_path fixo, sem
-- EXECUTE público, só o app executa); os 3 gatilhos ativos (só-inserção com a condição, guarda e
-- TRUNCATE); o app sem UPDATE/DELETE no histórico. Se algo faltar ou sobrar, a migração falha e desfaz tudo.
DO $f2_lgpd_historico_check$
DECLARE
  runtime_role text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.privacy_redact_stage_history(text, text, uuid, text[])'::pg_catalog.regprocedure
       AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog']
       AND p.proowner = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = 'dz23_migrator')
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_FUNCTION_INVALID';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.crm_stage_history_redaction_guard()'::pg_catalog.regprocedure
       AND (p.prosecdef OR NOT (p.proconfig @> ARRAY['search_path=pg_catalog']))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_GUARD_INVALID';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid IN ('dz23_private.privacy_redact_stage_history(text, text, uuid, text[])'::pg_catalog.regprocedure,
                     'dz23_private.crm_stage_history_redaction_guard()'::pg_catalog.regprocedure)
       AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_FUNCTION_PUBLIC';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_redact_stage_history(text, text, uuid, text[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_APP_ACCESS_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_redact_stage_history(text, text, uuid, text[])', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_FUNCTION_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.crm_stage_history', 'UPDATE,DELETE,TRUNCATE')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.crm_stage_history', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_WRITABLE:%', runtime_role;
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.crm_stage_history'::pg_catalog.regclass AND t.tgname = 'trg_crm_stage_history_append_only'
       AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NOT NULL
       AND t.tgfoid = 'dz23_private.reject_audit_mutation()'::pg_catalog.regprocedure
       AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 8) = 8 AND (t.tgtype & 16) = 16
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.crm_stage_history'::pg_catalog.regclass AND t.tgname = 'trg_crm_stage_history_privacy_redaction'
       AND NOT t.tgisinternal AND t.tgenabled = 'O' AND t.tgqual IS NULL
       AND t.tgfoid = 'dz23_private.crm_stage_history_redaction_guard()'::pg_catalog.regprocedure
       AND (t.tgtype & 1) = 1 AND (t.tgtype & 2) = 2 AND (t.tgtype & 8) = 8 AND (t.tgtype & 16) = 16
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.crm_stage_history'::pg_catalog.regclass AND t.tgname = 'trg_crm_stage_history_no_truncate'
       AND NOT t.tgisinternal AND t.tgenabled = 'O'
       AND t.tgfoid = 'dz23_private.reject_audit_mutation()'::pg_catalog.regprocedure
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_HISTORICO_TRIGGERS_INVALID';
  END IF;
END
$f2_lgpd_historico_check$;

SET LOCAL search_path TO DEFAULT;
