-- Desfaz a 20261213002100_f5_lgpd_pdv_cliente_offline_legado.sql (FIX-O15C, R4-B-03). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação explícita, como dz23_migrator (no psql cada comando na sua linha):
--   BEGIN;  depois  \i down/20261213002100_f5_lgpd_pdv_cliente_offline_legado.sql  depois  COMMIT;
-- Depois apague a linha 20261213002100_f5_lgpd_pdv_cliente_offline_legado.sql de schema_migrations.
--
-- A migração não criou objeto nenhum (só limpou o texto digitado no cliente do corpo guardado das vendas offline). Limpeza LGPD NÃO se
-- desfaz de propósito: o texto apagado não volta e este down não o recria. Ele só confere que o trigger do corpo imutável segue
-- ligado e que a tabela segue com RLS ligado e forçado, para a volta ficar num estado seguro. Tudo num único bloco DO.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);

DO $f5_lgpd_offline_legado_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_OFFLINE_LEGADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_OFFLINE_LEGADO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213002100_f5_lgpd_pdv_cliente_offline_legado.sql  depois  COMMIT;';
  END IF;
  -- Sem a tabela (down da 001000 já rodado): nada a conferir.
  IF pg_catalog.to_regclass('public.pos_offline_sales') IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.pos_offline_sales'::pg_catalog.regclass AND t.tgname = 'trg_pos_offline_sales_guard' AND t.tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = 'public.pos_offline_sales'::pg_catalog.regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_LGPD_OFFLINE_LEGADO_DOWN_CHECK'
      USING HINT = 'O trigger do corpo imutável ou o RLS da pos_offline_sales não está como a 001000 deixa; corrija antes de seguir.';
  END IF;
END
$f5_lgpd_offline_legado_down$;

SET LOCAL search_path TO DEFAULT;
