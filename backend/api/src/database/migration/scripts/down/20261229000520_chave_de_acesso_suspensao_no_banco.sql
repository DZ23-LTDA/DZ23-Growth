-- Desfaz a 20261229000520_chave_de_acesso_suspensao_no_banco.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como
-- dz23_migrator, e depois apague a linha dela de schema_migrations. Vem antes da volta da 20261229000510.
--
-- Efeito: a suspensão volta a depender só do servidor; rode com todos na versão que a confere. As chaves já suspensas continuam
-- suspensas: a pessoa reativa cada uma com o próprio aparelho.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.chave_down_xid', pg_catalog.txid_current()::text, true);

DO $chave_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_CHAVE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.chave_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_CHAVE_DOWN_NOT_IN_TRANSACTION' USING HINT = 'Rode dentro de uma transação.';
  END IF;
END
$chave_down_role$;

DROP TRIGGER trg_user_passkeys_after_password_link ON public.user_passkeys;
DROP TRIGGER trg_billing_onboarding_requests_suspend_passkeys ON public.billing_onboarding_requests;
DROP TRIGGER trg_auth_password_reset_tokens_suspend_passkeys ON public.auth_password_reset_tokens;
DROP TRIGGER trg_user_passkeys_suspended_use ON public.user_passkeys;
DROP FUNCTION dz23_private.passkey_registered_after_password_link();
DROP FUNCTION dz23_private.passkeys_suspend_on_password_link();
DROP FUNCTION dz23_private.passkey_suspended_use();

SET LOCAL search_path TO DEFAULT;
