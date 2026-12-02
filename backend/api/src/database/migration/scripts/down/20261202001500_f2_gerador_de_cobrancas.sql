-- Desfaz a 20261202001500_f2_gerador_de_cobrancas.sql (F2-D4). NÃO é aplicado pelo motor (o motor
-- só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202001500_f2_gerador_de_cobrancas.sql  COMMIT;
-- Depois apague a linha 20261202001500_f2_gerador_de_cobrancas.sql de schema_migrations.
--
-- Tira a função das empresas com cobrança, a tabela de execuções (com o histórico das execuções),
-- o índice único e a FK da cobrança para a venda. Cobranças, vendas e reajustes ficam como estão.
-- Precisa rodar ANTES do down/ da 000800 (contratos) e da 000700 (vendas).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_gerador_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_gerador_down$;

DROP FUNCTION dz23_private.recurring_billing_due_companies(date);
DROP TABLE public.recurring_billing_runs;
DROP INDEX public.uq_sales_contract_billings_document;
ALTER TABLE public.sales_contract_billings DROP CONSTRAINT sales_contract_billings_document_fkey;

SET LOCAL search_path TO DEFAULT;
