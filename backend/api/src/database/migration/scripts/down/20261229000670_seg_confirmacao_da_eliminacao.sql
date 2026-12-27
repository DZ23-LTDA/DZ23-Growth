-- Reversão manual da 20261229000670 (não roda no motor). Recusa com a eliminação confirmada: a trava sairia com a rotina ligada.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_confirmacao_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_CONFIRMACAO_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM dz23_private.privacy_purge_confirmation AS c WHERE c.real_mode OR c.matrix_ratified) THEN
    RAISE EXCEPTION 'DZ23_SEG_CONFIRMACAO_DOWN_DATA' USING HINT = 'Desligue as duas confirmações antes de tirar a trava.';
  END IF;
END
$seg_confirmacao_down$;

DROP TRIGGER trg_privacy_purge_runs_confirmed ON public.privacy_purge_runs;
DROP FUNCTION dz23_private.require_privacy_purge_confirmation();
DROP TABLE dz23_private.privacy_purge_confirmation;

SET LOCAL search_path TO DEFAULT;
