-- Desfaz a 20261202001450_f2_contratos_guarda_de_estado.sql (F2-D3). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator:
--   BEGIN; \i down/20261202001450_f2_contratos_guarda_de_estado.sql  COMMIT;
-- Depois apague a linha 20261202001450_f2_contratos_guarda_de_estado.sql de schema_migrations.
--
-- Tira o gatilho e as duas funções; tabela e dados ficam como estão. Precisa rodar ANTES do down/
-- da 000800 (contratos): o gatilho está em sales_contracts.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_contratos_guarda_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_GUARDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_contratos_guarda_down$;

DROP TRIGGER trg_sales_contracts_guard ON public.sales_contracts;
DROP FUNCTION dz23_private.sales_contract_guard();
DROP FUNCTION dz23_private.sales_contract_transition_allowed(text, text);

SET LOCAL search_path TO DEFAULT;
