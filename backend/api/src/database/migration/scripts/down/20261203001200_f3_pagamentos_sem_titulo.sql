-- Desfaz a 20261203001200_f3_pagamentos_sem_titulo.sql (F3-E5). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001200_f3_pagamentos_sem_titulo.sql  COMMIT;
-- Depois apague a linha 20261203001200_f3_pagamentos_sem_titulo.sql de schema_migrations e volte o código
-- (backend/api/src/payments/webhooks, plugins/payment-webhooks.ts e a ligação no app.ts e no
-- scheduler/finance-jobs.ts).
--
-- ATENÇÃO: apaga os pagamentos sem título (já resolvidos) e os tokens do webhook do Pix (a URL registrada no PSP
-- para de funcionar). F3-FIX4 (5.3): com algum pagamento sem título PENDENTE (dinheiro recebido ainda sem
-- destino), o down RECUSA e não apaga nada — resolva ou exporte os pendentes antes.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e5_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3e5_down_role$;

-- F3-FIX4 (5.3): dinheiro recebido sem destino não some com o down.
DO $f3e5_down_pending$
DECLARE
  v_pending integer;
BEGIN
  SELECT pg_catalog.count(*) INTO v_pending FROM public.fin_unapplied_payments AS u WHERE u.status = 'pendente';
  IF v_pending > 0 THEN
    RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_PENDING:% pagamento(s) sem título pendente(s)', v_pending
      USING HINT = 'Resolva ou exporte os pagamentos sem título pendentes (Cobranças > Pagamentos sem título) antes de desfazer esta migração: o down apagaria dinheiro recebido ainda sem destino.';
  END IF;
END
$f3e5_down_pending$;

DROP FUNCTION dz23_private.find_pix_webhook_owner(text);
DROP FUNCTION dz23_private.find_charge_owner_by_id(text, uuid);
DROP FUNCTION dz23_private.find_charge_owner(text, text);
DROP TABLE public.fin_unapplied_payments;
DROP TABLE public.fin_pix_webhook_hooks;
DROP FUNCTION dz23_private.fin_unapplied_payment_guard();
DROP FUNCTION dz23_private.fin_pix_webhook_hook_guard();
DROP TRIGGER trg_fin_charges_payment_ref_guard ON public.fin_charges;
DROP FUNCTION dz23_private.fin_charge_payment_ref_guard();
DROP INDEX public.fin_charges_provider_payment_ref_key;
ALTER TABLE public.fin_charges DROP COLUMN provider_payment_ref;

SET LOCAL search_path TO DEFAULT;
