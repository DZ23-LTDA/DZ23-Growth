-- Migração para a frente, na transação do motor. Não altera dado.
--
-- billing_payment_movements.opened_at: quando a contestação tirou o dinheiro. Com ele se sabe quanto tempo a pessoa ficou sem plano até ela ser
-- ganha, e esse tempo volta para o fim do que ela pagou.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_dispute_opened_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_DISPUTE_OPENED_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_dispute_opened_role$;

ALTER TABLE public.billing_payment_movements ADD COLUMN opened_at timestamp with time zone;

SET LOCAL search_path TO DEFAULT;
