-- CHAVE-1, revisão 2: a suspensão da chave de acesso vale no banco, para qualquer versão do servidor que esteja no ar. Migração para a
-- frente; roda na transação do motor, como dz23_migrator, depois da 20261229000510.
--
-- public.user_passkeys: chave que continua suspensa não registra uso (contador e último uso). Entrada e confirmação gravam o uso antes
--   de valer; sem a gravação, são recusadas.
-- public.auth_password_reset_tokens e public.billing_onboarding_requests: usar o link que troca a senha (redefinição ou contratação)
--   suspende as chaves da pessoa e descarta os pedidos de chave em andamento, na mesma transação.
-- public.user_passkeys: chave nova logo depois da redefinição só nasce ativa se o cadastro foi pedido depois dela. Na contratação,
--   bastam o fim das sessões e o descarte dos pedidos: o servidor não enxerga aquela tabela ao cadastrar a chave.
--
-- Dados: suspende as chaves criadas antes da última troca de senha por link da mesma pessoa. A pessoa reativa com o próprio aparelho.
-- As funções rodam com o papel de quem escreve: não dão acesso novo a ninguém.
--
-- Reversão manual: scripts/down/20261229000520_chave_de_acesso_suspensao_no_banco.sql.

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

CREATE FUNCTION dz23_private.passkey_suspended_use() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $chave_use$
BEGIN
  IF (NEW.counter, NEW.last_used_at) IS DISTINCT FROM (OLD.counter, OLD.last_used_at) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$chave_use$;
ALTER FUNCTION dz23_private.passkey_suspended_use() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.passkey_suspended_use() FROM PUBLIC;
CREATE TRIGGER trg_user_passkeys_suspended_use BEFORE UPDATE ON public.user_passkeys FOR EACH ROW
  WHEN (OLD.suspended_at IS NOT NULL AND NEW.suspended_at IS NOT NULL)
  EXECUTE FUNCTION dz23_private.passkey_suspended_use();

-- Uma função para as duas tabelas: o link da contratação guarda a pessoa como texto.
CREATE FUNCTION dz23_private.passkeys_suspend_on_password_link() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $chave_link$
BEGIN
  UPDATE public.user_passkeys SET suspended_at = now() WHERE user_id::text = NEW.user_id::text AND suspended_at IS NULL;
  DELETE FROM public.passkey_challenges WHERE user_id::text = NEW.user_id::text;
  RETURN NULL;
END;
$chave_link$;
ALTER FUNCTION dz23_private.passkeys_suspend_on_password_link() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.passkeys_suspend_on_password_link() FROM PUBLIC;
CREATE TRIGGER trg_auth_password_reset_tokens_suspend_passkeys AFTER UPDATE ON public.auth_password_reset_tokens FOR EACH ROW
  WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL)
  EXECUTE FUNCTION dz23_private.passkeys_suspend_on_password_link();
CREATE TRIGGER trg_billing_onboarding_requests_suspend_passkeys AFTER UPDATE ON public.billing_onboarding_requests FOR EACH ROW
  WHEN (OLD.setup_token_consumed_at IS NULL AND NEW.setup_token_consumed_at IS NOT NULL AND NEW.user_id IS NOT NULL)
  EXECUTE FUNCTION dz23_private.passkeys_suspend_on_password_link();

-- A troca descarta os pedidos anteriores: se não há cadastro pedido e respondido depois dela, este veio de antes. O pedido vale 2
-- minutos; a janela de 15 cobre com folga a resposta que ficou no caminho.
CREATE FUNCTION dz23_private.passkey_registered_after_password_link() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $chave_new$
BEGIN
  IF NEW.user_id IN (SELECT link.user_id FROM public.auth_password_reset_tokens AS link
                      WHERE link.user_id = NEW.user_id AND link.consumed_at > now() - INTERVAL '15 minutes')
     AND NOT EXISTS (SELECT 1 FROM public.passkey_challenges AS asked
                      WHERE asked.user_id = NEW.user_id AND asked.purpose = 'registration' AND asked.consumed_at IS NOT NULL) THEN
    NEW.suspended_at := now();
  END IF;
  RETURN NEW;
END;
$chave_new$;
ALTER FUNCTION dz23_private.passkey_registered_after_password_link() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.passkey_registered_after_password_link() FROM PUBLIC;
CREATE TRIGGER trg_user_passkeys_after_password_link BEFORE INSERT ON public.user_passkeys FOR EACH ROW
  WHEN (NEW.suspended_at IS NULL)
  EXECUTE FUNCTION dz23_private.passkey_registered_after_password_link();

-- Os gatilhos acima já seguram as três tabelas: nenhuma troca de senha por link passa entre eles e esta linha.
UPDATE public.user_passkeys AS passkey SET suspended_at = pg_catalog.now()
 WHERE passkey.suspended_at IS NULL
   AND (EXISTS (SELECT 1 FROM public.auth_password_reset_tokens AS link
                 WHERE link.user_id = passkey.user_id AND link.consumed_at >= passkey.created_at)
     OR EXISTS (SELECT 1 FROM public.billing_onboarding_requests AS request
                 WHERE request.user_id = passkey.user_id::text AND request.setup_token_consumed_at >= passkey.created_at));

SET LOCAL search_path TO DEFAULT;
