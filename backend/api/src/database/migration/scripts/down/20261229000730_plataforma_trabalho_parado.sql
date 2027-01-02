-- Desfaz a 20261229000730. Nenhuma fila muda. Recusa enquanto houver histórico de quem mandou repetir: exporte antes.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $stopped_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_STOPPED_WORK_DOWN_ROLE:%', CURRENT_USER;
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_stopped_work_retries) THEN
    RAISE EXCEPTION 'DZ23_STOPPED_WORK_DOWN_DATA';
  END IF;
END
$stopped_down$;

DROP FUNCTION dz23_api.retry_platform_stopped_work(text, uuid);
DROP FUNCTION dz23_api.list_platform_stopped_work(text, integer, integer);
DROP INDEX public.idx_provider_webhook_events_stopped;
DROP INDEX public.idx_inbox_channel_outbox_dead;
DROP INDEX public.idx_fiscal_documents_uncertain;
DROP POLICY email_delivery_operations_migrator ON public.email_delivery_operations;
DROP TABLE public.platform_stopped_work_retries;
DROP FUNCTION dz23_private.platform_stopped_work_retries_append_only();

SET LOCAL search_path TO DEFAULT;
