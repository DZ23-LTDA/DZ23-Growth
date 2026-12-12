-- Desfaz a 20261210001382_f4_ipi_cenq.sql (F4, tradutor, ONB-T13). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001382_f4_ipi_cenq.sql  COMMIT;
-- Depois apague a linha 20261210001382_f4_ipi_cenq.sql de schema_migrations e volte o código (regra de operação, motor e
-- tradutores). Se a 20261210001383 estiver aplicada, desfaça-a antes (ela também mexe nos CHECK das tabelas de referência).
--
-- RECUSA (DZ23_F4_IPI_CENQ_DOWN_HAS_ROWS) enquanto houver dado de uso: a tabela cenq carregada, uma carga cenq registrada (o
-- histórico é só-inserção) ou uma versão de regra de operação com o cEnq (as versões são só-inserção: a função antiga a
-- recusaria). Sem chave para liberar.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_ipi_cenq_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_ipi_cenq_down_role$;

-- O migrador tem as políticas *_migrator (USING true): as contagens veem todas as empresas.
DO $f4_ipi_cenq_down_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fiscal_reference_codes WHERE code_type = 'cenq')
     OR EXISTS (SELECT 1 FROM public.fiscal_reference_loads WHERE code_type = 'cenq')
     OR EXISTS (SELECT 1 FROM public.fiscal_operation_rules WHERE taxes -> 'ipi' ? 'cEnq') THEN
    RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_DOWN_HAS_ROWS'
      USING HINT = 'Há tabela cEnq carregada, carga registrada ou regra de operação com o cEnq. Não desfaça esta migração.';
  END IF;
END
$f4_ipi_cenq_down_data$;

-- A função volta a ser a da 20261210000500 (IPI só com cst e useTipi).
CREATE OR REPLACE FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(p_taxes jsonb) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $taxes$
DECLARE
  v_group text;
  v_groups constant jsonb := '{
    "icms": ["cst", "csosn", "ratePpm", "baseReductionPpm", "cBenef"],
    "ipi": ["cst", "useTipi"],
    "pisCofins": ["cst"],
    "iss": ["lc116", "ratePpm", "retained", "municipalTaxCode"],
    "ibsCbs": ["cstIbsCbs", "cclasstrib"]
  }'::jsonb;
  v_keys text[];
  v_value jsonb;
BEGIN
  IF p_taxes IS NULL OR jsonb_typeof(p_taxes) <> 'object'
     OR (SELECT count(*) FROM jsonb_object_keys(p_taxes)) <> 5 OR NOT (p_taxes ?& ARRAY['icms', 'ipi', 'pisCofins', 'iss', 'ibsCbs']) THEN
    RETURN false;
  END IF;
  FOR v_group IN SELECT jsonb_object_keys(v_groups) LOOP
    v_keys := ARRAY(SELECT jsonb_array_elements_text(v_groups -> v_group));
    IF jsonb_typeof(p_taxes -> v_group) <> 'object'
       OR (SELECT count(*) FROM jsonb_object_keys(p_taxes -> v_group)) <> cardinality(v_keys)
       OR NOT ((p_taxes -> v_group) ?& v_keys) THEN
      RETURN false;
    END IF;
  END LOOP;

  -- Códigos: texto com a forma do leiaute ou null.
  FOREACH v_value IN ARRAY ARRAY[p_taxes #> '{icms,cst}', p_taxes #> '{ipi,cst}', p_taxes #> '{pisCofins,cst}'] LOOP
    IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[0-9]{2}$')) THEN RETURN false; END IF;
  END LOOP;
  FOREACH v_value IN ARRAY ARRAY[p_taxes #> '{icms,csosn}', p_taxes #> '{ibsCbs,cstIbsCbs}'] LOOP
    IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[0-9]{3}$')) THEN RETURN false; END IF;
  END LOOP;
  v_value := p_taxes #> '{ibsCbs,cclasstrib}';
  IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[0-9]{6}$')) THEN RETURN false; END IF;
  v_value := p_taxes #> '{iss,lc116}';
  IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[0-9]{4}$')) THEN RETURN false; END IF;
  v_value := p_taxes #> '{icms,cBenef}';
  IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[A-Z]{2}[A-Z0-9]{6}$')) THEN RETURN false; END IF;
  v_value := p_taxes #> '{iss,municipalTaxCode}';
  IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND btrim(v_value #>> '{}') <> '' AND char_length(v_value #>> '{}') <= 20)) THEN
    RETURN false;
  END IF;

  -- Alíquotas em ppm inteiro (null = sem alíquota configurada); redução sempre número.
  FOREACH v_value IN ARRAY ARRAY[p_taxes #> '{icms,ratePpm}', p_taxes #> '{iss,ratePpm}'] LOOP
    IF NOT (jsonb_typeof(v_value) = 'null'
            OR (jsonb_typeof(v_value) = 'number' AND (v_value #>> '{}') ~ '^[0-9]{1,7}$' AND (v_value #>> '{}')::integer <= 1000000)) THEN
      RETURN false;
    END IF;
  END LOOP;
  v_value := p_taxes #> '{icms,baseReductionPpm}';
  IF NOT (jsonb_typeof(v_value) = 'number' AND (v_value #>> '{}') ~ '^[0-9]{1,7}$' AND (v_value #>> '{}')::integer <= 1000000) THEN RETURN false; END IF;

  -- Booleanos.
  IF jsonb_typeof(p_taxes #> '{ipi,useTipi}') <> 'boolean' THEN RETURN false; END IF;
  IF jsonb_typeof(p_taxes #> '{iss,retained}') NOT IN ('boolean', 'null') THEN RETURN false; END IF;
  RETURN true;
END;
$taxes$;
ALTER FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb) TO dz23_app;

ALTER TABLE public.fiscal_reference_loads
  DROP CONSTRAINT fiscal_reference_loads_type_check;

ALTER TABLE public.fiscal_reference_loads
  ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op', 'ctribnac'));

ALTER TABLE public.fiscal_reference_codes
  DROP CONSTRAINT fiscal_reference_codes_type_check,
  DROP CONSTRAINT fiscal_reference_codes_code_check;

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op', 'ctribnac'));

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (
    (code_type = 'ncm' AND code ~ '^[0-9]{8}$')
    OR (code_type = 'cest' AND code ~ '^[0-9]{7}$')
    OR (code_type = 'nbs' AND code ~ '^[0-9]{9}$')
    OR (code_type = 'cclasstrib' AND code ~ '^[0-9]{6}$')
    OR (code_type = 'cfop' AND code ~ '^[123567][0-9]{3}$')
    OR (code_type = 'cst_icms' AND code ~ '^[0-9]{2}$')
    OR (code_type = 'csosn' AND code ~ '^[0-9]{3}$')
    OR (code_type = 'cst_ipi' AND code ~ '^[0-9]{2}$')
    OR (code_type = 'cst_pis_cofins' AND code ~ '^[0-9]{2}$')
    OR (code_type = 'cst_ibscbs' AND code ~ '^[0-9]{3}$')
    OR (code_type = 'ibge_municipio' AND code ~ '^[0-9]{7}$')
    OR (code_type = 'uf' AND code ~ '^[A-Z]{2}$')
    OR (code_type = 'lc116' AND code ~ '^[0-9]{4}$')
    OR (code_type = 'tipi' AND code ~ '^[0-9]{8}$')
    OR (code_type = 'ind_op' AND code ~ '^[0-9]{6}$')
    OR (code_type = 'ctribnac' AND code ~ '^[0-9]{6}$')
  );

SET LOCAL search_path TO DEFAULT;