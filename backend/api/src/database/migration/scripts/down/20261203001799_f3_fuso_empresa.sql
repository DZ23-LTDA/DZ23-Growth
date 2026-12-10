-- Desfaz a 20261203001799_f3_fuso_empresa.sql (F3-FUSO): tira a lista do worker com fuso, a coluna
-- public.companies.timezone (com a restrição) e a função de validação do nome do fuso.
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação,
-- como dz23_migrator:
--   BEGIN; \i down/20261203001799_f3_fuso_empresa.sql  COMMIT;
-- Com a 20261203001801 aplicada recusa (DZ23_F3_FUSO_DOWN_DEPENDENT_MIGRATION): ordem inversa (F3-FIX9).
-- Fora de uma transação explícita recusa (DZ23_F3_FUSO_DOWN_NOT_IN_TRANSACTION) antes de qualquer mudança (F3-FIX9).
-- Depois apague a linha 20261203001799_f3_fuso_empresa.sql de schema_migrations.
-- RECUSA (DZ23_F3_FUSO_DOWN_HAS_ROWS, sem mudar nada) se alguma empresa tiver fuso diferente de America/Sao_Paulo:
-- apagar a coluna jogaria fora a escolha da empresa e o "hoje", o atraso e a régua dela mudariam em silêncio. Volte as
-- empresas ao padrão (decisão da dona da empresa) antes. A conferência é à prova de RLS (trava exclusiva + NO FORCE +
-- row_security off: a tabela tem FORCE RLS, e "nenhuma" lida sob RLS mentiria).
-- ATENÇÃO: sem a 001799 o código da F3-FUSO falha (lê companies.timezone e a finance_worker_company_zones()); o código
-- precisa sair junto. A finance_worker_companies() da 000500 não é tocada.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

-- F3-FIX9 (item 15, auditoria Qwen do lote 11): só dentro de uma transação explícita. Fora de BEGIN (cada comando na sua
-- transação, ou o arquivo inteiro numa transação implícita de um comando só) o início da transação é o do comando.
DO $f3fuso_down_tx$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_FUSO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN; \i down/20261203001799_f3_fuso_empresa.sql  COMMIT;';
  END IF;
END
$f3fuso_down_tx$;

-- F3-FIX9: ordem inversa. A 20261203001801 usa o que este down apaga (o CHECK do evento contábil chama
-- is_business_time_zone; as funções da guarda chamam privacy_business_date): desfaça a 001801 antes.
DO $f3fuso_down_tx_dep$
BEGIN
  IF pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL THEN
    PERFORM 1 FROM public.schema_migrations WHERE filename = '20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql';
    IF FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_FUSO_DOWN_DEPENDENT_MIGRATION:20261203001801_f3_fix9_fuso_snapshot_e_guarda.sql'
        USING HINT = 'Desfaça antes a 20261203001801 (down/ e a linha em schema_migrations): os downs vão em ordem inversa.';
    END IF;
  END IF;
END
$f3fuso_down_tx_dep$;

DO $f3fuso_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FUSO_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3fuso_down_role$;

LOCK TABLE public.companies IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.companies NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f3fuso_down_rows$
BEGIN
  IF EXISTS (SELECT 1 FROM public.companies AS company WHERE company.timezone <> 'America/Sao_Paulo') THEN
    RAISE EXCEPTION 'DZ23_F3_FUSO_DOWN_HAS_ROWS'
      USING HINT = 'Há empresa com fuso diferente de America/Sao_Paulo. Volte-as ao padrão antes de desfazer.';
  END IF;
END
$f3fuso_down_rows$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.companies FORCE ROW LEVEL SECURITY;

DROP FUNCTION dz23_private.finance_worker_company_zones();
ALTER TABLE public.companies
  DROP CONSTRAINT companies_timezone_check,
  DROP COLUMN timezone;
DROP FUNCTION dz23_private.is_business_time_zone(text);

SET LOCAL search_path TO DEFAULT;
