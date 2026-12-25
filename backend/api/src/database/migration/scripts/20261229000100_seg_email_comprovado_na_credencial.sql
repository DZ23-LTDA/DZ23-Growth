-- SEG-13: a credencial passa a dizer se a pessoa já comprovou que o e-mail da conta é dela. Migração para a frente; roda na transação
-- do motor, como dz23_migrator.
--
-- O que muda: public.user_credentials ganha email_verified. true = comprovado (padrão, e o caso de toda conta que nasceu pelo link do
-- próprio e-mail). false = senha gravada pelo aceite de um convite; quando a pessoa comprova o e-mail (Google ou recuperação), a
-- aplicação encerra o que foi criado antes disso.
--
-- Dados: quem aceitou convite e depois não comprovou o e-mail fica com false, uma vez. Não entra quem já usou o Google nem quem usou um
-- link do próprio e-mail (recuperação ou contratação) depois do último convite aceito. O aceite gravava a senha da conta, nova ou não,
-- por isso vale para as duas. Nenhuma senha muda aqui e ninguém perde o acesso com a migração.
--
-- public.google_auth_identities tem RLS forçado e não tem política para o migrador: a de leitura criada aqui sai na mesma transação.
--
-- Coluna com padrão constante: não reescreve a tabela. As políticas e os privilégios da tabela valem para a coluna nova. Reversão
-- manual: scripts/down/20261229000100_seg_email_comprovado_na_credencial.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $segev_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAIL_COMPROVADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$segev_role$;

ALTER TABLE public.user_credentials ADD COLUMN email_verified boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.user_credentials.email_verified IS
  'false: senha criada pelo aceite de um convite, antes de a pessoa comprovar o e-mail (Google ou link de recuperação).';

CREATE POLICY seg_email_comprovado_leitura ON public.google_auth_identities FOR SELECT TO dz23_migrator USING (true);

UPDATE public.user_credentials AS credential
   SET email_verified = false
  FROM (SELECT invitation.user_id, pg_catalog.max(invitation.consumed_at) AS accepted_at
          FROM public.auth_team_invitations AS invitation
         WHERE invitation.consumed_at IS NOT NULL
         GROUP BY invitation.user_id) AS accepted
 WHERE credential.user_id::text = accepted.user_id::text
   AND NOT EXISTS (SELECT 1 FROM public.google_auth_identities AS identity WHERE identity.user_id::text = credential.user_id::text)
   AND NOT EXISTS (SELECT 1 FROM public.auth_password_reset_tokens AS link
                    WHERE link.user_id::text = credential.user_id::text AND link.consumed_at > accepted.accepted_at)
   AND NOT EXISTS (SELECT 1 FROM public.billing_onboarding_requests AS onboarding
                    WHERE onboarding.user_id = credential.user_id::text AND onboarding.setup_token_consumed_at > accepted.accepted_at);

DROP POLICY seg_email_comprovado_leitura ON public.google_auth_identities;

SET LOCAL search_path TO DEFAULT;
