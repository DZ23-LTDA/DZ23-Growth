-- Desfaz a 20261229000955_f3_estorno_na_fila.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como dz23_migrator, depois de voltar o código, e apague a
-- linha dela de schema_migrations. Recusa enquanto houver aviso de estorno guardado ou cobrança com mais de um estorno: é dinheiro registrado e a
-- chave antiga aceita um só. Nesse caso volte só o código: a versão anterior funciona com esta migração aplicada.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3_estorno_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_NA_FILA_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3_estorno_role$;

LOCK TABLE public.fin_refund_notices, public.fin_unapplied_payments IN SHARE ROW EXCLUSIVE MODE;
DO $f3_estorno_down$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fin_refund_notices) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_NA_FILA_DOWN_HAS_ROWS' USING HINT = 'Volte só o código; a versão anterior funciona com esta migração aplicada.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fin_unapplied_payments WHERE refund_total_cents IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_NA_FILA_DOWN_HAS_REFUNDS' USING HINT = 'Volte só o código; a versão anterior funciona com esta migração aplicada.';
  END IF;
END
$f3_estorno_down$;

ALTER TABLE public.fin_unapplied_payments ADD CONSTRAINT fin_unapplied_payments_payment_key UNIQUE (tenant_id, company_id, provider, provider_charge_id, reason);
DROP INDEX public.fin_unapplied_payments_payment_total_key;
ALTER TABLE public.fin_unapplied_payments DROP COLUMN refund_total_cents;
DROP TABLE public.fin_refund_notices;
DROP FUNCTION dz23_private.fin_refund_notice_guard();

SET LOCAL search_path TO DEFAULT;
