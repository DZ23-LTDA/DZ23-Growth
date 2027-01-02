-- Desfaz a 20261229000975_motor_valor_da_autoridade_total.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como dz23_migrator, depois de voltar o
-- código, e apague a linha dela de schema_migrations. Recusa enquanto houver diferença gravada num dos campos novos: é registro de conferência fiscal.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $valor_total_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_VALOR_DA_AUTORIDADE_TOTAL_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_authority_divergences') IS NULL THEN
    RAISE EXCEPTION 'DZ23_VALOR_DA_AUTORIDADE_TOTAL_DEPENDENCY_MISSING';
  END IF;
  LOCK TABLE public.fiscal_authority_divergences IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.fiscal_authority_divergences WHERE field <> ALL (ARRAY['vBC'::text, 'vISSQN'::text])) THEN
    RAISE EXCEPTION 'DZ23_VALOR_DA_AUTORIDADE_TOTAL_DOWN_HAS_ROWS' USING HINT = 'Guarde as diferenças gravadas antes de desfazer.';
  END IF;
END
$valor_total_role$;

ALTER TABLE public.fiscal_authority_divergences DROP CONSTRAINT fiscal_authority_divergences_field_check;
ALTER TABLE public.fiscal_authority_divergences ADD CONSTRAINT fiscal_authority_divergences_field_check CHECK (field = ANY (ARRAY['vBC'::text, 'vISSQN'::text]));

SET LOCAL search_path TO DEFAULT;
