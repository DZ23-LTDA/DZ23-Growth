-- Desfaz a 20261203001050_f3_recorrencias.sql (F3-B8). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001050_f3_recorrencias.sql  COMMIT;
-- Depois apague a linha 20261203001050_f3_recorrencias.sql de schema_migrations e volte o código
-- (backend/api/src/finance/recurrences, plugins/finance-recurrences.ts, a rota no app.ts e a linha
-- `recorrencias` de scheduler/finance-jobs.ts).
--
-- Apaga as recorrências e as ocorrências de TODAS as empresas. Os títulos que as recorrências já geraram
-- (fin_documents com origem 'recorrencia') ficam intactos no razão. A lista de empresas do worker
-- (dz23_private.finance_worker_companies) é da 000500 e NÃO é tocada.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3b8_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_RECORRENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3b8_down_role$;

-- A ocorrência é só inserção (o gatilho recusa até o TRUNCATE); o DROP TABLE leva os gatilhos junto.
DROP TABLE public.fin_recurrence_runs;
DROP TABLE public.fin_recurrences;
DROP FUNCTION dz23_private.fin_recurrence_guard();

SET LOCAL search_path TO DEFAULT;
