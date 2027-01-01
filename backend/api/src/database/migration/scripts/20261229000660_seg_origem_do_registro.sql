-- SEG-13: de que sistema é o registro dos apagamentos (20261229000630). Migração para a frente; roda na transação do motor, como dz23_migrator.
-- Nenhum dado existente muda.
--
-- dz23_private.privacy_erasure_origin tem uma linha só: a identidade deste sistema, que vai na cabeça do arquivo exportado, e o resumo do registro que
-- está sendo refeito depois de restaurar uma cópia. O comando só refaz a partir de um arquivo com a mesma identidade.
-- A identidade sai do cliente mais antigo, por resumo irreversível: uma cópia de antes desta migração, ao recebê-la, chega à mesma.
--
-- Reversão manual: scripts/down/20261229000660_seg_origem_do_registro.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_origem_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ORIGEM_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_origem_role$;

CREATE TABLE dz23_private.privacy_erasure_origin (
    singleton boolean DEFAULT true NOT NULL,
    origin text NOT NULL,
    replay_log_hash text,
    CONSTRAINT privacy_erasure_origin_pkey PRIMARY KEY (singleton),
    CONSTRAINT privacy_erasure_origin_singleton_check CHECK (singleton),
    CONSTRAINT privacy_erasure_origin_origin_check CHECK (origin ~ '^[0-9a-f]{64}$'),
    CONSTRAINT privacy_erasure_origin_replay_check CHECK (replay_log_hash ~ '^[0-9a-f]{64}$')
);
ALTER TABLE dz23_private.privacy_erasure_origin OWNER TO dz23_migrator;
REVOKE ALL ON TABLE dz23_private.privacy_erasure_origin FROM PUBLIC;
ALTER TABLE dz23_private.privacy_erasure_origin ENABLE ROW LEVEL SECURITY;
ALTER TABLE dz23_private.privacy_erasure_origin FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_erasure_origin_migrator ON dz23_private.privacy_erasure_origin TO dz23_migrator USING (true) WITH CHECK (true);
INSERT INTO dz23_private.privacy_erasure_origin (origin)
SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('dz23:registro-de-apagamentos:' || COALESCE(
  (SELECT t.id::text FROM public.tenants AS t ORDER BY t.created_at, t.id LIMIT 1), pg_catalog.gen_random_uuid()::text), 'UTF8')), 'hex');

-- Conferência final: nenhum papel de execução lê nem grava.
DO $seg_origem_check$
DECLARE
  runtime_role text;
  permission text;
BEGIN
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH permission IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'dz23_private.privacy_erasure_origin', permission) THEN
        RAISE EXCEPTION 'DZ23_SEG_ORIGEM_EXPOSED:%', runtime_role;
      END IF;
    END LOOP;
  END LOOP;
END
$seg_origem_check$;

SET LOCAL search_path TO DEFAULT;
