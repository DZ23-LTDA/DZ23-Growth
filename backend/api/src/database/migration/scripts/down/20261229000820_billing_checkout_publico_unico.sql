-- Reversão manual da 20261229000820 (não roda no motor). Não perde dado: some só a consulta e o índice.
-- Antes: volte o código da API para a versão anterior, que não usa a função.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_public_checkout_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_PUBLIC_CHECKOUT_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_public_checkout_down$;

DROP FUNCTION public.get_latest_public_billing_checkout(text);
DROP INDEX public.idx_billing_events_public_checkout_email;

SET LOCAL search_path TO DEFAULT;
