-- SEG-13: eliminação definitiva do registro excluído no dia a dia (classe 21 da matriz de guarda). Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Nenhum registro é apagado aqui.
--
-- dz23_private.privacy_purge_deleted_records(inquilino, empresa, modo, lote):
--   - 'simular' só conta; 'real' apaga um lote. Quem chama é a rotina lgpd-expurgo-guarda, e ela só pede 'real' com as duas chaves da
--     configuração (PRIVACY_PURGE_MODE e PRIVACY_RETENTION_MATRIX_RATIFIED);
--   - a lista do que PODE sair é a mesma de backend/api/src/privacy/retention/deleted-records.ts; o resto segue a classe dele;
--   - o prazo vem da matriz (privacy_retention_until), contado do dia da exclusão no fuso da empresa; o que ninguém excluiu nem entra na conta;
--   - processo aberto na empresa segura tudo, e quem registra um processo espera o lote acabar;
--   - registro ligado ao financeiro ou a uma venda não sai;
--   - fica a prova sem dado pessoal: privacy_purge_events (identificador e prazo) e o histórico de atividade sem o nome.
--
-- Reversão manual: scripts/down/20261229000620_seg_eliminacao_registro_excluido.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_eliminacao_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ELIMINACAO_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_eliminacao_role$;

ALTER TABLE public.privacy_purge_events DROP CONSTRAINT privacy_purge_events_source_check;
ALTER TABLE public.privacy_purge_events ADD CONSTRAINT privacy_purge_events_source_check
  CHECK (source = ANY (ARRAY['privacy_retention_record', 'fin_statement_import', 'workspace_record']));

CREATE FUNCTION dz23_private.privacy_purge_deleted_records(p_tenant_id text, p_company_id text, p_mode text, p_limit integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  c_resources CONSTANT text[] := ARRAY['tasks', 'projects', 'calendar', 'whatsapp', 'automations', 'agents', 'knowledge', 'reports'];
  v_run uuid := pg_catalog.gen_random_uuid();
  v_zone text;
  v_today date;
  v_version integer;
  v_held boolean;
  v_total integer;
  v_ids uuid[] := ARRAY[]::uuid[];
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
  v_today := (pg_catalog.now() AT TIME ZONE COALESCE(v_zone, 'America/Sao_Paulo'))::date;
  SELECT pg_catalog.max(p.version) INTO v_version FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'registro_excluido';

  -- A mesma trava de quem registra um processo: ele espera este lote, e o lote já vê o que foi registrado antes.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('dz23:legal_holds:' || p_tenant_id || ':' || p_company_id, 0));
  v_held := EXISTS (SELECT 1 FROM public.privacy_legal_holds AS h
                     WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id AND h.released_at IS NULL);

  SELECT pg_catalog.count(*)::integer INTO v_total
    FROM public.workspace_records AS r
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.resource = ANY (c_resources)
     AND CASE WHEN r.deleted_at IS NULL THEN false ELSE dz23_private.privacy_retention_until('registro_excluido', (r.deleted_at AT TIME ZONE COALESCE(v_zone, 'America/Sao_Paulo'))::date) < v_today END
     AND NOT EXISTS (SELECT 1 FROM public.pos_finance_ledger_entries AS l WHERE l.workspace_record_id = r.id)
     AND NOT EXISTS (SELECT 1 FROM public.sales_receivable_links AS s WHERE s.workspace_record_id = r.id);

  IF p_mode = 'real' AND NOT v_held AND v_total > 0 THEN
    v_ids := ARRAY(
      SELECT r.id FROM public.workspace_records AS r
       WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.resource = ANY (c_resources)
         AND CASE WHEN r.deleted_at IS NULL THEN false ELSE dz23_private.privacy_retention_until('registro_excluido', (r.deleted_at AT TIME ZONE COALESCE(v_zone, 'America/Sao_Paulo'))::date) < v_today END
         AND NOT EXISTS (SELECT 1 FROM public.pos_finance_ledger_entries AS l WHERE l.workspace_record_id = r.id)
         AND NOT EXISTS (SELECT 1 FROM public.sales_receivable_links AS s WHERE s.workspace_record_id = r.id)
       ORDER BY r.deleted_at, r.id LIMIT p_limit FOR UPDATE SKIP LOCKED);
    INSERT INTO public.privacy_purge_events (tenant_id, company_id, run_id, policy_class, policy_version, source, source_id, action, retention_until)
    SELECT p_tenant_id, p_company_id, v_run, 'registro_excluido', v_version, 'workspace_record', r.id::text, 'eliminado',
           dz23_private.privacy_retention_until('registro_excluido', (r.deleted_at AT TIME ZONE COALESCE(v_zone, 'America/Sao_Paulo'))::date)
      FROM public.workspace_records AS r WHERE r.id = ANY (v_ids)
    -- Cópia de segurança restaurada: o mesmo registro pode sair outra vez, e a primeira prova vale.
    ON CONFLICT (tenant_id, company_id, source, source_id, action) DO NOTHING;
    DELETE FROM public.workspace_records AS r WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id AND r.id = ANY (v_ids);
    -- Depois do DELETE: ele também deixa uma linha no histórico.
    UPDATE public.workspace_activity_events AS e
       SET snapshot = e.snapshot - 'name' - 'title' - 'number' - 'contactName'
     WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.record_id = ANY (v_ids)
       AND pg_catalog.jsonb_typeof(e.snapshot) = 'object' AND e.snapshot ?| ARRAY['name', 'title', 'number', 'contactName'];
  END IF;

  v_counts := pg_catalog.jsonb_build_object(
    'runId', v_run, 'businessDate', v_today, 'expired', CASE WHEN v_held THEN 0 ELSE v_total END, 'held', CASE WHEN v_held THEN v_total ELSE 0 END,
    'eliminated', pg_catalog.cardinality(v_ids),
    'remaining', CASE WHEN p_mode = 'real' AND NOT v_held THEN v_total - pg_catalog.cardinality(v_ids) ELSE 0 END);
  IF pg_catalog.cardinality(v_ids) > 0 THEN
    INSERT INTO public.privacy_purge_runs (id, tenant_id, company_id, mode, business_date, policy_version, counts, created_by)
    VALUES (v_run, p_tenant_id, p_company_id, p_mode, v_today, v_version, pg_catalog.jsonb_build_object('deletedRecords', v_counts), 'sistema:lgpd-expurgo');
  END IF;
  RETURN v_counts;
END;
$purge$;
ALTER FUNCTION dz23_private.privacy_purge_deleted_records(text, text, text, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_purge_deleted_records(text, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_purge_deleted_records(text, text, text, integer) TO dz23_app;

-- Conferência final: só a aplicação executa.
DO $seg_eliminacao_check$
DECLARE
  runtime_role text;
BEGIN
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_purge_deleted_records(text, text, text, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_SEG_ELIMINACAO_APP_ACCESS_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_purge_deleted_records(text, text, text, integer)', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_SEG_ELIMINACAO_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$seg_eliminacao_check$;

SET LOCAL search_path TO DEFAULT;
