-- Desfaz a 20261229000510_chave_de_acesso_suspensa_e_aviso.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como
-- dz23_migrator, e depois apague a linha dela de schema_migrations.
--
-- Efeito: recusa (DZ23_CHAVE_SUSPENSA_EM_USO) se houver chave suspensa, porque sem a coluna ela voltaria a valer. Os desafios da
-- entrada, da reativação e os bilhetes em andamento são descartados (duram minutos). Os avisos já na fila saem com o texto geral.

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

LOCK TABLE public.user_passkeys IN ACCESS EXCLUSIVE MODE;
DO $chave_down_check$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname = 'trg_user_passkeys_suspended_use' AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'DZ23_CHAVE_DOWN_ORDER' USING HINT = 'Desfaça antes a 20261229000520_chave_de_acesso_suspensao_no_banco.sql.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_passkeys WHERE suspended_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_CHAVE_SUSPENSA_EM_USO'
      USING HINT = 'Há chaves suspensas; desfazer faria com que voltassem a valer. Remova-as ou espere a pessoa decidir.';
  END IF;
END
$chave_down_check$;

ALTER TABLE dz23_api.auth_password_reset_request_outbox DROP CONSTRAINT auth_password_reset_request_outbox_notice_check;
ALTER TABLE dz23_api.auth_password_reset_request_outbox DROP COLUMN notice_device;
ALTER TABLE dz23_api.auth_password_reset_request_outbox DROP COLUMN notice_event;

DELETE FROM public.passkey_challenges WHERE user_id IS NULL OR purpose IN ('reactivation', 'reactivation_ticket');
DROP INDEX public.idx_passkey_challenges_entry_expiry;
ALTER TABLE public.passkey_challenges DROP CONSTRAINT passkey_challenges_person_check;
ALTER TABLE public.passkey_challenges DROP CONSTRAINT passkey_challenges_purpose_check;
ALTER TABLE public.passkey_challenges ADD CONSTRAINT passkey_challenges_purpose_check
  CHECK ((purpose = ANY (ARRAY['registration'::text, 'authentication'::text, 'step_up'::text])));
ALTER TABLE public.passkey_challenges ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE public.passkey_challenges DROP COLUMN origin;
COMMENT ON COLUMN public.passkey_challenges.session_id IS
  'Sessão que pediu o desafio (cadastro e confirmação). Vazio só na entrada, quando ainda não há sessão.';

ALTER TABLE public.user_passkeys DROP COLUMN suspended_at;

SET LOCAL search_path TO DEFAULT;
