-- Desfaz a 20261203001400_f3_lotes_e_alcadas.sql (F3-E8). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001400_f3_lotes_e_alcadas.sql  COMMIT;
-- Depois apague a linha 20261203001400_f3_lotes_e_alcadas.sql de schema_migrations e volte o código
-- (backend/api/src/payments/batches, plugins/payments-batches.ts, o fragmento f3-lotes e a ligação no app.ts).
--
-- ATENÇÃO: apaga TODOS os lotes, itens, aprovações e alçadas de todas as empresas. Pagamentos já
-- agendados no parceiro CONTINUAM lá: cancele-os no parceiro antes. As baixas já feitas pelos lotes
-- ficam no razão (fin_settlements com source 'lote'). Com migração posterior dependendo destas tabelas,
-- o DROP falha pelas FKs e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e8_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_LOTES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3e8_down_role$;

-- As aprovações são só inserção (o gatilho recusa até TRUNCATE): o DROP TABLE não passa pelos gatilhos.
DROP TABLE IF EXISTS public.fin_payment_approvals;
DROP TABLE IF EXISTS public.fin_payment_batch_items;
DROP TABLE IF EXISTS public.fin_payment_batches;
DROP TABLE IF EXISTS public.fin_approval_policies;
DROP FUNCTION IF EXISTS dz23_private.find_batch_payment_owner(text, text);
DROP FUNCTION IF EXISTS dz23_private.fin_payment_approvals_append_only();
DROP FUNCTION IF EXISTS dz23_private.fin_payment_approval_guard();
DROP FUNCTION IF EXISTS dz23_private.fin_payment_batch_item_guard();
DROP FUNCTION IF EXISTS dz23_private.fin_payment_batch_guard();
DROP FUNCTION IF EXISTS dz23_private.fin_approval_policy_guard();

SET LOCAL search_path TO DEFAULT;
