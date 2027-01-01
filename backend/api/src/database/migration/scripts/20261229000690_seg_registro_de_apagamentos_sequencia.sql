-- SEG-13: cada apagamento do registro ganha um número, na ordem em que o banco o gravou. É por ele, e não pela hora de um servidor, que o arquivo de
-- fora diz até onde vai (docs/disaster-recovery-runbook.md). Migração para a frente; roda na transação do motor, como dz23_migrator. As linhas que
-- já existem são numeradas aqui; nenhuma muda no resto.
--
-- Reversão manual: scripts/down/20261229000690_seg_registro_de_apagamentos_sequencia.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_sequencia_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_SEQUENCIA_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_sequencia_role$;

ALTER TABLE dz23_private.privacy_erasures ADD COLUMN sequence bigint GENERATED ALWAYS AS IDENTITY;
ALTER TABLE dz23_private.privacy_erasures ADD CONSTRAINT privacy_erasures_sequence_key UNIQUE (sequence);
REVOKE ALL ON SEQUENCE dz23_private.privacy_erasures_sequence_seq FROM PUBLIC;

-- Conferência final: tudo numerado e nenhum papel de execução mexe na numeração.
DO $seg_sequencia_check$
DECLARE
  runtime_role text;
BEGIN
  IF (SELECT pg_catalog.count(*) FROM dz23_private.privacy_erasures) <> (SELECT pg_catalog.count(DISTINCT sequence) FROM dz23_private.privacy_erasures) THEN
    RAISE EXCEPTION 'DZ23_SEG_SEQUENCIA_INCOMPLETE';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_sequence_privilege(runtime_role, 'dz23_private.privacy_erasures_sequence_seq', 'USAGE')
       OR pg_catalog.has_sequence_privilege(runtime_role, 'dz23_private.privacy_erasures_sequence_seq', 'SELECT')
       OR pg_catalog.has_sequence_privilege(runtime_role, 'dz23_private.privacy_erasures_sequence_seq', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_SEG_SEQUENCIA_EXPOSED:%', runtime_role;
    END IF;
  END LOOP;
END
$seg_sequencia_check$;

SET LOCAL search_path TO DEFAULT;
