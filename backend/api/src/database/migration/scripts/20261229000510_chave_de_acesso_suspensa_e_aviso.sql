-- CHAVE-1, revisão 1: chave de acesso suspensa, origem do desafio e aviso com o que mudou. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Não apaga nem altera dado: todas as colunas novas aceitam vazio.
--
-- public.user_passkeys.suspended_at: chave que espera a pessoa reativar, provando que está com o aparelho. Suspensa não entra nem
--   confirma. Vazio: ativa.
-- public.passkey_challenges: origem em que o desafio foi pedido; o desafio da entrada passa a existir sem pessoa (a resposta é a mesma
--   para todo e-mail); finalidades 'reactivation' (prova do aparelho) e 'reactivation_ticket' (hash do bilhete que a redefinição de
--   senha entrega para revisar as chaves, de uso único). Sem pessoa, só a entrada.
-- dz23_api.auth_password_reset_request_outbox: o que mudou e em que aparelho, para o texto do aviso. A hora é a de created_at.
--
-- Reversão manual: scripts/down/20261229000510_chave_de_acesso_suspensa_e_aviso.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $chave_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_CHAVE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$chave_role$;

ALTER TABLE public.user_passkeys ADD COLUMN suspended_at timestamp with time zone;
COMMENT ON COLUMN public.user_passkeys.suspended_at IS
  'Suspensa pela redefinição de senha até a pessoa reativar com o próprio aparelho. Suspensa não entra nem confirma.';

ALTER TABLE public.passkey_challenges ADD COLUMN origin text;
ALTER TABLE public.passkey_challenges ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE public.passkey_challenges DROP CONSTRAINT passkey_challenges_purpose_check;
ALTER TABLE public.passkey_challenges ADD CONSTRAINT passkey_challenges_purpose_check
  CHECK ((purpose = ANY (ARRAY['registration'::text, 'authentication'::text, 'step_up'::text, 'reactivation'::text, 'reactivation_ticket'::text])));
ALTER TABLE public.passkey_challenges ADD CONSTRAINT passkey_challenges_person_check
  CHECK (user_id IS NOT NULL OR purpose = 'authentication'::text);
CREATE INDEX idx_passkey_challenges_entry_expiry ON public.passkey_challenges USING btree (expires_at) WHERE (user_id IS NULL);
COMMENT ON COLUMN public.passkey_challenges.origin IS
  'Origem (site ou Administração Master) em que o desafio foi pedido; a resposta só vale na mesma.';
COMMENT ON COLUMN public.passkey_challenges.session_id IS
  'Quem pediu o desafio: a sessão (cadastro, confirmação e reativação) ou o bilhete de revisão. Vazio na entrada e no próprio bilhete.';

ALTER TABLE dz23_api.auth_password_reset_request_outbox ADD COLUMN notice_event text;
ALTER TABLE dz23_api.auth_password_reset_request_outbox ADD COLUMN notice_device text;
ALTER TABLE dz23_api.auth_password_reset_request_outbox ADD CONSTRAINT auth_password_reset_request_outbox_notice_check
  CHECK ((notice_event IS NULL AND notice_device IS NULL)
    OR (delivery_kind = 'security_notice'::text AND pg_catalog.char_length(notice_event) BETWEEN 1 AND 60
      AND (notice_device IS NULL OR pg_catalog.char_length(notice_device) BETWEEN 1 AND 80)));

SET LOCAL search_path TO DEFAULT;
