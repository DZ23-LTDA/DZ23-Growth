-- Valor da autoridade: além da base e do valor do ISS, a diferença de CBS, IBS, valor líquido e total da nota também fica registrada. Só amplia a
-- lista de campos aceitos; nenhuma linha muda. Migração para a frente, na transação do motor, como dz23_migrator.
-- Reversão manual: scripts/down/20261229000960_motor_valor_da_autoridade_total.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $valor_total_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_VALOR_DA_AUTORIDADE_TOTAL_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_authority_divergences') IS NULL THEN
    RAISE EXCEPTION 'DZ23_VALOR_DA_AUTORIDADE_TOTAL_DEPENDENCY_MISSING';
  END IF;
END
$valor_total_role$;

ALTER TABLE public.fiscal_authority_divergences DROP CONSTRAINT fiscal_authority_divergences_field_check;
ALTER TABLE public.fiscal_authority_divergences ADD CONSTRAINT fiscal_authority_divergences_field_check
  CHECK (field = ANY (ARRAY['vBC'::text, 'vISSQN'::text, 'vCBS'::text, 'vIBSTot'::text, 'vLiq'::text, 'vTotNF'::text]));

SET LOCAL search_path TO DEFAULT;
