-- Desfaz a 20261203000450_f3_saude_integracoes.sql (F3-F1). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000450_f3_saude_integracoes.sql  COMMIT;
-- Depois apague a linha 20261203000450_f3_saude_integracoes.sql de schema_migrations e volte o código
-- (backend/api/src/integrations/health e a rota /api/integrations/providers).
--
-- Apaga só o histórico de saúde (último resultado de cada provedor e das rotinas); nenhum dado de
-- negócio. O worker que ainda chamar a função passa a registrar aviso no log (não para a rodada).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3f1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3f1_down_role$;

DROP FUNCTION dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone);
DROP TABLE public.provider_health_checks;
DROP FUNCTION dz23_private.provider_health_checks_touch();

SET LOCAL search_path TO DEFAULT;
