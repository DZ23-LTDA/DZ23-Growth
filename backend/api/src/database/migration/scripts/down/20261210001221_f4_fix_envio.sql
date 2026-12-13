-- Desfaz a 20261210001221_f4_fix_envio.sql (F4-FIX-DS-B, B-03). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001221_f4_fix_envio.sql  COMMIT;
-- Depois apague a linha 20261210001221_f4_fix_envio.sql de schema_migrations e volte o código (fiscal/delivery).
-- Só tira a guarda do banco; nenhum dado é apagado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4fixe_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FIX_ENVIO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4fixe_down_role$;

DROP TRIGGER trg_fiscal_deliveries_sent_once ON public.fiscal_deliveries;
DROP FUNCTION dz23_private.f4_fiscal_delivery_sent_once();

SET LOCAL search_path TO DEFAULT;
