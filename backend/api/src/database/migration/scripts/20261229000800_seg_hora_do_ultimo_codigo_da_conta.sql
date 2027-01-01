-- Migração para a frente, na transação do motor. Não altera dado.
--
-- public.account_recovery_codes.last_used_at: a hora em que a pessoa usou pela última vez um código de recuperação da conta.
--   Vale o mesmo que public.user_totp.last_used_at: um pedido de revisão feito antes dessa hora já foi respondido pela própria pessoa.
--   Linha antiga fica nula: nenhum uso anterior tem hora própria guardada.
-- Mesma tabela, mesmas políticas e mesmos privilégios. Coluna nula e sem valor padrão: não reescreve a tabela.
--
-- Reversão manual: scripts/down/20261229000800_seg_hora_do_ultimo_codigo_da_conta.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $account_code_last_used_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_ACCOUNT_CODE_LAST_USED_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$account_code_last_used_role$;

ALTER TABLE public.account_recovery_codes ADD COLUMN last_used_at timestamp with time zone;

SET LOCAL search_path TO DEFAULT;
