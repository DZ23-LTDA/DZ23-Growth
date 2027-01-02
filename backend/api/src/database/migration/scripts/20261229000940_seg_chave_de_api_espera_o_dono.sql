-- SEG-13: a chave de API suspensa pela recuperação da conta de quem a criou espera o dono da empresa.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só acrescenta uma coluna vazia: nenhuma chave liga ou desliga aqui.
--
-- public.developer_api_keys.recovery_suspended_at: quando a recuperação a suspendeu. Com ela preenchida, só o dono religa ou renova a chave;
-- religada, volta a ficar vazia.
-- Reversão manual: scripts/down/20261229000940_seg_chave_de_api_espera_o_dono.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_chave_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_CHAVE_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_chave_role$;

ALTER TABLE public.developer_api_keys ADD COLUMN recovery_suspended_at timestamptz;
ALTER TABLE public.developer_api_keys ADD CONSTRAINT developer_api_keys_recovery_check CHECK (recovery_suspended_at IS NULL OR NOT active);
COMMENT ON COLUMN public.developer_api_keys.recovery_suspended_at IS 'Suspensa pela recuperação da conta de quem a criou: só o dono da empresa religa.';

SET LOCAL search_path TO DEFAULT;
