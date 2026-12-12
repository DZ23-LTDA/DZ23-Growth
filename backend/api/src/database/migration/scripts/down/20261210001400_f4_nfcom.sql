-- Desfaz a 20261210001400_f4_nfcom.sql (F4-M5, NFCom). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001400_f4_nfcom.sql  COMMIT;
-- Depois apague a linha 20261210001400_f4_nfcom.sql de schema_migrations e volte o código (fiscal/telecom e plugins).
--
-- RECUSA (DZ23_F4_NFCOM_DOWN_HAS_ROWS) enquanto houver dado de uso: a tabela nfcom_cclass carregada, uma carga nfcom_cclass
-- registrada (o histórico é só-inserção), um perfil de serviço ou um assinante cadastrado. Sem chave para liberar: são dados
-- da empresa.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m5_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_NFCOM_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4m5_down_role$;

-- O migrador tem as políticas *_migrator (USING true): as contagens veem todas as empresas.
DO $f4m5_down_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fiscal_reference_codes WHERE code_type = 'nfcom_cclass')
     OR EXISTS (SELECT 1 FROM public.fiscal_reference_loads WHERE code_type = 'nfcom_cclass')
     OR EXISTS (SELECT 1 FROM public.fiscal_nfcom_product_profiles)
     OR EXISTS (SELECT 1 FROM public.fiscal_nfcom_subscribers) THEN
    RAISE EXCEPTION 'DZ23_F4_NFCOM_DOWN_HAS_ROWS'
      USING HINT = 'Há tabela cClass carregada, carga registrada, perfil de serviço ou assinante da NFCom. Não desfaça esta migração.';
  END IF;
END
$f4m5_down_data$;

DROP TABLE public.fiscal_nfcom_subscribers;
DROP TABLE public.fiscal_nfcom_product_profiles;
DROP FUNCTION dz23_private.f4_nfcom_setup_guard();

ALTER TABLE public.fiscal_reference_codes
  DROP CONSTRAINT fiscal_reference_codes_type_check,
  DROP CONSTRAINT fiscal_reference_codes_code_check;

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op', 'ctribnac', 'cenq', 'pais_bacen'));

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
    OR (code_type = 'pais_bacen' AND code ~ '^[0-9]{4}$')
  );

ALTER TABLE public.fiscal_reference_loads
  DROP CONSTRAINT fiscal_reference_loads_type_check;

ALTER TABLE public.fiscal_reference_loads
  ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op', 'ctribnac', 'cenq', 'pais_bacen'));

SET LOCAL search_path TO DEFAULT;
