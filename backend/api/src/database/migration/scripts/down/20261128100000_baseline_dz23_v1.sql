-- Desfaz a 20261128100000_baseline_dz23_v1.sql (F0-C2, linha de base do banco v1).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128100000_baseline_dz23_v1.sql  COMMIT;
-- Depois apague a linha 20261128100000_baseline_dz23_v1.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- A up cria o banco inteiro (papéis, esquemas dz23_api/dz23_private e todas as tabelas iniciais). Desfazê-la
-- é apagar o banco: não existe "estado anterior" a restaurar com SQL.
--
-- IRREVERSÍVEL POR DESENHO: este down só recusa (DZ23_F0_DOWN_IRREVERSIBLE) e não muda nada. Caminho real
-- de volta: restaurar o backup anterior (docs/disaster-recovery-runbook.md) ou recriar o banco do zero
-- (banco descartável). O ciclo up → down → up desce até a C4 e para aqui.
--
-- RECUSA (não muda nada) quando:
--   - sempre.
-- O que se perde: nada (não roda).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0c2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0c2_down_role$;

DO $f0c2_down_irreversible$
BEGIN
  RAISE EXCEPTION 'DZ23_F0_DOWN_IRREVERSIBLE:20261128100000_baseline_dz23_v1.sql'
    USING HINT = 'Sem down: restaure o backup (docs/disaster-recovery-runbook.md) ou recrie o banco descartável.';
END
$f0c2_down_irreversible$;

SET LOCAL search_path TO DEFAULT;
