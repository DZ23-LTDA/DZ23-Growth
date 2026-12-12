-- F4 (tradutor do documento fiscal, ONB-T13): Código de Enquadramento Legal do IPI (cEnq, campo O06 da NF-e). Migração
-- para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado existente.
--
-- O que muda:
--   1. fiscal_reference_codes e fiscal_reference_loads aceitam o tipo `cenq` (3 dígitos; MOC 7.0 Visão Geral, seção 8.9,
--      Tabela 8-6). Os CHECK do tipo e da forma do código passam a ser os de FISCAL_CODE_TYPES/FISCAL_CODE_PATTERNS
--      (backend/shared/src/fiscal-codes.ts, até `cenq`; o teste estático confere). A carga é do importar-tabelas-fiscais.
--   2. A função do CHECK dos tributos da regra de operação (dz23_private.f4_operation_rule_taxes_is_valid) passa a aceitar o
--      grupo `ipi` com {cst, useTipi} (as versões já gravadas, que ficam como estão) OU {cst, useTipi, cEnq}, com cEnq nulo ou
--      de 3 dígitos. A faixa do cEnq por CST (MOC 7.0 Anexo I, O06-10, rejeição 388) e a existência na tabela pela data do fato
--      são conferidas pela regra de operação e pelo motor (o banco não lê tabela de referência dentro do CHECK, que é IMMUTABLE).
--      Mesmo dono (dz23_migrator), search_path fixo, sem SECURITY DEFINER e EXECUTE só para dz23_app (o CHECK roda com quem grava).
--
-- Reversão manual: scripts/down/20261210001382_f4_ipi_cenq.sql (recusa enquanto houver tabela carregada, carga registrada
-- ou regra de operação com cEnq).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_ipi_cenq_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_reference_loads') IS NULL OR pg_catalog.to_regclass('public.fiscal_operation_rules') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f4_operation_rule_taxes_is_valid(jsonb)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261210000500_f4_perfil_fiscal.sql e a 20261210001340_f4_ctribnac.sql.';
  END IF;
END
$f4_ipi_cenq_role$;

ALTER TABLE public.fiscal_reference_codes
  DROP CONSTRAINT fiscal_reference_codes_type_check,
  DROP CONSTRAINT fiscal_reference_codes_code_check;

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op', 'ctribnac', 'cenq'));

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
    OR (code_type = 'cenq' AND code ~ '^[0-9]{3}$')
  );

ALTER TABLE public.fiscal_reference_loads
  DROP CONSTRAINT fiscal_reference_loads_type_check;

ALTER TABLE public.fiscal_reference_loads
  ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op', 'ctribnac', 'cenq'));

-- Tributos da regra por operação: o mesmo da 20261210000500, com o cEnq opcional no grupo ipi.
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
    IF jsonb_typeof(p_taxes -> v_group) <> 'object' THEN
      RETURN false;
    END IF;
    -- ONB-T13: o grupo ipi pode trazer também o cEnq (versões antigas não têm a chave).
    IF v_group = 'ipi' AND (p_taxes -> 'ipi') ? 'cEnq' THEN
      v_keys := v_keys || ARRAY['cEnq'];
    END IF;
    IF (SELECT count(*) FROM jsonb_object_keys(p_taxes -> v_group)) <> cardinality(v_keys)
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
  IF (p_taxes -> 'ipi') ? 'cEnq' THEN
    v_value := p_taxes #> '{ipi,cEnq}';
    IF NOT (jsonb_typeof(v_value) = 'null' OR (jsonb_typeof(v_value) = 'string' AND (v_value #>> '{}') ~ '^[0-9]{3}$')) THEN RETURN false; END IF;
  END IF;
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

-- Conferência final: os 3 CHECK com cenq; toda regra gravada continua válida pela função nova; a função segura.
DO $f4_ipi_cenq_check$
DECLARE
  v_bad bigint;
BEGIN
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint c
     WHERE c.contype = 'c'
       AND ((c.conrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass AND c.conname IN ('fiscal_reference_codes_type_check', 'fiscal_reference_codes_code_check'))
         OR (c.conrelid = 'public.fiscal_reference_loads'::pg_catalog.regclass AND c.conname = 'fiscal_reference_loads_type_check'))
       AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%cenq%'
  ) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_CHECK_MISSING';
  END IF;
  SELECT pg_catalog.count(*) INTO v_bad FROM public.fiscal_operation_rules WHERE NOT dz23_private.f4_operation_rule_taxes_is_valid(taxes);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_RULES_INVALID:%', v_bad;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.f4_operation_rule_taxes_is_valid(jsonb)'::pg_catalog.regprocedure AND NOT p.prosecdef
       AND p.proowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_migrator')
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig))
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f4_operation_rule_taxes_is_valid(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_IPI_CENQ_FUNCTION_UNSAFE';
  END IF;
END
$f4_ipi_cenq_check$;

SET LOCAL search_path TO DEFAULT;
