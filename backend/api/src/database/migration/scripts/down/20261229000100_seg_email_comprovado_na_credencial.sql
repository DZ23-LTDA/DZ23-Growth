-- Desfaz a 20261229000100_seg_email_comprovado_na_credencial.sql (SEG-13). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261229000100_seg_email_comprovado_na_credencial.sql  COMMIT;
-- Depois apague a linha 20261229000100_seg_email_comprovado_na_credencial.sql de schema_migrations e volte o código de auth/.
--
-- Guarda no histórico (linha interna EMAIL_PROOF_RECORDED, que a pessoa não vê) quem aceitou convite e já tinha comprovado o e-mail: ao
-- aplicar a ida outra vez, essas contas não mudam. As que ainda não comprovaram são achadas de novo pelos convites e links. Conta da
-- administração master ainda sem decisão no comando do servidor não é gravada como comprovada, e continua anotada. Não traz de volta
-- as chaves de acesso retiradas nem as sessões encerradas pela ida. Nenhuma senha ou conta muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.seg_down_xid', pg_catalog.txid_current()::text, true);
DO $segev_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAIL_COMPROVADO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.seg_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEG_EMAIL_COMPROVADO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261229000100_seg_email_comprovado_na_credencial.sql  depois  COMMIT;';
  END IF;
  INSERT INTO public.auth_session_audit_events (id, user_id, action, status, reason_code)
  SELECT pg_catalog.gen_random_uuid(), credential.user_id, 'session_validated', 'success', 'EMAIL_PROOF_RECORDED'
    FROM public.user_credentials AS credential
   WHERE credential.email_verified
     AND EXISTS (SELECT 1 FROM public.auth_team_invitations AS invitation
                  WHERE invitation.user_id::text = credential.user_id::text AND invitation.consumed_at IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events AS pending
                      WHERE pending.user_id::text = credential.user_id::text AND pending.reason_code = 'EMAIL_PROOF_REVIEW_PENDING'
                        AND NOT EXISTS (SELECT 1 FROM public.auth_session_audit_events AS decision
                                         WHERE decision.user_id::text = pending.user_id::text AND decision.reason_code = 'EMAIL_PROOF_RECORDED'
                                           AND decision.request_id IS NOT NULL AND decision.created_at >= pending.created_at));
  ALTER TABLE public.user_credentials DROP COLUMN email_verified;
  DROP INDEX public.idx_auth_session_audit_email_proof;
END
$segev_down$;

SET LOCAL search_path TO DEFAULT;
