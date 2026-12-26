-- Desfaz a 20261229000101_seg_pedido_de_revisao_do_segundo_fator.sql (SEG-13). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261229000101_seg_pedido_de_revisao_do_segundo_fator.sql  COMMIT;
-- Depois apague a linha 20261229000101_seg_pedido_de_revisao_do_segundo_fator.sql de schema_migrations e volte o código de auth/.
--
-- Perde os pedidos registrados. A auditoria já gravada fica; nenhuma conta, senha ou sessão muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.seg_down_xid', pg_catalog.txid_current()::text, true);
DO $segsf_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_SEGUNDO_FATOR_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.seg_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEG_SEGUNDO_FATOR_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261229000101_seg_pedido_de_revisao_do_segundo_fator.sql  depois  COMMIT;';
  END IF;
END
$segsf_down$;

DROP POLICY developer_api_keys_app_creator_select ON public.developer_api_keys;
DROP POLICY auth_session_audit_platform_review_select ON public.auth_session_audit_events;
DROP POLICY auth_session_audit_app_insert ON public.auth_session_audit_events;
CREATE POLICY auth_session_audit_app_insert ON public.auth_session_audit_events FOR INSERT TO dz23_app WITH CHECK ((((session_id IS NOT NULL) OR (user_id IS NOT NULL) OR (tenant_id IS NOT NULL)) AND ((session_id IS NULL) OR ((session_id)::text = pg_catalog.current_setting('dz23.audit_session_id'::text, true))) AND ((user_id IS NULL) OR ((user_id)::text = pg_catalog.current_setting('dz23.audit_user_id'::text, true))) AND ((tenant_id IS NULL) OR (tenant_id = pg_catalog.current_setting('dz23.audit_tenant_id'::text, true))) AND (action = ANY (ARRAY['session_created'::text, 'session_validated'::text, 'session_expired'::text, 'session_revoked'::text, 'session_device_renamed'::text, 'session_revoke_all_requested'::text, 'refresh_requested'::text, 'refresh_rotated'::text, 'refresh_reused'::text, 'refresh_failed'::text, 'passkey_registered'::text, 'passkey_authenticated'::text, 'passkey_authentication_failed'::text, 'passkey_removed'::text])) AND (status = ANY (ARRAY['success'::text, 'failed'::text, 'denied'::text]))));
DROP TABLE public.auth_second_factor_requests;

SET LOCAL search_path TO DEFAULT;
