-- SEG-13: eliminação do texto antigo de conversa da equipe com a Sofia, guardado em dz23_private.seg_team_chat_texts pela 20261229000230.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Nenhum texto é apagado aqui.
--
-- dz23_private.privacy_purge_team_chat_texts(inquilino, empresa, modo, lote), chamada pela rotina diária lgpd-expurgo-guarda:
--   - segue a classe 21 da matriz de guarda (registro_excluido), contada do dia em que o texto saiu das listas (moved_at), no fuso da empresa;
--   - 'simular' só conta; 'real' apaga um lote, e a linha em privacy_purge_runs só entra com as duas confirmações do banco (20261229000670);
--   - processo aberto na empresa segura tudo; texto sem empresa, ou de empresa que não existe mais, sai na rodada de qualquer empresa do mesmo
--     inquilino, e um processo em qualquer uma delas o segura;
--   - fica a prova em privacy_purge_events (identificador, prazo e data), sem o texto.
-- Prévia de todas as empresas, como dz23_migrator: SELECT source, count(*), min(moved_at) FROM dz23_private.seg_team_chat_texts GROUP BY source;
--
-- Depois da eliminação, a volta da 20261229000230 devolve só o que ainda estiver guardado; o que saiu existe apenas na cópia de segurança.
-- Reversão manual: scripts/down/20261229000900_seg_eliminacao_texto_da_equipe.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_texto_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_TEXTO_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_texto_role$;

ALTER TABLE public.privacy_purge_events DROP CONSTRAINT privacy_purge_events_source_check;
ALTER TABLE public.privacy_purge_events ADD CONSTRAINT privacy_purge_events_source_check
  CHECK (source = ANY (ARRAY['privacy_retention_record', 'fin_statement_import', 'workspace_record', 'team_chat_text']));

CREATE FUNCTION dz23_private.privacy_purge_team_chat_texts(p_tenant_id text, p_company_id text, p_mode text, p_limit integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  v_run uuid := pg_catalog.gen_random_uuid();
  v_zone text;
  v_today date;
  v_version integer;
  v_ids uuid[];
  v_held integer;
  v_gone integer := 0;
  v_counts jsonb;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'O expurgo só vale para a empresa da transação.';
  END IF;
  IF p_mode IS NULL OR p_mode <> ALL (ARRAY['simular', 'real']) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_MODE_INVALID' USING ERRCODE = '22023', DETAIL = 'Modo: simular (só conta) ou real (elimina).';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_LIMIT_INVALID' USING ERRCODE = '22023', DETAIL = 'Lote entre 1 e 500.';
  END IF;
  SELECT c.timezone INTO v_zone FROM public.companies AS c WHERE c.tenant_id = p_tenant_id AND c.id::text = p_company_id;
  v_zone := COALESCE(v_zone, 'America/Sao_Paulo');
  v_today := (pg_catalog.now() AT TIME ZONE v_zone)::date;
  SELECT pg_catalog.max(p.version) INTO v_version FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'registro_excluido';

  -- A mesma trava de quem registra um processo: ele espera este lote, e o lote já vê o que foi registrado antes.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('dz23:legal_holds:' || p_tenant_id || ':' || p_company_id, 0));

  SELECT COALESCE(pg_catalog.array_agg(d.source_id ORDER BY d.moved_at, d.source_id) FILTER (WHERE NOT d.held), ARRAY[]::uuid[]),
         (pg_catalog.count(*) FILTER (WHERE d.held))::integer
    INTO v_ids, v_held
    FROM (
      SELECT t.source_id, t.moved_at,
             EXISTS (SELECT 1 FROM public.privacy_legal_holds AS h
                      WHERE h.tenant_id = p_tenant_id AND h.released_at IS NULL
                        AND (h.company_id = p_company_id OR t.company_id IS DISTINCT FROM p_company_id)) AS held
        FROM dz23_private.seg_team_chat_texts AS t
       WHERE t.tenant_id = p_tenant_id
         AND (t.company_id = p_company_id
           OR NOT EXISTS (SELECT 1 FROM public.companies AS c WHERE c.tenant_id = p_tenant_id AND c.id::text = t.company_id))
         AND dz23_private.privacy_retention_until('registro_excluido', (t.moved_at AT TIME ZONE v_zone)::date) < v_today
    ) AS d;

  IF p_mode = 'real' AND pg_catalog.cardinality(v_ids) > 0 THEN
    WITH gone AS (
      DELETE FROM dz23_private.seg_team_chat_texts AS t
       WHERE t.tenant_id = p_tenant_id AND t.source_id = ANY (v_ids[1:p_limit])
      RETURNING t.source_id, t.moved_at
    ), proof AS (
      INSERT INTO public.privacy_purge_events (tenant_id, company_id, run_id, policy_class, policy_version, source, source_id, action, retention_until)
      SELECT p_tenant_id, p_company_id, v_run, 'registro_excluido', v_version, 'team_chat_text', g.source_id::text, 'eliminado',
             dz23_private.privacy_retention_until('registro_excluido', (g.moved_at AT TIME ZONE v_zone)::date)
        FROM gone AS g
      -- Cópia de segurança restaurada: o mesmo texto pode sair outra vez, e a primeira prova vale.
      ON CONFLICT (tenant_id, company_id, source, source_id, action) DO NOTHING
    )
    SELECT pg_catalog.count(*)::integer INTO v_gone FROM gone;
  END IF;

  v_counts := pg_catalog.jsonb_build_object(
    'runId', v_run, 'businessDate', v_today, 'expired', pg_catalog.cardinality(v_ids), 'held', v_held, 'eliminated', v_gone,
    'remaining', CASE WHEN p_mode = 'real' THEN pg_catalog.cardinality(v_ids) - v_gone ELSE 0 END);
  IF v_gone > 0 THEN
    INSERT INTO public.privacy_purge_runs (id, tenant_id, company_id, mode, business_date, policy_version, counts, created_by)
    VALUES (v_run, p_tenant_id, p_company_id, p_mode, v_today, v_version, pg_catalog.jsonb_build_object('teamChatTexts', v_counts), 'sistema:lgpd-expurgo');
  END IF;
  RETURN v_counts;
END;
$purge$;
ALTER FUNCTION dz23_private.privacy_purge_team_chat_texts(text, text, text, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_purge_team_chat_texts(text, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_purge_team_chat_texts(text, text, text, integer) TO dz23_app;

-- Conferência final: só a aplicação executa.
DO $seg_texto_check$
DECLARE
  runtime_role text;
BEGIN
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_purge_team_chat_texts(text, text, text, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_SEG_TEXTO_APP_ACCESS_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_purge_team_chat_texts(text, text, text, integer)', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_SEG_TEXTO_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$seg_texto_check$;

SET LOCAL search_path TO DEFAULT;
