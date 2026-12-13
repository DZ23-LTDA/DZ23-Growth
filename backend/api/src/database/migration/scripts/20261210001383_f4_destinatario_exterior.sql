-- F4 (tradutor do documento fiscal, ONB-T16): destinatário/tomador no exterior. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Não apaga nem muda dado existente (colunas novas nulas).
--
-- O que muda:
--   1. fiscal_reference_codes e fiscal_reference_loads aceitam o tipo `pais_bacen` (código de país do Banco Central, cPais da
--      NF-e, 4 dígitos; Tabela de Países da NT 2018.003 v1.01). CHECK do tipo e da forma = FISCAL_CODE_TYPES/FISCAL_CODE_PATTERNS
--      até `pais_bacen` (o teste estático confere). Carga pelo importar-tabelas-fiscais.
--   2. party_addresses.country_bacen (4 dígitos ou nulo): o código BACEN do país ESCOLHIDO no cadastro, ao lado do ISO 3166
--      alfa-2 de `country` (não há tabela oficial ISO2 → BACEN; nada é deduzido pelo nome). A existência na tabela vigente e a
--      coerência com `country` (BR ↔ 1058) são conferidas pelo cadastro (API).
--   3. parties.foreign_tax_id (NIF do estrangeiro, 1 a 40; DPS v1.01 TSNIF) e parties.foreign_tax_id_absence_reason (motivo de
--      não ter NIF, DPS TSCodNaoNIF: 0 não informado na nota de origem, 1 dispensado, 2 não exigência) — nunca os dois.
--   As colunas herdam o privilégio de tabela (o app lê, cria e altera; RLS da empresa). A anonimização (LGPD) limpa o NIF e o
--   motivo pelo código (privacy/subject-requests) e apaga os endereços, como já fazia.
--
-- Reversão manual: scripts/down/20261210001383_f4_destinatario_exterior.sql (recusa com dado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_exterior_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_EXTERIOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.parties') IS NULL OR pg_catalog.to_regclass('public.party_addresses') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'fiscal_reference_codes_type_check'
                     AND pg_catalog.pg_get_constraintdef(oid) LIKE '%cenq%') THEN
    RAISE EXCEPTION 'DZ23_F4_EXTERIOR_DEPENDENCY_MISSING'
      USING HINT = 'Aplique antes a 20261202000400_f2_pessoas.sql e a 20261210001382_f4_ipi_cenq.sql.';
  END IF;
END
$f4_exterior_role$;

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
ALTER TABLE public.party_addresses
    ADD COLUMN country_bacen text;

ALTER TABLE public.party_addresses
  ADD CONSTRAINT party_addresses_country_bacen_check CHECK ((country_bacen IS NULL) OR (country_bacen ~ '^[0-9]{4}$'::text));

ALTER TABLE public.parties
    ADD COLUMN foreign_tax_id text,
    ADD COLUMN foreign_tax_id_absence_reason text;

ALTER TABLE public.parties
  ADD CONSTRAINT parties_foreign_tax_id_check CHECK ((foreign_tax_id IS NULL) OR (foreign_tax_id ~ '^[0-9A-Za-z.:/ -]{1,40}$'::text)),
  ADD CONSTRAINT parties_foreign_tax_id_absence_reason_check CHECK ((foreign_tax_id_absence_reason IS NULL) OR (foreign_tax_id_absence_reason = ANY (ARRAY['0'::text, '1'::text, '2'::text]))),
  ADD CONSTRAINT parties_foreign_tax_id_one_check CHECK ((foreign_tax_id IS NULL) OR (foreign_tax_id_absence_reason IS NULL));

-- Conferência final: 3 colunas novas (texto, anuláveis) e os 7 CHECK. Se algo faltar, a migração falha e desfaz tudo.
DO $f4_exterior_check$
BEGIN
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_attribute a
     WHERE NOT a.attisdropped AND NOT a.attnotnull AND a.atttypid = 'pg_catalog.text'::pg_catalog.regtype
       AND ((a.attrelid = 'public.party_addresses'::pg_catalog.regclass AND a.attname = 'country_bacen')
         OR (a.attrelid = 'public.parties'::pg_catalog.regclass AND a.attname IN ('foreign_tax_id', 'foreign_tax_id_absence_reason')))
  ) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_EXTERIOR_COLUMN_MISSING';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint c
     WHERE c.contype = 'c'
       AND ((c.conname IN ('fiscal_reference_codes_type_check', 'fiscal_reference_codes_code_check', 'fiscal_reference_loads_type_check')
             AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%pais_bacen%')
         OR c.conname IN ('party_addresses_country_bacen_check', 'parties_foreign_tax_id_check', 'parties_foreign_tax_id_absence_reason_check',
                          'parties_foreign_tax_id_one_check'))
  ) <> 7 THEN
    RAISE EXCEPTION 'DZ23_F4_EXTERIOR_CHECK_MISSING';
  END IF;
END
$f4_exterior_check$;

SET LOCAL search_path TO DEFAULT;