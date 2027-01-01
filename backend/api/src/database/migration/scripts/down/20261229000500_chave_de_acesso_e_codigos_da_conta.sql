-- Desfaz a 20261229000500_chave_de_acesso_e_codigos_da_conta.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como
-- dz23_migrator, e depois apague a linha dela de schema_migrations.
--
-- Efeito: os códigos de recuperação da conta deixam de existir. Por isso recusa (DZ23_CHAVE_CODIGOS_EM_USO) se alguém ainda tiver código
-- valendo. Os desafios de confirmação em andamento são descartados (duram 2 minutos). Chaves de acesso e códigos do aplicativo
-- autenticador não mudam.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $chave_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_CHAVE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.account_recovery_codes WHERE pg_catalog.cardinality(codes_hash) > 0) THEN
    RAISE EXCEPTION 'DZ23_CHAVE_CODIGOS_EM_USO'
      USING HINT = 'Há pessoas com códigos de recuperação da conta valendo; desfazer tiraria a reserva delas.';
  END IF;
END
$chave_down_role$;

DROP POLICY google_auth_identities_own_select ON public.google_auth_identities;

DELETE FROM public.passkey_challenges WHERE purpose = 'step_up';
ALTER TABLE public.passkey_challenges DROP CONSTRAINT passkey_challenges_purpose_check;
ALTER TABLE public.passkey_challenges ADD CONSTRAINT passkey_challenges_purpose_check
  CHECK ((purpose = ANY (ARRAY['registration'::text, 'authentication'::text])));
ALTER TABLE public.passkey_challenges DROP COLUMN session_id;

DROP TABLE public.account_recovery_codes;

SET LOCAL search_path TO DEFAULT;
