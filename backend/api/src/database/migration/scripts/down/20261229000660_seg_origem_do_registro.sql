-- Reversão manual da 20261229000660 (não roda no motor). Recusa se já há apagamento registrado: o arquivo exportado ficaria sem dono.
-- Antes: volte o código da API para a versão anterior.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_origem_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ORIGEM_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM dz23_private.privacy_erasures) THEN
    RAISE EXCEPTION 'DZ23_SEG_ORIGEM_DOWN_DATA' USING HINT = 'Já há apagamento registrado, e o arquivo dele depende desta identidade. Corrija para a frente.';
  END IF;
END
$seg_origem_down$;

DROP TABLE dz23_private.privacy_erasure_origin;

SET LOCAL search_path TO DEFAULT;
