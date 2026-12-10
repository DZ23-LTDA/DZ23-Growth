-- Desfaz a 20261128200000_billing_snapshot_failure_reconciliation.sql (F0-D6e, alerta de falha de leitura da assinatura).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128200000_billing_snapshot_failure_reconciliation.sql  COMMIT;
-- Depois apague a linha 20261128200000_billing_snapshot_failure_reconciliation.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Tira a função de leitura dz23_private.list_billing_snapshot_failures_without_subscription (só lê; os
-- billing_events continuam). O script billing:reconcile:snapshot-failures deixa de funcionar.
--
-- Não recusa por dado: não apaga nem altera dado.
-- O que se perde: nada de dado; só a função de leitura.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d6e_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d6e_down_role$;

DROP FUNCTION dz23_private.list_billing_snapshot_failures_without_subscription(timestamp with time zone, integer);

SET LOCAL search_path TO DEFAULT;
