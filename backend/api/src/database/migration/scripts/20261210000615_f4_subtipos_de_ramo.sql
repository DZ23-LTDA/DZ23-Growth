-- F4-M7 (DEC-69, REQ-F4-115): subtipos fiscais de ramo. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não altera as migrações já aplicadas.
--
-- A CHECK company_settings_business_subtype_check (F1-A4, refeita na F1-FIX1 para exigir ramo) repete a tabela de
-- subtipos por ramo de backend/shared/src/business-branch.ts. A M7 acrescenta quatro subtipos:
--   servicos  : transporte_carga, transporte_passageiros, telecom
--   industria : gas_canalizado
-- Sem esta troca o banco recusaria (23514) a gravação do subtipo novo. Os subtipos antigos continuam aceitos, cada um no
-- seu ramo; "misto" continua sem subtipo; e subtipo continua exigindo ramo. Nenhuma linha é alterada: a CHECK nova aceita
-- tudo o que a antiga aceitava.
--
-- Número: a M7 não reservou migração no adendo (DEC-69, "Sem banco"); o número 000615 é só dela, vizinho do 000620 que
-- M1 e M4 dividem. Reversão manual: scripts/down/20261210000615_f4_subtipos_de_ramo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m7_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_SUBTIPOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
     WHERE constraint_row.conrelid = pg_catalog.to_regclass('public.company_settings')
       AND constraint_row.conname = 'company_settings_business_subtype_check'
       AND constraint_row.contype = 'c') THEN
    RAISE EXCEPTION 'DZ23_F4_SUBTIPOS_CHECK_MISSING'
      USING HINT = 'Aplique a 20261201100000_company_branch.sql e a 20261201150000_f1fix1_guardas.sql antes.';
  END IF;
END
$f4m7_role$;

ALTER TABLE public.company_settings
  DROP CONSTRAINT company_settings_business_subtype_check;
ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_business_subtype_check CHECK ((business_subtype IS NULL) OR ((business_branch IS NOT NULL) AND (
    ((business_branch = 'comercio') AND (business_subtype = ANY (ARRAY['varejo', 'atacado', 'alimentacao_varejo', 'loja_virtual']::text[]))) OR
    ((business_branch = 'servicos') AND (business_subtype = ANY (ARRAY['servicos_profissionais', 'assistencia_tecnica', 'obras_instalacoes', 'servicos_gerais', 'transporte_carga', 'transporte_passageiros', 'telecom']::text[]))) OR
    ((business_branch = 'industria') AND (business_subtype = ANY (ARRAY['fabricacao_leve', 'gas_canalizado']::text[]))))));

-- Conferência final: falha (e desfaz tudo) se o resultado não for o esperado.
DO $f4m7_check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
     WHERE constraint_row.conrelid = pg_catalog.to_regclass('public.company_settings')
       AND constraint_row.conname = 'company_settings_business_subtype_check'
       AND constraint_row.contype = 'c'
       AND constraint_row.convalidated
       AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(constraint_row.oid), 'business_branch IS NOT NULL') > 0
       AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(constraint_row.oid), 'transporte_carga') > 0
       AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(constraint_row.oid), 'transporte_passageiros') > 0
       AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(constraint_row.oid), 'telecom') > 0
       AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(constraint_row.oid), 'gas_canalizado') > 0
       AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(constraint_row.oid), 'fabricacao_leve') > 0) THEN
    RAISE EXCEPTION 'DZ23_F4_SUBTIPOS_CHECK_UNEXPECTED';
  END IF;
END
$f4m7_check$;

SET LOCAL search_path TO DEFAULT;
