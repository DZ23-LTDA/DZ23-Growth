-- Reversão manual da 20261229000710 (não roda no motor). Recusa num banco que ainda não foi liberado: sem o estado, ele
-- poderia exportar o registro. Libere antes, com `reaplicar`. O código novo sem esta migração atende, mas o comando não roda e o aviso não sai.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_recuperacao_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_RECUPERACAO_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF dz23_private.privacy_recovery_state() <> 'liberado' THEN
    RAISE EXCEPTION 'DZ23_SEG_RECUPERACAO_DOWN_DATA' USING HINT = 'O banco ainda não foi liberado depois de restaurar uma cópia. Refaça os apagamentos primeiro.';
  END IF;
END
$seg_recuperacao_down$;

DROP FUNCTION dz23_private.privacy_recovery_state();
DROP FUNCTION dz23_private.privacy_database_home();
ALTER TABLE dz23_private.privacy_erasure_origin DROP COLUMN home, DROP COLUMN recovery;

SET LOCAL search_path TO DEFAULT;
