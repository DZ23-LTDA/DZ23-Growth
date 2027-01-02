-- Desfaz a 20261228000390_fiscal_devolucao_guardada.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como dz23_migrator, e depois apague a
-- linha dela de schema_migrations. Volte antes o programa: a versão que conhece a tabela não roda sem ela.
-- RECUSA (DZ23_DEVOLUCAO_GUARDADA_DOWN_HAS_ROWS) com devolução guardada ou valor acertado por fora: é o que impede abater o mesmo valor duas vezes.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $guardada_volta$
DECLARE
  v_rows bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_DEVOLUCAO_GUARDADA_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  LOCK TABLE public.fiscal_return_requests, public.fiscal_return_holds IN ACCESS EXCLUSIVE MODE;
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_return_holds) + (SELECT pg_catalog.count(*) FROM public.fiscal_return_requests WHERE settled_by_hand_cents > 0) INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_DEVOLUCAO_GUARDADA_DOWN_HAS_ROWS:%', v_rows USING HINT = 'Emita ou desfaça as devoluções guardadas e exporte os registros antes.';
  END IF;
END
$guardada_volta$;

DROP TABLE public.fiscal_return_holds;
ALTER TABLE public.fiscal_return_requests
  DROP CONSTRAINT fiscal_return_requests_scope_key,
  DROP CONSTRAINT fiscal_return_requests_by_hand_check,
  DROP COLUMN settled_by_hand_cents;

SET LOCAL search_path TO DEFAULT;
