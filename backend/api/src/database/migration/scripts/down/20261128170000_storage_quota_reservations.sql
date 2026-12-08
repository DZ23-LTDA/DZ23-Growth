-- Desfaz a 20261128170000_storage_quota_reservations.sql (F0-D6c, cota de armazenamento por reserva).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128170000_storage_quota_reservations.sql  COMMIT;
-- Depois apague a linha 20261128170000_storage_quota_reservations.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Apaga a tabela de reservas de cota. O contador antigo (usage_counters, usage.storage_kib) nunca foi
-- apagado pela up e volta a ser o que a aplicação anterior lê; volte também o código da D6c.
--
-- RECUSA (não muda nada) quando:
--   - há qualquer reserva gravada (reservada, confirmada ou devolvida): é o uso de armazenamento das
--     empresas e sumiria com a tabela.
-- O que se perde: nada de dado (recusa antes).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d6c_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d6c_down_role$;

LOCK TABLE public.storage_quota_reservations IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.storage_quota_reservations NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f0d6c_down_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.storage_quota_reservations) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:reservas de cota'
      USING HINT = 'Há reservas de cota gravadas; exporte storage_quota_reservations antes de desfazer.';
  END IF;
END
$f0d6c_down_empty$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.storage_quota_reservations FORCE ROW LEVEL SECURITY;

DROP TABLE public.storage_quota_reservations;

SET LOCAL search_path TO DEFAULT;
