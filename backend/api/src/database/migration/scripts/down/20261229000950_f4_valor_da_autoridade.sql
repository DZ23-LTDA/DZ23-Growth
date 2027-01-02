-- Desfaz a 20261229000950_f4_valor_da_autoridade.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como dz23_migrator, depois de
-- voltar o código, e apague a linha dela de schema_migrations. Recusa enquanto houver diferença gravada: é registro de conferência fiscal
-- (a linha do tempo da nota e a trilha também a guardam).
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_valor_autoridade_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_VALOR_DA_AUTORIDADE_DOWN_ROLE:%', CURRENT_USER;
  END IF;
  LOCK TABLE public.fiscal_authority_divergences IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.fiscal_authority_divergences) THEN
    RAISE EXCEPTION 'DZ23_F4_VALOR_DA_AUTORIDADE_DOWN_HAS_ROWS' USING HINT = 'Guarde as diferenças gravadas antes de desfazer.';
  END IF;
END
$f4_valor_autoridade_down$;

DROP TABLE public.fiscal_authority_divergences;

SET LOCAL search_path TO DEFAULT;
