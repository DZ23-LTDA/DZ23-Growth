-- SEG-13: a credencial passa a dizer se a pessoa já comprovou que o e-mail da conta é dela. Migração para a frente; roda na transação
-- do motor, como dz23_migrator.
--
-- O que muda: public.user_credentials ganha email_verified. true = comprovado (padrão, e o caso de toda conta que nasceu pelo link do
-- próprio e-mail). false = senha gravada pelo aceite de um convite; quando a pessoa comprova o e-mail (Google ou recuperação), a
-- aplicação encerra o que foi criado antes disso.
--
-- Dados, uma vez. Vale para toda credencial ligada a um convite aceito:
-- * fica com false quem não usou um link do próprio e-mail (recuperação ou contratação) depois do último convite aceito;
-- * as chaves de acesso saem e as sessões abertas são encerradas, com registro no histórico de segurança. A pessoa entra de novo com a
--   senha ou com o Google. Para cadastrar outra chave precisa ter comprovado o e-mail; quem não comprovou usa o link de recuperação ou o
--   Google, e a tela diz isso. As chaves saem todas, também as cadastradas depois do link: a data do link não basta para separá-las.
-- * administração master ativa: a chave e a comprovação ficam (o painel dela só abre com chave de acesso); só as sessões são encerradas.
--   Cada uma é anotada no histórico (linha interna EMAIL_PROOF_REVIEW_PENDING) e quem opera o servidor a confere com
--   `npm run platform:owner:access-review`. A anotação vale até a decisão, mesmo que a pessoa deixe a administração master.
-- * quem já tinha comprovado quando uma volta desta migração rodou (linha EMAIL_PROOF_RECORDED no histórico) e não aceitou outro convite
--   depois dela não muda em nada.
-- Nenhuma senha muda aqui.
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

-- As linhas internas da conferência são poucas: o índice evita ler o histórico inteiro.
CREATE INDEX idx_auth_session_audit_email_proof ON public.auth_session_audit_events USING btree (user_id, created_at)
  WHERE (reason_code IN ('EMAIL_PROOF_REVIEW_PENDING', 'EMAIL_PROOF_RECORDED'));

UPDATE public.user_credentials AS credential
   SET email_verified = false
  FROM (SELECT invitation.user_id, pg_catalog.max(invitation.consumed_at) AS accepted_at
          FROM public.auth_team_invitations AS invitation
         WHERE invitation.consumed_at IS NOT NULL
         GROUP BY invitation.user_id) AS accepted
 WHERE credential.user_id::text = accepted.user_id::text
   AND NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events AS proof
                    WHERE proof.user_id::text = credential.user_id::text AND proof.reason_code = 'EMAIL_PROOF_RECORDED' AND proof.created_at >= accepted.accepted_at)
   AND NOT EXISTS (SELECT 1 FROM public.tenant_memberships AS master
                    WHERE master.user_id::text = credential.user_id::text AND master.role = 'platform_owner' AND master.status = 'active')
   AND NOT EXISTS (SELECT 1 FROM public.company_memberships AS master
                    WHERE master.user_id::text = credential.user_id::text AND master.role = 'platform_owner' AND master.status = 'active')
   AND NOT EXISTS (SELECT 1 FROM public.auth_password_reset_tokens AS link
                    WHERE link.user_id::text = credential.user_id::text AND link.consumed_at > accepted.accepted_at)
   AND NOT EXISTS (SELECT 1 FROM public.billing_onboarding_requests AS onboarding
                    WHERE onboarding.user_id = credential.user_id::text AND onboarding.setup_token_consumed_at > accepted.accepted_at);

