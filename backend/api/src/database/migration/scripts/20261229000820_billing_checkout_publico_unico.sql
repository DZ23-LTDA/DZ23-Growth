-- Migração para a frente, na transação do motor. Não altera dado.
--
-- get_latest_public_billing_checkout: o último checkout aberto pelo site com um e-mail, para encerrá-lo antes de abrir outro. Ainda não existe
-- empresa nessa hora, e a RLS de billing_events não mostra linha sem empresa. Devolve só o id da sessão e a hora, nunca os dados de quem contratou.
--
-- Reversão manual: scripts/down/20261229000820_billing_checkout_publico_unico.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_public_checkout_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_PUBLIC_CHECKOUT_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_public_checkout_role$;

CREATE INDEX idx_billing_events_public_checkout_email
  ON public.billing_events USING btree ((pg_catalog.lower(metadata ->> 'ownerEmail')), created_at DESC)
  WHERE event_type = 'public_checkout_session_created' AND deleted_at IS NULL;

CREATE FUNCTION public.get_latest_public_billing_checkout(p_owner_email text) RETURNS TABLE(checkout_session_id text, created_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
  SELECT event.metadata ->> 'checkoutSessionId', event.created_at
  FROM public.billing_events AS event
  WHERE event.event_type = 'public_checkout_session_created'
    AND event.tenant_id = 'public_checkout'
    AND event.company_id IS NULL
    AND event.deleted_at IS NULL
    AND pg_catalog.lower(event.metadata ->> 'ownerEmail') = pg_catalog.lower(p_owner_email)
  ORDER BY event.created_at DESC
  LIMIT 1
$function$;
REVOKE ALL ON FUNCTION public.get_latest_public_billing_checkout(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_latest_public_billing_checkout(text) TO dz23_app;

SET LOCAL search_path TO DEFAULT;
