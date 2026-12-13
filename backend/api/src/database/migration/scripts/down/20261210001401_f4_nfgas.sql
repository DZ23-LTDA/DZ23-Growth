-- Desfaz a 20261210001401_f4_nfgas.sql (F4-M6, NFGas). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001401_f4_nfgas.sql  COMMIT;
-- Depois apague a linha 20261210001401_f4_nfgas.sql de schema_migrations e volte o código (fiscal/gas e plugins).
--
-- RECUSA (DZ23_F4_NFGAS_DOWN_HAS_ROWS) enquanto houver unidade consumidora ou leitura cadastrada. Sem chave para liberar:
-- são dados da empresa.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m6_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_NFGAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4m6_down_role$;

DO $f4m6_down_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fiscal_gas_readings) OR EXISTS (SELECT 1 FROM public.fiscal_gas_units) THEN
    RAISE EXCEPTION 'DZ23_F4_NFGAS_DOWN_HAS_ROWS'
      USING HINT = 'Há unidade consumidora ou leitura de gás cadastrada. Não desfaça esta migração.';
  END IF;
END
$f4m6_down_data$;

DROP TABLE public.fiscal_gas_readings;
DROP TABLE public.fiscal_gas_units;
DROP FUNCTION dz23_private.f4_gas_unit_guard();

SET LOCAL search_path TO DEFAULT;
