-- SEG-13: a eliminação definitiva ao fim da guarda também confere as duas confirmações DENTRO do banco. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Nasce desligada, e nenhum dado existente muda.
--
-- dz23_private.privacy_purge_confirmation tem uma linha só, que só o papel da migração lê e grava: `real_mode` (eliminar de verdade) e
-- `matrix_ratified` (a matriz de guarda foi confirmada), com quem confirmou e quando. Toda rodada real grava uma linha em privacy_purge_runs na mesma
-- transação em que elimina; sem as duas confirmações essa linha é recusada, e a transação inteira se desfaz. Vale para as duas rotinas
-- (privacy_purge_expired e privacy_purge_deleted_records), qualquer que seja a configuração do servidor.
--
-- Reversão manual: scripts/down/20261229000670_seg_confirmacao_da_eliminacao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_confirmacao_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_CONFIRMACAO_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_confirmacao_role$;

CREATE TABLE dz23_private.privacy_purge_confirmation (
    singleton boolean DEFAULT true NOT NULL,
    real_mode boolean DEFAULT false NOT NULL,
    matrix_ratified boolean DEFAULT false NOT NULL,
    confirmed_by text,
    confirmed_at timestamp with time zone,
    CONSTRAINT privacy_purge_confirmation_pkey PRIMARY KEY (singleton),
    CONSTRAINT privacy_purge_confirmation_singleton_check CHECK (singleton),
    CONSTRAINT privacy_purge_confirmation_who_check CHECK (NOT (real_mode OR matrix_ratified)
      OR (confirmed_at IS NOT NULL AND confirmed_by IS NOT NULL AND pg_catalog.char_length(pg_catalog.btrim(confirmed_by)) BETWEEN 3 AND 200))
);
ALTER TABLE dz23_private.privacy_purge_confirmation OWNER TO dz23_migrator;
REVOKE ALL ON TABLE dz23_private.privacy_purge_confirmation FROM PUBLIC;
ALTER TABLE dz23_private.privacy_purge_confirmation ENABLE ROW LEVEL SECURITY;
ALTER TABLE dz23_private.privacy_purge_confirmation FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_purge_confirmation_migrator ON dz23_private.privacy_purge_confirmation TO dz23_migrator USING (true) WITH CHECK (true);
INSERT INTO dz23_private.privacy_purge_confirmation DEFAULT VALUES;

CREATE FUNCTION dz23_private.require_privacy_purge_confirmation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $confirm$
BEGIN
  PERFORM 1 FROM dz23_private.privacy_purge_confirmation AS c WHERE c.real_mode AND c.matrix_ratified;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_NOT_CONFIRMED' USING ERRCODE = '42501',
      DETAIL = 'A eliminação definitiva não foi confirmada neste banco. Nada foi eliminado.';
  END IF;
  RETURN NEW;
END;
$confirm$;
ALTER FUNCTION dz23_private.require_privacy_purge_confirmation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.require_privacy_purge_confirmation() FROM PUBLIC;
CREATE TRIGGER trg_privacy_purge_runs_confirmed BEFORE INSERT ON public.privacy_purge_runs
  FOR EACH ROW WHEN (NEW.mode = 'real') EXECUTE FUNCTION dz23_private.require_privacy_purge_confirmation();

-- Conferência final: nenhum papel de execução lê nem grava.
DO $seg_confirmacao_check$
DECLARE
  runtime_role text;
  permission text;
BEGIN
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH permission IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'dz23_private.privacy_purge_confirmation', permission) THEN
        RAISE EXCEPTION 'DZ23_SEG_CONFIRMACAO_EXPOSED:%', runtime_role;
      END IF;
    END LOOP;
    IF pg_catalog.has_function_privilege(runtime_role, 'dz23_private.require_privacy_purge_confirmation()', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_SEG_CONFIRMACAO_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$seg_confirmacao_check$;

SET LOCAL search_path TO DEFAULT;
