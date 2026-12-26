-- Migração para a frente, na transação do motor. Não altera dado.
--
-- public.webhook_events: a administração master (transação com dz23.platform_actor_id) passa a ler só os avisos da Stripe sem conclusão.
--   Quem processa o aviso continua vendo apenas a linha do próprio id. Nenhum privilégio novo.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_notices_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_NOTICES_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_notices_role$;

CREATE POLICY webhook_events_platform_pending_select ON public.webhook_events FOR SELECT TO dz23_app
  USING (NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'::text, true)), ''::text) IS NOT NULL
         AND status = 'received');

SET LOCAL search_path TO DEFAULT;
