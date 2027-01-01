-- SEG-13: o banco guarda se está em uso ou se ainda está sendo recuperado de uma cópia. Enquanto não for liberado, o registro dos apagamentos não é
-- exportado nem encerrado, e a Administração Master e o registro da API avisam (docs/disaster-recovery-runbook.md). Nada é bloqueado. Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Nenhum dado existente muda.
--
-- dz23_private.privacy_erasure_origin ganha:
--   recovery  'liberado' (em uso), 'conferindo' (os apagamentos estão sendo refeitos) ou 'restaurado' (dito por quem opera);
--   home      onde este banco foi liberado: o servidor, a linha do tempo, o banco e a própria tabela. Uma cópia inteira restaurada nasce em
--             outro lugar, e por isso é 'restaurado'. Restauração parcial e imagem do disco não mudam o lugar: o guia manda avisar sempre.
-- O banco que recebe esta migração começa em uso.
--
-- Reversão manual: scripts/down/20261229000710_seg_estado_da_recuperacao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_recuperacao_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_RECUPERACAO_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_recuperacao_role$;

ALTER TABLE dz23_private.privacy_erasure_origin ADD COLUMN recovery text DEFAULT 'liberado' NOT NULL;
ALTER TABLE dz23_private.privacy_erasure_origin ADD COLUMN home text;
ALTER TABLE dz23_private.privacy_erasure_origin ADD CONSTRAINT privacy_erasure_origin_recovery_check CHECK (recovery = ANY (ARRAY['liberado', 'conferindo', 'restaurado']));
ALTER TABLE dz23_private.privacy_erasure_origin ADD CONSTRAINT privacy_erasure_origin_home_check CHECK (home ~ '^[0-9a-f]{64}$');

CREATE FUNCTION dz23_private.privacy_database_home() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $home$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws(':', 'dz23:banco',
    (SELECT system_identifier FROM pg_catalog.pg_control_system()), (SELECT timeline_id FROM pg_catalog.pg_control_checkpoint()),
    (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()),
    'dz23_private.privacy_erasure_origin'::pg_catalog.regclass::pg_catalog.oid), 'UTF8')), 'hex')
$home$;
ALTER FUNCTION dz23_private.privacy_database_home() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_database_home() FROM PUBLIC;

-- Só diz o estado; nem a identidade nem a marca saem por aqui.
CREATE FUNCTION dz23_private.privacy_recovery_state() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $state$
  SELECT COALESCE((SELECT CASE WHEN o.home = dz23_private.privacy_database_home() THEN o.recovery END FROM dz23_private.privacy_erasure_origin AS o), 'restaurado')
$state$;
ALTER FUNCTION dz23_private.privacy_recovery_state() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.privacy_recovery_state() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_recovery_state() TO dz23_app;

UPDATE dz23_private.privacy_erasure_origin SET home = dz23_private.privacy_database_home();

-- Conferência final: o banco está em uso, e os papéis de execução só leem o estado.
DO $seg_recuperacao_check$
DECLARE
  runtime_role text;
BEGIN
  IF dz23_private.privacy_recovery_state() <> 'liberado' THEN
    RAISE EXCEPTION 'DZ23_SEG_RECUPERACAO_STATE';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.privacy_database_home()', 'EXECUTE')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'dz23_private.privacy_erasure_origin', 'SELECT')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'dz23_private.privacy_erasure_origin', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_SEG_RECUPERACAO_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$seg_recuperacao_check$;

SET LOCAL search_path TO DEFAULT;
