-- Desfaz a 20261210001383_f4_destinatario_exterior.sql (F4, tradutor, ONB-T16). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001383_f4_destinatario_exterior.sql  COMMIT;
-- Depois apague a linha 20261210001383_f4_destinatario_exterior.sql de schema_migrations e volte o código (pessoas, origens e
-- tradutores).
--
-- RECUSA (DZ23_F4_EXTERIOR_DOWN_HAS_ROWS) enquanto houver dado de uso: a tabela pais_bacen carregada, uma carga pais_bacen
-- registrada (o histórico é só-inserção), um endereço com o código BACEN ou uma pessoa com o NIF ou o motivo. Sem chave para
-- liberar: são dados da empresa.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_exterior_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_EXTERIOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_exterior_down_role$;

-- O migrador tem as políticas *_migrator (USING true): as contagens veem todas as empresas.
DO $f4_exterior_down_data$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fiscal_reference_codes WHERE code_type = 'pais_bacen')
     OR EXISTS (SELECT 1 FROM public.fiscal_reference_loads WHERE code_type = 'pais_bacen')
     OR EXISTS (SELECT 1 FROM public.party_addresses WHERE country_bacen IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.parties WHERE foreign_tax_id IS NOT NULL OR foreign_tax_id_absence_reason IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F4_EXTERIOR_DOWN_HAS_ROWS'
      USING HINT = 'Há tabela de países carregada, carga registrada, endereço com código BACEN ou pessoa com NIF/motivo. Não desfaça esta migração.';
  END IF;
END
$f4_exterior_down_data$;

ALTER TABLE public.parties
  DROP CONSTRAINT parties_foreign_tax_id_one_check,
  DROP CONSTRAINT parties_foreign_tax_id_absence_reason_check,
  DROP CONSTRAINT parties_foreign_tax_id_check;

ALTER TABLE public.parties
  DROP COLUMN foreign_tax_id_absence_reason,
  DROP COLUMN foreign_tax_id;

ALTER TABLE public.party_addresses
  DROP CONSTRAINT party_addresses_country_bacen_check;

ALTER TABLE public.party_addresses
  DROP COLUMN country_bacen;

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
SET LOCAL search_path TO DEFAULT;