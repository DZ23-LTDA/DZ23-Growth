-- Desfaz a 20261229000330. Nenhum dado é perdido: só a leitura da administração master.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_notices_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_NOTICES_DOWN_ROLE:%', CURRENT_USER;
  END IF;
END
$billing_notices_down$;

DROP POLICY webhook_events_platform_pending_select ON public.webhook_events;

SET LOCAL search_path TO DEFAULT;
