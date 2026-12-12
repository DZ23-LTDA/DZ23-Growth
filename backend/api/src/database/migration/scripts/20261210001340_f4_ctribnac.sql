-- F4 (tradutor do documento fiscal, ONB-T10): código de tributação nacional do ISSQN (cTribNac). Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Não apaga nem muda dado existente.
--
-- O que muda:
--   1. fiscal_reference_codes e fiscal_reference_loads aceitam o tipo `ctribnac` (Lista de Serviços Nacional, Anexo B da
--      NFS-e Nacional; 6 dígitos = item e subitem da LC 116 + desdobro nacional, XSD DPS v1.02 TSCodTribNac). Os CHECK do
--      tipo e da forma do código passam a ser os de FISCAL_CODE_TYPES/FISCAL_CODE_PATTERNS (backend/shared/src/fiscal-codes.ts,
--      o teste estático confere a igualdade). A carga é do script importar-tabelas-fiscais (manifesto versionado).
--   2. catalog_items ganha `ctribnac` (6 dígitos ou nulo): o código que a NFS-e leva em serv.cServ.cTribNac. O cadastro
--      confere na tabela oficial e a coerência com o item da LC 116 do mesmo serviço; nunca é preenchido por adivinhação.
--      A coluna herda o privilégio de tabela de catalog_items (o app lê, cria e altera; RLS da empresa).
--
-- Reversão manual: scripts/down/20261210001340_f4_ctribnac.sql (recusa enquanto houver tabela carregada, carga registrada
-- ou serviço com o código).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_ctribnac_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CTRIBNAC_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_reference_loads') IS NULL OR pg_catalog.to_regclass('public.catalog_items') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_CTRIBNAC_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261202000500_f2_catalogo.sql e a 20261210000250_f4_tabelas_fiscais_ampliadas.sql.';
  END IF;
END
$f4_ctribnac_role$;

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

ALTER TABLE public.fiscal_reference_loads
  DROP CONSTRAINT fiscal_reference_loads_type_check;

ALTER TABLE public.fiscal_reference_loads
  ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op', 'ctribnac'));

ALTER TABLE public.catalog_items
    ADD COLUMN ctribnac text;

ALTER TABLE public.catalog_items
  ADD CONSTRAINT catalog_items_ctribnac_check CHECK ((ctribnac IS NULL) OR (ctribnac ~ '^[0-9]{6}$'::text));

-- Conferência final: coluna nova (texto, anulável) e os 4 CHECK. Se algo faltar, a migração falha e desfaz tudo.
DO $f4_ctribnac_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.catalog_items'::pg_catalog.regclass AND a.attname = 'ctribnac' AND NOT a.attisdropped AND NOT a.attnotnull
       AND a.atttypid = 'pg_catalog.text'::pg_catalog.regtype
  ) THEN
    RAISE EXCEPTION 'DZ23_F4_CTRIBNAC_COLUMN_MISSING';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint c
     WHERE c.contype = 'c'
       AND ((c.conrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass AND c.conname IN ('fiscal_reference_codes_type_check', 'fiscal_reference_codes_code_check'))
         OR (c.conrelid = 'public.fiscal_reference_loads'::pg_catalog.regclass AND c.conname = 'fiscal_reference_loads_type_check')
         OR (c.conrelid = 'public.catalog_items'::pg_catalog.regclass AND c.conname = 'catalog_items_ctribnac_check'))
       AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%ctribnac%'
  ) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F4_CTRIBNAC_CHECK_MISSING';
  END IF;
END
$f4_ctribnac_check$;

SET LOCAL search_path TO DEFAULT;