DELETE FROM public.passkey_challenges AS challenge
 WHERE EXISTS (SELECT 1 FROM public.auth_team_invitations AS invitation
                WHERE invitation.user_id::text = challenge.user_id::text AND invitation.consumed_at IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events AS proof
                                   WHERE proof.user_id::text = invitation.user_id::text AND proof.reason_code = 'EMAIL_PROOF_RECORDED' AND proof.created_at >= invitation.consumed_at))
   AND NOT EXISTS (SELECT 1 FROM public.tenant_memberships AS master
                    WHERE master.user_id::text = challenge.user_id::text AND master.role = 'platform_owner' AND master.status = 'active')
   AND NOT EXISTS (SELECT 1 FROM public.company_memberships AS master
                    WHERE master.user_id::text = challenge.user_id::text AND master.role = 'platform_owner' AND master.status = 'active');

WITH removed AS (
  DELETE FROM public.user_passkeys AS passkey
   WHERE EXISTS (SELECT 1 FROM public.auth_team_invitations AS invitation
                  WHERE invitation.user_id::text = passkey.user_id::text AND invitation.consumed_at IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events AS proof
                                     WHERE proof.user_id::text = invitation.user_id::text AND proof.reason_code = 'EMAIL_PROOF_RECORDED' AND proof.created_at >= invitation.consumed_at))
     AND NOT EXISTS (SELECT 1 FROM public.tenant_memberships AS master
                      WHERE master.user_id::text = passkey.user_id::text AND master.role = 'platform_owner' AND master.status = 'active')
     AND NOT EXISTS (SELECT 1 FROM public.company_memberships AS master
                      WHERE master.user_id::text = passkey.user_id::text AND master.role = 'platform_owner' AND master.status = 'active')
  RETURNING passkey.user_id
)
INSERT INTO public.auth_session_audit_events (id, user_id, action, status, reason_code)
SELECT pg_catalog.gen_random_uuid(), person.user_id, 'credential_removed', 'success', 'PASSKEYS_BEFORE_EMAIL_PROOF'
  FROM (SELECT DISTINCT removed.user_id FROM removed) AS person;

WITH ended AS (
  UPDATE public.auth_sessions AS session
     SET status = 'revoked', revoked_at = pg_catalog.now(), updated_at = pg_catalog.now()
   WHERE session.status = 'active'
     AND EXISTS (SELECT 1 FROM public.auth_team_invitations AS invitation
                  WHERE invitation.user_id::text = session.user_id::text AND invitation.consumed_at IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events AS proof
                                     WHERE proof.user_id::text = invitation.user_id::text AND proof.reason_code = 'EMAIL_PROOF_RECORDED' AND proof.created_at >= invitation.consumed_at))
  RETURNING session.id, session.user_id, session.tenant_id, session.company_id
)
INSERT INTO public.auth_session_audit_events (id, user_id, tenant_id, company_id, session_id, action, status, reason_code)
SELECT pg_catalog.gen_random_uuid(), ended.user_id, ended.tenant_id, ended.company_id, ended.id, 'session_revoked', 'success', 'SECURITY_UPDATE'
  FROM ended;

INSERT INTO public.auth_session_audit_events (id, user_id, action, status, reason_code)
SELECT pg_catalog.gen_random_uuid(), account.id, 'session_validated', 'success', 'EMAIL_PROOF_REVIEW_PENDING'
  FROM dz23_api.users AS account
 WHERE EXISTS (SELECT 1 FROM public.auth_team_invitations AS invitation
                WHERE invitation.user_id::text = account.id::text AND invitation.consumed_at IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events AS proof
                                   WHERE proof.user_id::text = invitation.user_id::text AND proof.reason_code = 'EMAIL_PROOF_RECORDED' AND proof.created_at >= invitation.consumed_at)
                  AND NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events AS pending
                                   WHERE pending.user_id::text = invitation.user_id::text AND pending.reason_code = 'EMAIL_PROOF_REVIEW_PENDING' AND pending.created_at >= invitation.consumed_at))
   AND (EXISTS (SELECT 1 FROM public.tenant_memberships AS master
                 WHERE master.user_id::text = account.id::text AND master.role = 'platform_owner' AND master.status = 'active')
        OR EXISTS (SELECT 1 FROM public.company_memberships AS master
                    WHERE master.user_id::text = account.id::text AND master.role = 'platform_owner' AND master.status = 'active'));

SET LOCAL search_path TO DEFAULT;
