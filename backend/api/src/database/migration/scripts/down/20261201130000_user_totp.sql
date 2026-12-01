-- Desfaz a 20261201130000_user_totp.sql (F1-E3). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261201130000_user_totp.sql  COMMIT;
-- Depois apague a linha 20261201130000_user_totp.sql de schema_migrations.
--
-- Efeito: todo 2FA ligado DEIXA DE EXISTIR (as contas voltam a entrar só com a senha) e os códigos
-- de recuperação somem. Por isso recusa (DZ23_USER_TOTP_IN_USE) se houver 2FA confirmado; para
-- forçar, desligue o 2FA de cada usuário antes, com decisão registrada.
-- DROP TABLE leva junto índices, políticas, restrições e privilégios das tabelas.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $user_totp_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_USER_TOTP_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_totp WHERE confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_USER_TOTP_IN_USE'
      USING HINT = 'Há usuários com verificação em duas etapas ligada; desfazer desligaria o 2FA deles.';
  END IF;
END
$user_totp_down_role$;

DROP TABLE public.user_totp_challenges;
DROP TABLE public.user_totp;

SET LOCAL search_path TO DEFAULT;
