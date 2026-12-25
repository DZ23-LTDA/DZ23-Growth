-- Desfaz a 20261222000600_f6_guarda_classes_19_20.sql (FIX-GUARDA-19). NÃO é aplicado pelo motor; rode à mão, numa transação, como
-- dz23_migrator, ANTES dos downs da 20261222000200 (expurgo da mídia da OS) e da 20261213000360 (classe 19 v1):
--   BEGIN; \i down/20261222000600_f6_guarda_classes_19_20.sql  COMMIT;
-- Depois apague a linha 20261222000600_f6_guarda_classes_19_20.sql de schema_migrations e volte o código (retention-policy.ts e as
-- constantes de prazo de media-retention.job.ts e export-files.ts).
--
-- RECUSA fora de transação explícita (DZ23_F6_GUARDA_CLASSES_DOWN_NOT_IN_TRANSACTION). Tira só a classe 19 v2 e a classe 20 v1 (a
-- tabela é só-inserção: o gatilho fica desligado SÓ para estas linhas, dentro desta transação, e volta ligado) e devolve o texto da
-- 20261222000200 às duas funções. Registro que cite uma destas linhas impede o down pela chave estrangeira. Nenhum arquivo volta nem
-- some: o prazo do expurgo continua 5 anos (escrito na função antiga). A guarda e TODAS as mudanças estão no MESMO bloco DO.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);
DO $f6guarda_down$
DECLARE
  v_removed integer;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261222000600_f6_guarda_classes_19_20.sql  depois  COMMIT;';
  END IF;

  -- O texto da 20261222000200 (prazo escrito na função; autor recebido de quem chama).
  EXECUTE $candidates_sql$
CREATE OR REPLACE FUNCTION dz23_private.f6_service_order_media_candidates(p_tenant_id text, p_company_id text, p_today date)
    RETURNS TABLE (attachment_id uuid, service_order_id uuid, kind text, object_key text, closed_at timestamp with time zone, due_on date)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $candidates$
  WITH zone AS (
    SELECT c.timezone AS tz FROM public.companies AS c WHERE c.tenant_id = p_tenant_id AND c.id::text = p_company_id
  ), closed AS (
    SELECT o.id, o.customer_party_id, pg_catalog.max(e.occurred_at) AS closed_at
      FROM public.service_orders AS o
      JOIN public.service_order_events AS e
        ON e.tenant_id = o.tenant_id AND e.company_id = o.company_id AND e.service_order_id = o.id
       AND e.to_status = ANY (ARRAY['concluida', 'faturada', 'cancelada'])
     WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id
       AND o.status = ANY (ARRAY['concluida', 'faturada', 'cancelada'])
     GROUP BY o.id, o.customer_party_id
  )
  SELECT a.id, a.service_order_id, a.kind, a.object_key, closed.closed_at,
         ((closed.closed_at AT TIME ZONE zone.tz)::date + pg_catalog.make_interval(years => 5))::date AS due_on
    FROM public.service_order_attachments AS a
    JOIN closed ON closed.id = a.service_order_id
    CROSS JOIN zone
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id
     AND a.purged_at IS NULL
     AND ((closed.closed_at AT TIME ZONE zone.tz)::date + pg_catalog.make_interval(years => 5))::date <= p_today
     AND NOT EXISTS (SELECT 1 FROM public.privacy_legal_holds AS h
                      WHERE h.tenant_id = p_tenant_id AND h.company_id = p_company_id
                        AND h.party_id = closed.customer_party_id AND h.released_at IS NULL);
$candidates$
$candidates_sql$;
  ALTER FUNCTION dz23_private.f6_service_order_media_candidates(text, text, date) OWNER TO dz23_migrator;
  REVOKE ALL ON FUNCTION dz23_private.f6_service_order_media_candidates(text, text, date) FROM PUBLIC;
  EXECUTE $purge_sql$
CREATE OR REPLACE FUNCTION dz23_private.f6_service_order_media_purge(p_tenant_id text, p_company_id text, p_attachment_id uuid, p_today date, p_actor text)
    RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  v_count integer;
BEGIN
  PERFORM dz23_private.f6_service_order_media_assert(p_tenant_id, p_company_id, p_today);
  IF p_attachment_id IS NULL OR p_actor IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_actor)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_INVALID' USING ERRCODE = '22023', DETAIL = 'Anexo e ator obrigatórios.';
  END IF;
  PERFORM 1 FROM public.service_order_attachments AS a
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.id = p_attachment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SERVICE_ORDER_MEDIA_PURGE_NOT_FOUND' USING ERRCODE = '42704', DETAIL = 'Anexo não encontrado nesta empresa.';
  END IF;
  PERFORM pg_catalog.set_config('dz23.f6_os_media_purge', 'on', true);
  UPDATE public.service_order_attachments AS a
     SET object_key = NULL, purged_at = pg_catalog.now(), purged_by = pg_catalog.btrim(p_actor)
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.id = p_attachment_id
     AND a.id IN (SELECT c.attachment_id FROM dz23_private.f6_service_order_media_candidates(p_tenant_id, p_company_id, p_today) AS c);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM pg_catalog.set_config('dz23.f6_os_media_purge', '', true);
  RETURN v_count = 1;
END;
$purge$
$purge_sql$;
  ALTER FUNCTION dz23_private.f6_service_order_media_purge(text, text, uuid, date, text) OWNER TO dz23_migrator;
  REVOKE ALL ON FUNCTION dz23_private.f6_service_order_media_purge(text, text, uuid, date, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION dz23_private.f6_service_order_media_purge(text, text, uuid, date, text) TO dz23_app;

  ALTER TABLE public.privacy_retention_policies DISABLE TRIGGER trg_privacy_retention_policies_append_only;
  DELETE FROM public.privacy_retention_policies AS p
   WHERE (p.policy_class = 'ordem_servico' AND p.version = 2) OR (p.policy_class = 'exportacao_relatorio' AND p.version = 1);
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  ALTER TABLE public.privacy_retention_policies ENABLE TRIGGER trg_privacy_retention_policies_append_only;

  IF v_removed <> 2
     OR EXISTS (SELECT 1 FROM public.privacy_retention_policies AS p WHERE p.class_number = 20 OR (p.class_number = 19 AND p.version > 1))
     OR NOT EXISTS (SELECT 1 FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'ordem_servico' AND p.version = 1) THEN
    RAISE EXCEPTION 'DZ23_F6_GUARDA_CLASSES_DOWN_CHECK'
      USING HINT = 'As classes 19 e 20 não estão como a 20261222000600 deixou; reverta antes a migração mais nova que as mudou.';
  END IF;
END
$f6guarda_down$;

SET LOCAL search_path TO DEFAULT;
