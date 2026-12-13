-- Desfaz a 20261210000500_f4_perfil_fiscal.sql (F4-C2). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000500_f4_perfil_fiscal.sql  COMMIT;
-- Depois apague a linha 20261210000500_f4_perfil_fiscal.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/profile, plugins/fiscal-profile.ts e o fragmento route-inventory/f4-perfil-fiscal.ts).
--
-- RECUSA (DZ23_F4_PERFIL_FISCAL_DOWN_HAS_ROWS) enquanto houver perfil ou regra de operação gravado por pessoa (ou
-- versão substituída): esse dado é prova de qual regime e regra valiam em cada nota (e a up não o refaz). O que a
-- própria migração criou (created_by = 'system:migracao-f4-c2', versão corrente) é apagado: a up refaz do mesmo jeito.
-- Os eventos 'fiscal_rule.*.backfill' da audit_trail e o relatório em legacy_migration_reports ficam (a trilha é
-- só-inserção). Só rode antes de qualquer migração que dependa destas tabelas; com elas aplicadas, o DROP falha pelas
-- dependências e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4c2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4c2_down_role$;

-- O migrador tem as políticas *_migrator (USING true): a contagem vê todas as empresas.
DO $f4c2_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_profile_versions
           WHERE created_by <> 'system:migracao-f4-c2' OR superseded_at IS NOT NULL)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_operation_rules
           WHERE created_by <> 'system:migracao-f4-c2' OR superseded_at IS NOT NULL OR version > 1)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há perfil fiscal ou regra de operação gravado por pessoa; o down apagaria a prova do regime de cada nota. Exporte e trate antes.';
  END IF;
END
$f4c2_down_data$;

-- DROP TABLE apaga as linhas do backfill sem passar pelo gatilho de linha (o DELETE seria recusado).
DROP TABLE public.fiscal_operation_rules;
DROP TABLE public.fiscal_profile_versions;
DROP FUNCTION dz23_private.f4_c2_backfill_fiscal_profiles(text);
DROP FUNCTION dz23_private.f4_fiscal_profile_guard();
DROP FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb);

SET LOCAL search_path TO DEFAULT;
