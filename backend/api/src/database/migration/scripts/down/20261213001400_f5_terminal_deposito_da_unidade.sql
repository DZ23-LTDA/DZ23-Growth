-- Desfaz a 20261213001400_f5_terminal_deposito_da_unidade.sql (FIX-O10A, M-01). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213001400_f5_terminal_deposito_da_unidade.sql  COMMIT;
-- Depois apague a linha 20261213001400_f5_terminal_deposito_da_unidade.sql de schema_migrations.
--
-- ATENÇÃO: o banco volta a aceitar depósito padrão de OUTRA unidade no terminal do PDV (a recusa fica só no serviço,
-- TerminalService). Nenhum dado muda: só saem os dois gatilhos e as duas funções.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação (sem relógio, como os outros down/ da F5). A guarda do DO a seguir confere que continua NA MESMA
-- transação: o psql sem BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa. A guarda
-- e TODAS as mudanças estão no MESMO bloco DO: se a guarda recusa, nada mais roda.
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $o10a_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_TERMINAL_DEPOSITO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_TERMINAL_DEPOSITO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213001400_f5_terminal_deposito_da_unidade.sql  depois  COMMIT;';
  END IF;

  IF pg_catalog.to_regclass('public.pos_terminals') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_pos_terminals_location_unit ON public.pos_terminals;
  END IF;
  IF pg_catalog.to_regclass('public.inventory_locations') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_inventory_locations_terminal_unit ON public.inventory_locations;
  END IF;
  DROP FUNCTION IF EXISTS dz23_private.f5_pos_terminal_location_unit_guard();
  DROP FUNCTION IF EXISTS dz23_private.f5_inventory_location_terminal_unit_guard();
END
$o10a_down$;

SET LOCAL search_path TO DEFAULT;
