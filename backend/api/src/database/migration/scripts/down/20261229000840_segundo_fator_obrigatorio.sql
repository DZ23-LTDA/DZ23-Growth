-- Desfaz a 20261229000840_segundo_fator_obrigatorio.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como dz23_migrator, e
-- depois apague a linha dela de schema_migrations.
--
-- Efeito: o segundo fator deixa de ser exigido, e os prazos, a data em que passou a valer e os avisos de chave de integração se perdem. Recusa (DZ23_SEGUNDO_FATOR_EM_USO) se
-- a exigência já começou (voltar a desligaria até o próximo e-mail), se houver conta recuperada pela espera ou pedido em espera (o histórico não
-- caberia na tabela antiga) ou empresa que exige de todos.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.segundo_fator_down_xid', pg_catalog.txid_current()::text, true);

DO $sf_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.segundo_fator_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_DOWN_NOT_IN_TRANSACTION' USING HINT = 'Rode dentro de uma transação.';
  END IF;
END
$sf_down_role$;

-- Antes das outras: quem começaria a exigência agora espera esta transação acabar.
LOCK TABLE public.auth_second_factor_enforcement IN SHARE ROW EXCLUSIVE MODE;
DO $sf_down_enforced$
BEGIN
  IF EXISTS (SELECT 1 FROM public.auth_second_factor_enforcement) THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_EM_USO' USING HINT = 'O segundo fator já é exigido.';
  END IF;
END
$sf_down_enforced$;

LOCK TABLE public.auth_second_factor_requests, public.company_settings IN ACCESS EXCLUSIVE MODE;
DO $sf_down_check$
BEGIN
  IF EXISTS (SELECT 1 FROM public.auth_second_factor_requests WHERE wait_until IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.company_settings WHERE second_factor_for_all) THEN
    RAISE EXCEPTION 'DZ23_SEGUNDO_FATOR_EM_USO' USING HINT = 'Há recuperação pela espera ou empresa que exige de todos.';
  END IF;
END
$sf_down_check$;

DROP FUNCTION public.close_team_second_factor_request(text, uuid, text, text, text, text);
DROP FUNCTION public.list_team_second_factor_requests(text);
DROP FUNCTION public.second_factor_owner_covers(text, text);
DROP FUNCTION public.second_factor_owner_ids(text);
DROP FUNCTION public.second_factor_end_grace(uuid);
DROP FUNCTION public.list_company_second_factor_pending(text, text);
DROP FUNCTION public.second_factor_queue_key_notices(boolean);
DROP FUNCTION public.second_factor_unwarned_key_creators();
DROP FUNCTION public.second_factor_unprotected_key_creators();
DROP FUNCTION public.second_factor_contest_request(uuid);
DROP FUNCTION public.second_factor_key_stop(uuid, boolean, boolean);
DROP FUNCTION public.second_factor_has_method(uuid);
DROP FUNCTION public.second_factor_state(uuid, uuid, boolean);
DROP FUNCTION public.second_factor_required(text);
DROP FUNCTION public.second_factor_start_enforcement();
DROP FUNCTION public.second_factor_enforced_since();

DROP POLICY auth_second_factor_requests_own_cancel ON public.auth_second_factor_requests;
CREATE POLICY auth_second_factor_requests_own_cancel ON public.auth_second_factor_requests FOR UPDATE TO dz23_app
  USING (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)) AND status = 'open')
  WITH CHECK (((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true)) AND status = 'cancelled' AND resolved_by = user_id::text);
ALTER TABLE public.auth_second_factor_requests DROP CONSTRAINT auth_second_factor_requests_status_check;
ALTER TABLE public.auth_second_factor_requests ADD CONSTRAINT auth_second_factor_requests_status_check
  CHECK (status IN ('open', 'released', 'refused', 'cancelled'));
ALTER TABLE public.auth_second_factor_requests DROP CONSTRAINT auth_second_factor_requests_wait_check;
ALTER TABLE public.auth_second_factor_requests DROP COLUMN wait_until;
ALTER TABLE public.auth_second_factor_requests DROP COLUMN contested_at;
ALTER TABLE public.company_settings DROP COLUMN second_factor_for_all;
ALTER TABLE public.auth_sessions DROP COLUMN second_factor_at;
DROP TABLE public.auth_second_factor_key_notices;
DROP TABLE public.auth_second_factor_enforcement;
DROP TABLE public.auth_second_factor_deadlines;

-- Aviso ainda na fila sai com o texto geral; o link pedido pelo dono, com o texto de sempre.
UPDATE dz23_api.auth_password_reset_request_outbox SET notice_event = NULL WHERE delivery_kind = 'password_reset' AND notice_event IS NOT NULL;
ALTER TABLE dz23_api.auth_password_reset_request_outbox DROP CONSTRAINT auth_password_reset_request_outbox_notice_check;
ALTER TABLE dz23_api.auth_password_reset_request_outbox DROP COLUMN notice_due_at;
ALTER TABLE dz23_api.auth_password_reset_request_outbox ADD CONSTRAINT auth_password_reset_request_outbox_notice_check
  CHECK ((notice_event IS NULL AND notice_device IS NULL)
    OR (delivery_kind = 'security_notice'::text AND pg_catalog.char_length(notice_event) BETWEEN 1 AND 60
      AND (notice_device IS NULL OR pg_catalog.char_length(notice_device) BETWEEN 1 AND 80)));

SET LOCAL search_path TO DEFAULT;
