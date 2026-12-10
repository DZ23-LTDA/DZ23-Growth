-- Desfaz a 20261203001100_f3_conciliacao.sql (F3-D4). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001100_f3_conciliacao.sql  COMMIT;
-- Depois apague a linha 20261203001100_f3_conciliacao.sql de schema_migrations e volte o código
-- (backend/api/src/banking/reconciliation e o gancho onNewTransactions na ligação do app.ts).
--
-- ATENÇÃO: apaga TODA a trilha de conciliação (conciliações, itens, desfazimentos) e as regras aprendidas
-- de todas as empresas. As baixas, transferências e títulos criados pela conciliação FICAM no razão (só
-- inserção); as linhas do extrato ficam com a situação que tinham. Só rode antes de qualquer migração que
-- dependa destas tabelas (D5 em diante).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3d4_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_CONCILIACAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3d4_down_role$;

DROP TABLE public.fin_reconciliation_undos;
DROP TABLE public.fin_reconciliation_items;
ALTER TABLE public.fin_reconciliation_rules DROP CONSTRAINT fin_reconciliation_rules_created_from_fkey;
DROP TABLE public.fin_reconciliations;
DROP TABLE public.fin_reconciliation_rules;
DROP FUNCTION dz23_private.fin_reconciliation_guard();
DROP FUNCTION dz23_private.fin_reconciliation_item_guard();
DROP FUNCTION dz23_private.fin_reconciliation_rule_guard();

SET LOCAL search_path TO DEFAULT;
