-- Desfaz a 20261229000340. Nenhum dado é perdido: só a leitura da administração master.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_release_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_RELEASE_DOWN_ROLE:%', CURRENT_USER;
  END IF;
END
$billing_release_down$;

DROP FUNCTION public.billing_duplicate_subscriptions();
DROP POLICY webhook_events_platform_failed_checkout_select ON public.webhook_events;

SET LOCAL search_path TO DEFAULT;
