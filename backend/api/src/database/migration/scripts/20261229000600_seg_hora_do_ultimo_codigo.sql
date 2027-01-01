-- Migração para a frente, na transação do motor. Não altera dado.
--
-- public.user_totp.last_used_at: a hora do último código aceito, do aplicativo ou de recuperação.
--   Um pedido de revisão do segundo fator feito antes dessa hora já foi respondido pela própria pessoa. `last_used_step` não basta:
--   tem precisão de 30 segundos e não anda com o código de recuperação. Linha antiga fica nula e vale o começo do último passo.
-- Mesma tabela, mesmas políticas e mesmos privilégios. Coluna nula e sem valor padrão: não reescreve a tabela.
--
-- Reversão manual: scripts/down/20261229000600_seg_hora_do_ultimo_codigo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $totp_last_used_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_TOTP_LAST_USED_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$totp_last_used_role$;

ALTER TABLE public.user_totp ADD COLUMN last_used_at timestamp with time zone;

SET LOCAL search_path TO DEFAULT;
