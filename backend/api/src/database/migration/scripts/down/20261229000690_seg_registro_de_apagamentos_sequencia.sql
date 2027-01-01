-- Reversão manual da 20261229000690 (não roda no motor). Recusa se há apagamento registrado: aplicada de novo, os números seriam outros e o
-- arquivo de fora deixaria de bater com o banco.
-- Antes: volte o código da API para a versão anterior.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_sequencia_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_SEQUENCIA_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM dz23_private.privacy_erasures) THEN
    RAISE EXCEPTION 'DZ23_SEG_SEQUENCIA_DOWN_DATA' USING HINT = 'Há apagamento registrado. Corrija para a frente.';
  END IF;
END
$seg_sequencia_down$;

ALTER TABLE dz23_private.privacy_erasures DROP CONSTRAINT privacy_erasures_sequence_key;
ALTER TABLE dz23_private.privacy_erasures DROP COLUMN sequence;

SET LOCAL search_path TO DEFAULT;
