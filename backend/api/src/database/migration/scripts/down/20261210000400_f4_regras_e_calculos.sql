-- Desfaz a 20261210000400_f4_regras_e_calculos.sql (F4-C1). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000400_f4_regras_e_calculos.sql  COMMIT;
-- Depois apague a linha 20261210000400_f4_regras_e_calculos.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/tax-rules, tax-engine/calculation.repository.ts e o script importar-regras-fiscais).
--
-- RECUSA (DZ23_F4_REGRAS_E_CALCULOS_DOWN_HAS_ROWS) enquanto houver regra da empresa ou snapshot de cálculo: esse dado
-- é prova do imposto (e a up não o refaz). O catálogo nacional (fiscal_tax_rules) é apagado: a carga refaz a partir
-- de backend/data/regras-fiscais/nacionais.json (npm run fiscal:regras:importar). Só rode antes de qualquer migração
-- que dependa destas tabelas (C2, D4 e seguintes); com elas aplicadas, o DROP falha pelas dependências e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4c1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4c1_down_role$;

-- O migrador tem as políticas *_migrator (USING true): a contagem vê todas as empresas.
DO $f4c1_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_company_tax_rules) + (SELECT pg_catalog.count(*) FROM public.fiscal_tax_calculations)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_REGRAS_E_CALCULOS_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há regras da empresa ou cálculos gravados; o down apagaria a prova do imposto. Exporte e trate antes.';
  END IF;
END
$f4c1_down_data$;

DROP TABLE public.fiscal_tax_calculations;
DROP TABLE public.fiscal_company_tax_rules;
DROP TABLE public.fiscal_tax_rules;
DROP FUNCTION dz23_private.f4_tax_calculation_check();
DROP FUNCTION dz23_private.f4_fiscal_reject_mutation();
DROP FUNCTION dz23_private.f4_tax_rule_guard();
DROP FUNCTION dz23_private.f4_tax_rule_match_is_valid(jsonb);

SET LOCAL search_path TO DEFAULT;
